import { TID } from '@atproto/common-web'
import { XRPCError } from '@atproto/xrpc-server'
import type { Kysely, Selectable } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase, MemberVisibility } from '../db/schema.js'
import { proxyToPds, sqliteToIso } from '../api/util.js'
import { ForbiddenError } from '../errors.js'

/**
 * Public membership (TECH-959).
 *
 * A group makes a membership public by publishing an `app.certified.badge.award`
 * of a `membership` badge in its own repo, naming the member. The member makes
 * it count by accepting it with an `app.certified.badge.response` in their repo;
 * apps show a membership only when both exist. The group's roster in this
 * service stays the source of truth for permissions; the award is only the
 * public statement of it.
 *
 * Only the service writes these records. Every change runs under the group's
 * membership lock: a local intent change (roster, visibility, per-member
 * choice, role title), then `reconcile`, which brings the published awards in
 * line with that intent. Reconciling is idempotent, so a failed PDS write is
 * repaired by retrying the same call.
 *
 * The service's guard stops members from writing these records through it,
 * but whoever holds the group account's own credentials (its owner has the
 * password from registration) can delete or edit them on the PDS directly.
 * So before acting on an award or the definition, the service reads what the
 * repo holds. Writing to a missing record would otherwise fail its whole
 * batch, every time, and block removing that member or withdrawing anyone in
 * the batch. A deleted award is taken as the group's decision only where the
 * group decides per member (`perMember`): the member is then no longer listed
 * (`public` false). Where the group lists every member, the setting wins and
 * the award is written back exactly as it was, at the same URI (the same CID,
 * so the member's acceptance holds again). The definition, and any record
 * edited outside the service, are always put back.
 */

export const BADGE_DEFINITION = 'app.certified.badge.definition'
export const BADGE_AWARD = 'app.certified.badge.award'
export const MEMBERSHIP_BADGE_TYPE = 'membership'
export const MEMBER_VISIBILITIES: MemberVisibility[] = ['public', 'perMember', 'private']

/** Writes per `applyWrites` call; the PDS allows 200. */
const BATCH_SIZE = 100

type GroupDb = Kysely<GroupDatabase>
type AwardRow = Selectable<GroupDatabase['membership_awards']>
type RecordValue = Record<string, unknown>
type AwardRecord = RecordValue & { note?: string; badge?: { uri?: string; cid?: string } }

export interface Definition {
  uri: string
  cid: string
  /** The record as written; null only if it was never stored. */
  record: RecordValue | null
}

export interface GroupSettings {
  memberVisibility: MemberVisibility
  definition: Definition | null
}

/** Whether a member's award should exist under the group's visibility. */
export function publishes(visibility: MemberVisibility, memberPublic: boolean): boolean {
  return visibility === 'public' || (visibility === 'perMember' && memberPublic)
}

export async function getGroupSettings(db: GroupDb): Promise<GroupSettings> {
  const row = await db
    .selectFrom('group_settings')
    .selectAll()
    .where('id', '=', 1)
    .executeTakeFirst()
  return {
    memberVisibility: row?.member_visibility ?? 'public',
    definition:
      row?.membership_definition_uri && row.membership_definition_cid
        ? {
            uri: row.membership_definition_uri,
            cid: row.membership_definition_cid,
            record: row.membership_definition_record
              ? (JSON.parse(row.membership_definition_record) as RecordValue)
              : null,
          }
        : null,
  }
}

export async function setMemberVisibility(
  db: GroupDb,
  visibility: MemberVisibility,
): Promise<void> {
  await db
    .insertInto('group_settings')
    .values({ id: 1, member_visibility: visibility })
    .onConflict((oc) => oc.column('id').doUpdateSet({ member_visibility: visibility }))
    .execute()
}

/** A member's public-membership state, as returned by member.add/update/list. */
export interface MemberPublicState {
  public: boolean
  note?: string
  awardUri?: string
}

export async function memberPublicStates(
  db: GroupDb,
  memberDids: string[],
): Promise<Map<string, MemberPublicState>> {
  const states = new Map<string, MemberPublicState>()
  if (memberDids.length === 0) return states
  const [members, awards] = await Promise.all([
    db
      .selectFrom('group_members')
      .select(['member_did', 'public', 'note'])
      .where('member_did', 'in', memberDids)
      .execute(),
    db
      .selectFrom('membership_awards')
      .select(['member_did', 'uri'])
      .where('member_did', 'in', memberDids)
      .where('ended_at', 'is', null)
      .execute(),
  ])
  const awardUris = new Map(awards.map((a) => [a.member_did, a.uri]))
  for (const m of members) {
    const awardUri = awardUris.get(m.member_did)
    states.set(m.member_did, {
      public: m.public === 1,
      ...(m.note ? { note: m.note } : {}),
      ...(awardUri ? { awardUri } : {}),
    })
  }
  return states
}

