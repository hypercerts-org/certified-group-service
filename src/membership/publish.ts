import { TID } from '@atproto/common-web'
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
 */

export const BADGE_DEFINITION = 'app.certified.badge.definition'
export const BADGE_AWARD = 'app.certified.badge.award'
export const MEMBERSHIP_BADGE_TYPE = 'membership'
export const MEMBER_VISIBILITIES: MemberVisibility[] = ['public', 'perMember', 'private']

/** Writes per `applyWrites` call; the PDS allows 200. */
const BATCH_SIZE = 100

type GroupDb = Kysely<GroupDatabase>
type AwardRow = Selectable<GroupDatabase['membership_awards']>
type AwardRecord = Record<string, unknown> & { note?: string }

export interface GroupSettings {
  memberVisibility: MemberVisibility
  definition: { uri: string; cid: string } | null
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
        ? { uri: row.membership_definition_uri, cid: row.membership_definition_cid }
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
 * the group's membership lock. When either step fails, `undo` (if given) runs
 * before the error is rethrown.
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
    try {
      await options.change?.()
      await reconcile(ctx, groupDid, options.scope)
    } catch (err) {
      if (options.undo) await options.undo()
      throw err
    }
  })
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
    const ops: Op[] = options.erase
      ? awards.map((award) => ({ kind: 'delete', award }))
      : awards
          .filter((award) => award.ended_at === null)
          .map((award) => ({ kind: 'end', award, record: withValidUntil(award, now) }))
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
  | { kind: 'update'; award: AwardRow; record: AwardRecord }
  | { kind: 'end'; award: AwardRow; record: AwardRecord }
  | { kind: 'delete'; award: AwardRow }

/** Bring the published awards of `scope` (or every member) in line with intent. Caller holds the lock. */
async function reconcile(ctx: AppContext, groupDid: string, scope?: string[]): Promise<void> {
  if (scope && scope.length === 0) return
  const db = ctx.groupDbs.get(groupDid)
  const settings = await getGroupSettings(db)

  let membersQuery = db
    .selectFrom('group_members')
    .select(['member_did', 'added_at', 'public', 'note'])
  let awardsQuery = db.selectFrom('membership_awards').selectAll().where('ended_at', 'is', null)
  if (scope) {
    membersQuery = membersQuery.where('member_did', 'in', scope)
    awardsQuery = awardsQuery.where('member_did', 'in', scope)
  }
  const [members, openAwards] = await Promise.all([membersQuery.execute(), awardsQuery.execute()])
  const open = new Map(openAwards.map((a) => [a.member_did, a]))

  const now = new Date().toISOString()
  const toCreate: typeof members = []
  const ops: Op[] = []
  for (const member of members) {
    const want = publishes(settings.memberVisibility, member.public === 1)
    const award = open.get(member.member_did)
    open.delete(member.member_did)
    if (want && !award) {
      toCreate.push(member)
    } else if (!want && award) {
      ops.push({ kind: 'delete', award })
    } else if (want && award) {
      const record = JSON.parse(award.record) as AwardRecord
      if ((record.note ?? null) !== (member.note ?? null)) {
        ops.push({ kind: 'update', award, record: withNote(record, member.note) })
      }
    }
  }
  // An open award for someone no longer on the roster: the membership ended.
  for (const award of open.values()) {
    ops.push({ kind: 'end', award, record: withValidUntil(award, now) })
  }

  if (toCreate.length > 0) {
    const definition = settings.definition ?? (await createDefinition(ctx, groupDid, db, now))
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
): Promise<{ uri: string; cid: string }> {
  const res = await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
    agent.com.atproto.repo.createRecord({
      repo: groupDid,
      collection: BADGE_DEFINITION,
      rkey: TID.nextStr(),
      record: {
        $type: BADGE_DEFINITION,
        badgeType: MEMBERSHIP_BADGE_TYPE,
        title: 'Member',
        description: 'A member of this organization.',
        allowedIssuers: [{ did: groupDid }],
        createdAt: now,
      },
    }),
  )
  const definition = { uri: res.data.uri, cid: res.data.cid }
  await db
    .updateTable('group_settings')
    .set({ membership_definition_uri: definition.uri, membership_definition_cid: definition.cid })
    .where('id', '=', 1)
    .execute()
  return definition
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
    try {
      await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
        agent.com.atproto.repo.applyWrites({ repo: groupDid, writes: batch.map(toWrite) }),
      )
    } catch (err) {
      await deleteCreated(ctx, groupDid, batch)
      throw err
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
        } else if (op.kind === 'delete') {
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

function toWrite(op: Op) {
  switch (op.kind) {
    case 'create':
      return {
        $type: 'com.atproto.repo.applyWrites#create' as const,
        collection: BADGE_AWARD,
        rkey: op.rkey,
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

function rkeyOf(uri: string): string {
  return uri.slice(uri.lastIndexOf('/') + 1)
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