/**
 * Run `change` (a local intent update) and then publish, update or withdraw
 * the awards of the members in `scope` (every member when omitted), all under
 * the group's membership lock. Awards deleted outside the service are taken
 * in first (`absorbDeletions`), so the change, the newer intent, applies on
 * top of them. When the change or the publishing fails, `undo` (if given)
 * runs before the error is rethrown.
 */
export async function applyMembershipChange(
  ctx: AppContext,
  groupDid: string,
  options: {
    change?: () => unknown
    scope?: string[]
    undo?: () => unknown
  },
): Promise<void> {
  await ctx.membershipLock.run(groupDid, async () => {
    const nobody = options.scope?.length === 0
    const published = nobody ? null : await absorbDeletions(ctx, groupDid, options.scope)
    try {
      await options.change?.()
      if (published) await reconcile(ctx, groupDid, options.scope, published)
    } catch (err) {
      if (options.undo) await options.undo()
      throw err
    }
  })
}

/** The open awards of `scope` (every member's when omitted), from the local table. */
function openAwardRows(db: GroupDb, scope?: string[]) {
  let query = db.selectFrom('membership_awards').selectAll().where('ended_at', 'is', null)
  if (scope) query = query.where('member_did', 'in', scope)
  return query.execute()
}

/**
 * Read which of the open awards in `scope` the group's repo still holds and,
 * where the group decides per member, take a deleted one as that decision:
 * the member is no longer listed. Returns what the repo holds, for
 * `reconcile`; under `public` it writes deleted awards back, and under
 * `private` none are wanted anyway.
 */
async function absorbDeletions(
  ctx: AppContext,
  groupDid: string,
  scope?: string[],
): Promise<Map<string, RecordValue>> {
  const db = ctx.groupDbs.get(groupDid)
  const [settings, openAwards] = await Promise.all([getGroupSettings(db), openAwardRows(db, scope)])
  const published = await publishedAwards(ctx, groupDid, openAwards, scope === undefined)
  if (settings.memberVisibility !== 'perMember') return published

  const deleted = openAwards.filter((award) => !published.has(award.uri))
  for (const award of deleted) {
    await db.transaction().execute(async (tx) => {
      await tx
        .updateTable('group_members')
        .set({ public: 0 })
        .where('member_did', '=', award.member_did)
        .execute()
      await tx.deleteFrom('membership_awards').where('uri', '=', award.uri).execute()
    })
    // The group's own account deleted it, past this service.
    await ctx.audit.log(db, groupDid, 'member.update', 'permitted', {
      memberDid: award.member_did,
      public: false,
      rkey: rkeyOf(award.uri),
      reason: 'Membership award deleted outside the group service',
    })
  }
  return published
}

/**
 * End a member's membership before removing them from the roster: set
 * `validUntil` on their current award, or with `erase` delete every award the
 * group ever published for them. `removeFromRoster` runs only after the PDS
 * writes succeed, so a removed member never keeps an open public award.
 */
export async function endMembership(
  ctx: AppContext,
  groupDid: string,
  memberDid: string,
  options: { erase: boolean; removeFromRoster: () => unknown },
): Promise<void> {
  await ctx.membershipLock.run(groupDid, async () => {
    const db = ctx.groupDbs.get(groupDid)
    const awards = await db
      .selectFrom('membership_awards')
      .selectAll()
      .where('member_did', '=', memberDid)
      .execute()
    const now = new Date().toISOString()
    const affected = options.erase ? awards : awards.filter((award) => award.ended_at === null)
    const published = await publishedAwards(ctx, groupDid, affected, false)
    const ops: Op[] = affected.map((award): Op => {
      if (!published.has(award.uri)) return { kind: 'forget', award }
      return options.erase
        ? { kind: 'delete', award }
        : { kind: 'end', award, record: withValidUntil(award, now) }
    })
    await applyOps(ctx, groupDid, db, ops, now)
    await options.removeFromRoster()
  })
}

/**
 * Why a write through the generic repo proxy would touch the group's
 * membership records, or `undefined` when it does not. Only the service may
 * write them: any member can write to the group's repo, so without this any
 * member could publish a membership in the group's name.
 */
export async function reservedMembershipWrite(
  db: GroupDb,
  groupDid: string,
  write: { collection: string; rkey?: string; record?: Record<string, unknown> },
): Promise<string | undefined> {
  const { collection, rkey, record } = write
  if (collection !== BADGE_DEFINITION && collection !== BADGE_AWARD) return undefined

  const reason = 'Membership badges are published by the group service'
  const { definition } = await getGroupSettings(db)
  const uri = rkey ? `at://${groupDid}/${collection}/${rkey}` : undefined

  if (collection === BADGE_DEFINITION) {
    if (record?.badgeType === MEMBERSHIP_BADGE_TYPE) return reason
    if (uri && uri === definition?.uri) return reason
    return undefined
  }

  const badge = record?.badge as { uri?: unknown } | undefined
  if (definition && badge?.uri === definition.uri) return reason
  if (uri) {
    const award = await db
      .selectFrom('membership_awards')
      .select('uri')
      .where('uri', '=', uri)
      .executeTakeFirst()
    if (award) return reason
  }
  return undefined
}

type Op =
  | { kind: 'create'; memberDid: string; rkey: string; record: AwardRecord }
  /** Write back, at its own URI, an award deleted outside the service. */
  | { kind: 'restore'; award: AwardRow; record: AwardRecord }
  | { kind: 'update'; award: AwardRow; record: AwardRecord }
  | { kind: 'end'; award: AwardRow; record: AwardRecord }
  | { kind: 'delete'; award: AwardRow }
  /** Already gone from the repo: only drop the local row. */
  | { kind: 'forget'; award: AwardRow }

/** Bring the published awards of `scope` (or every member) in line with intent. Caller holds the lock. */
async function reconcile(
  ctx: AppContext,
  groupDid: string,
  scope: string[] | undefined,
  published: Map<string, RecordValue>,
): Promise<void> {
  const db = ctx.groupDbs.get(groupDid)
  const settings = await getGroupSettings(db)

  let membersQuery = db
    .selectFrom('group_members')
    .select(['member_did', 'added_at', 'public', 'note'])
  if (scope) membersQuery = membersQuery.where('member_did', 'in', scope)
  const [members, openAwards] = await Promise.all([
    membersQuery.execute(),
    openAwardRows(db, scope),
  ])
  const open = new Map(openAwards.map((a) => [a.member_did, a]))
  const wanted = (member: (typeof members)[number]) =>
    publishes(settings.memberVisibility, member.public === 1)

  // `published` is what the repo held for these awards just before the
  // change (absorbDeletions); the change itself writes nothing to the repo.
  const now = new Date().toISOString()
  const definition = members.some(wanted)
    ? await ensureDefinition(ctx, groupDid, db, settings.definition, now)
    : null

  const toCreate: typeof members = []
  const ops: Op[] = []
  for (const member of members) {
    const want = wanted(member)
    const award = open.get(member.member_did)
    open.delete(member.member_did)
    if (want && !award) {
      toCreate.push(member)
    } else if (!want && award) {
      ops.push(published.has(award.uri) ? { kind: 'delete', award } : { kind: 'forget', award })
    } else if (want && award && definition) {
      const stored = JSON.parse(award.record) as AwardRecord
      const record = withBadge(withNote(stored, member.note), definition)
      const current = published.get(award.uri)
      if (!current) {
        ops.push({ kind: 'restore', award, record })
      } else if (!sameRecord(current, record)) {
        // A new role title, a new definition, or an edit made outside the service.
        ops.push({ kind: 'update', award, record })
      }
    }
  }
  // An open award for someone no longer on the roster: the membership ended.
  for (const award of open.values()) {
    ops.push(
      published.has(award.uri)
        ? { kind: 'end', award, record: withValidUntil(award, now) }
        : { kind: 'forget', award },
    )
  }

  if (toCreate.length > 0 && definition) {
    for (const member of toCreate) {
      ops.push({
        kind: 'create',
        memberDid: member.member_did,
        rkey: TID.nextStr(),
        record: withNote(
          {
            $type: BADGE_AWARD,
            badge: { uri: definition.uri, cid: definition.cid },
            subject: { $type: 'app.certified.defs#did', did: member.member_did },
            validFrom: sqliteToIso(member.added_at),
            createdAt: now,
          },
          member.note,
        ),
      })
    }
  }

  await applyOps(ctx, groupDid, db, ops, now)
}

async function createDefinition(
  ctx: AppContext,
  groupDid: string,
  db: GroupDb,
  now: string,
): Promise<Definition> {
  const record: RecordValue = {
    $type: BADGE_DEFINITION,
    badgeType: MEMBERSHIP_BADGE_TYPE,
    title: 'Member',
    description: 'A member of this organization.',
    allowedIssuers: [{ did: groupDid }],
    createdAt: now,
  }
  const res = await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
    agent.com.atproto.repo.createRecord({
      repo: groupDid,
      collection: BADGE_DEFINITION,
      rkey: TID.nextStr(),
      record,
    }),
  )
  const definition = { uri: res.data.uri, cid: res.data.cid, record }
  await db
    .updateTable('group_settings')
    .set({
      membership_definition_uri: definition.uri,
      membership_definition_cid: definition.cid,
      membership_definition_record: JSON.stringify(record),
    })
    .where('id', '=', 1)
    .execute()
  return definition
}

/**
 * The group's membership badge definition, as the repo holds it: created
 * when there is none yet, and put back exactly as written when it was
 * deleted or edited outside the service. Its URI and CID then stay the same,
 * so every award's reference to it, and every acceptance, still holds.
 */
async function ensureDefinition(
  ctx: AppContext,
  groupDid: string,
  db: GroupDb,
  stored: Definition | null,
  now: string,
): Promise<Definition> {
  if (!stored) return createDefinition(ctx, groupDid, db, now)
  const current = await readRecord(ctx, groupDid, stored.uri)
  if (!stored.record) {
    // No copy to restore from: keep it while it exists, else write a new one.
    return current ? stored : createDefinition(ctx, groupDid, db, now)
  }
  if (current && sameRecord(current, stored.record)) return stored

  const res = await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
    agent.com.atproto.repo.putRecord({
      repo: groupDid,
      collection: BADGE_DEFINITION,
      rkey: rkeyOf(stored.uri),
      record: stored.record!,
    }),
  )
  ctx.logger.warn(
    { groupDid, uri: stored.uri, deleted: current === null },
    'restored a membership definition changed outside the group service',
  )
  if (res.data.cid === stored.cid) return stored
  // Not expected (same content, same CID); if it happens, awards are
  // rewritten to name the new version as they are reconciled.
  await db
    .updateTable('group_settings')
    .set({ membership_definition_cid: res.data.cid })
    .where('id', '=', 1)
    .execute()
  return { ...stored, cid: res.data.cid }
}

/**
 * The awards among `rows` that the group's repo still holds, by URI, with
 * their content. `listAll` reads every award in the repo in pages (for the
 * whole group); otherwise each is read on its own.
 */
async function publishedAwards(
  ctx: AppContext,
  groupDid: string,
  rows: AwardRow[],
  listAll: boolean,
): Promise<Map<string, RecordValue>> {
  const found = new Map<string, RecordValue>()
  if (rows.length === 0) return found
  if (listAll) {
    const wanted = new Set(rows.map((row) => row.uri))
    let cursor: string | undefined
    do {
      const res = await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
        agent.com.atproto.repo.listRecords({
          repo: groupDid,
          collection: BADGE_AWARD,
          limit: 100,
          cursor,
        }),
      )
      for (const record of res.data.records) {
        if (wanted.has(record.uri)) found.set(record.uri, record.value)
      }
      cursor = res.data.cursor === cursor ? undefined : res.data.cursor
    } while (cursor)
    return found
  }
  for (const row of rows) {
    const value = await readRecord(ctx, groupDid, row.uri)
    if (value) found.set(row.uri, value)
  }
  return found
}

/** A record in the group's repo, or null when there is none at `uri`. Other failures throw. */
async function readRecord(
  ctx: AppContext,
  groupDid: string,
  uri: string,
): Promise<RecordValue | null> {
  try {
    const res = await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
      agent.com.atproto.repo.getRecord({
        repo: groupDid,
        collection: collectionOf(uri),
        rkey: rkeyOf(uri),
      }),
    )
    return res.data.value
  } catch (err) {
    if (err instanceof XRPCError && err.customErrorName === 'RecordNotFound') return null
    throw err
  }
}

/** Whether two records hold the same content, whatever the order of their keys. */
function sameRecord(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => (value as RecordValue)[key] !== undefined)
        .map((key) => [key, canonical((value as RecordValue)[key])]),
    )
  }
  return value
}

/**
 * Write `ops` to the group's repo in batches and record each batch locally
 * once the PDS accepts it. If a batch fails, its new awards are deleted on a
 * best-effort basis (the write may have landed even though the call failed),
 * so a retry never leaves two awards for one member.
 */
async function applyOps(
  ctx: AppContext,
  groupDid: string,
  db: GroupDb,
  ops: Op[],
  now: string,
): Promise<void> {
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const batch = ops.slice(i, i + BATCH_SIZE)
    const writes = batch.flatMap((op) => (op.kind === 'forget' ? [] : [toWrite(op)]))
    if (writes.length > 0) {
      try {
        await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
          agent.com.atproto.repo.applyWrites({ repo: groupDid, writes }),
        )
      } catch (err) {
        await deleteCreated(ctx, groupDid, batch)
        throw err
      }
    }
    await db.transaction().execute(async (tx) => {
      for (const op of batch) {
        if (op.kind === 'create') {
          await tx
            .insertInto('membership_awards')
            .values({
              uri: `at://${groupDid}/${BADGE_AWARD}/${op.rkey}`,
              member_did: op.memberDid,
              record: JSON.stringify(op.record),
            })
            .execute()
        } else if (op.kind === 'delete' || op.kind === 'forget') {
          await tx.deleteFrom('membership_awards').where('uri', '=', op.award.uri).execute()
        } else {
          await tx
            .updateTable('membership_awards')
            .set({
              record: JSON.stringify(op.record),
              ...(op.kind === 'end' ? { ended_at: now } : {}),
            })
            .where('uri', '=', op.award.uri)
            .execute()
        }
      }
    })
  }
}

function toWrite(op: Exclude<Op, { kind: 'forget' }>) {
  switch (op.kind) {
    case 'create':
      return {
        $type: 'com.atproto.repo.applyWrites#create' as const,
        collection: BADGE_AWARD,
        rkey: op.rkey,
        value: op.record,
      }
    case 'restore':
      return {
        $type: 'com.atproto.repo.applyWrites#create' as const,
        collection: BADGE_AWARD,
        rkey: rkeyOf(op.award.uri),
        value: op.record,
      }
    case 'update':
    case 'end':
      return {
        $type: 'com.atproto.repo.applyWrites#update' as const,
        collection: BADGE_AWARD,
        rkey: rkeyOf(op.award.uri),
        value: op.record,
      }
    case 'delete':
      return {
        $type: 'com.atproto.repo.applyWrites#delete' as const,
        collection: BADGE_AWARD,
        rkey: rkeyOf(op.award.uri),
      }
  }
}

async function deleteCreated(ctx: AppContext, groupDid: string, batch: Op[]): Promise<void> {
  for (const op of batch) {
    if (op.kind !== 'create') continue
    try {
      await ctx.pdsAgents.withAgent(groupDid, (agent) =>
        agent.com.atproto.repo.deleteRecord({
          repo: groupDid,
          collection: BADGE_AWARD,
          rkey: op.rkey,
        }),
      )
    } catch (err) {
      ctx.logger.warn(
        { err, groupDid, rkey: op.rkey },
        'could not clean up a membership award after a failed write',
      )
    }
  }
}

function withNote(record: AwardRecord, note: string | null): AwardRecord {
  const { note: _previous, ...rest } = record
  return note ? { ...rest, note } : rest
}

function withValidUntil(award: AwardRow, now: string): AwardRecord {
  return { ...(JSON.parse(award.record) as AwardRecord), validUntil: now }
}

/** The award naming the current version of the group's definition. */
function withBadge(record: AwardRecord, definition: Definition): AwardRecord {
  if (record.badge?.uri === definition.uri && record.badge?.cid === definition.cid) return record
  return { ...record, badge: { uri: definition.uri, cid: definition.cid } }
}

function rkeyOf(uri: string): string {
  return uri.slice(uri.lastIndexOf('/') + 1)
}

/** The collection of an `at://did/collection/rkey` URI. */
function collectionOf(uri: string): string {
  return uri.split('/')[3] ?? ''
}

/**
 * Refuse a generic repo write (createRecord, putRecord, deleteRecord) that
 * would touch the group's membership records, with a `denied` audit entry.
 */
export async function assertNotMembershipWrite(
  ctx: AppContext,
  groupDb: GroupDb,
  groupDid: string,
  callerDid: string,
  operation: string,
  write: { collection: string; rkey?: string; record?: Record<string, unknown> },
): Promise<void> {
  const reason = await reservedMembershipWrite(groupDb, groupDid, write)
  if (!reason) return
  await ctx.audit.log(groupDb, callerDid, operation, 'denied', {
    collection: write.collection,
    ...(write.rkey ? { rkey: write.rkey } : {}),
    reason,
  })
  throw new ForbiddenError(reason)
}
