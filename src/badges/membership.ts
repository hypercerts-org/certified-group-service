/**
 * Membership badges: the group service publishes each group's public membership
 * as `app.certified.badge.*` records in the GROUP's own repo, written with the
 * group's stored credentials (the same path `group.repo.createRecord` uses).
 *
 * - One `app.certified.badge.definition` per group (badgeType `membership`), at
 *   the fixed rkey {@link MEMBERSHIP_BADGE_DEFINITION_RKEY}.
 * - One `app.certified.badge.award` per membership period. Removing a member
 *   ends the period (`validUntil`); `eraseHistory` deletes the records instead;
 *   re-adding a member starts a new period with a new award.
 *
 * The per-group `membership_awards` table is the source of truth for what the
 * records should say. Handlers change it synchronously, then
 * {@link flushMembershipAwards} pushes every pending row to the PDS. A failed PDS
 * write never fails the membership operation: the row stays pending and is
 * retried by the next flush for that group (any later member.add / remove /
 * role.set, an ownership change, or `settings.set`). Award rkeys are assigned
 * before the first write, so a retry overwrites the same record rather than
 * creating a duplicate.
 */
import type { Agent } from '@atproto/api'
import { TID } from '@atproto/common-web'
import { sql, type Kysely } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
// A generic per-group promise queue. Reused here, under its own instance, to
// serialize flushes per group so two handlers cannot write the definition or
// the same award concurrently.
import { OwnershipLock as PerGroupQueue } from '../transfer/ownership-lock.js'

export const MEMBERSHIP_VISIBILITIES = ['public', 'memberChoice', 'none'] as const
export type MembershipVisibility = (typeof MEMBERSHIP_VISIBILITIES)[number]
export const DEFAULT_MEMBERSHIP_VISIBILITY: MembershipVisibility = 'public'

export const BADGE_DEFINITION_COLLECTION = 'app.certified.badge.definition'
export const BADGE_AWARD_COLLECTION = 'app.certified.badge.award'
export const MEMBERSHIP_BADGE_TYPE = 'membership'
export const MEMBERSHIP_BADGE_TITLE = 'Group member'

/**
 * Record key of every group's membership badge definition.
 *
 * The definition lexicon declares `key: tid`, so a literal key such as
 * `membership` would not be a valid record key for it. The zero TID (timestamp
 * 0, clock id 0) is a valid TID that never collides with a generated one, so
 * every group uses it: the definition's URI is derivable from the group DID
 * alone, and writing it is idempotent.
 */
export const MEMBERSHIP_BADGE_DEFINITION_RKEY = '2222222222222'

/** Profile records consulted (in order) for the group's display name. */
const PROFILE_COLLECTIONS = ['app.certified.actor.profile', 'app.bsky.actor.profile']

export interface StrongRef {
  uri: string
  cid: string
}

export interface FlushResult {
  /** PDS writes (puts and deletes) that succeeded in this flush. */
  written: number
  /** Rows still waiting for a PDS write after this flush. */
  pending: number
}

export interface SyncResult extends FlushResult {
  /** Awards created for current members who had none. */
  backfilled: number
}

type AwardRow = {
  rkey: string
  member_did: string
  role: string
  valid_from: string
  valid_until: string | null
  created_at: string
  revision: number
  synced_revision: number | null
  erased: number
}

const flushQueue = new PerGroupQueue()

export function isMembershipVisibility(value: unknown): value is MembershipVisibility {
  return typeof value === 'string' && (MEMBERSHIP_VISIBILITIES as readonly string[]).includes(value)
}

export function membershipBadgeDefinitionUri(groupDid: string): string {
  return `at://${groupDid}/${BADGE_DEFINITION_COLLECTION}/${MEMBERSHIP_BADGE_DEFINITION_RKEY}`
}

export function membershipAwardUri(groupDid: string, rkey: string): string {
  return `at://${groupDid}/${BADGE_AWARD_COLLECTION}/${rkey}`
}

/** The award `note`: the role as display text, omitted for plain members. */
export function awardNote(role: string): string | undefined {
  return role === 'member' ? undefined : role
}

export function buildDefinitionRecord(groupDid: string, groupName: string, createdAt: string) {
  return {
    $type: BADGE_DEFINITION_COLLECTION,
    badgeType: MEMBERSHIP_BADGE_TYPE,
    title: MEMBERSHIP_BADGE_TITLE,
    // The lexicon caps description at 500 graphemes; a profile display name or
    // handle is far shorter, but never let an odd one break the write.
    description: `Member of ${groupName}.`.slice(0, 500),
    allowedIssuers: [{ $type: 'app.certified.defs#did', did: groupDid }],
    createdAt,
  }
}

export function buildAwardRecord(
  definition: StrongRef,
  row: Pick<AwardRow, 'member_did' | 'role' | 'valid_from' | 'valid_until' | 'created_at'>,
) {
  const note = awardNote(row.role)
  return {
    $type: BADGE_AWARD_COLLECTION,
    badge: { uri: definition.uri, cid: definition.cid },
    subject: { $type: 'app.certified.defs#did', did: row.member_did },
    ...(note !== undefined ? { note } : {}),
    validFrom: row.valid_from,
    ...(row.valid_until !== null ? { validUntil: row.valid_until } : {}),
    createdAt: row.created_at,
  }
}

// --- settings ---------------------------------------------------------------

export async function getMembershipVisibility(
  groupDb: Kysely<GroupDatabase>,
): Promise<MembershipVisibility> {
  const row = await groupDb
    .selectFrom('group_settings')
    .select('membership_visibility')
    .where('id', '=', 1)
    .executeTakeFirst()
  const value = row?.membership_visibility
  return isMembershipVisibility(value) ? value : DEFAULT_MEMBERSHIP_VISIBILITY
}

export async function setMembershipVisibility(
  groupDb: Kysely<GroupDatabase>,
  visibility: MembershipVisibility,
): Promise<void> {
  await groupDb
    .insertInto('group_settings')
    .values({ id: 1, membership_visibility: visibility })
    .onConflict((oc) =>
      oc.column('id').doUpdateSet({
        membership_visibility: visibility,
        updated_at: sql`datetime('now')`,
      }),
    )
    .execute()
}

async function getDefinitionCid(groupDb: Kysely<GroupDatabase>): Promise<string | null> {
  const row = await groupDb
    .selectFrom('group_settings')
    .select('membership_badge_definition_cid')
    .where('id', '=', 1)
    .executeTakeFirst()
  return row?.membership_badge_definition_cid ?? null
}

async function storeDefinitionCid(groupDb: Kysely<GroupDatabase>, cid: string): Promise<void> {
  await groupDb
    .insertInto('group_settings')
    .values({ id: 1, membership_badge_definition_cid: cid })
    .onConflict((oc) => oc.column('id').doUpdateSet({ membership_badge_definition_cid: cid }))
    .execute()
}

// --- local award state ------------------------------------------------------

function sqliteToIso(timestamp: string): string {
  return new Date(timestamp + 'Z').toISOString()
}

/**
 * Make one DID's award rows match its current membership. DB-only.
 *
 * - Member with an open award: refresh the role (bumps the revision if changed).
 * - Member without one: open a new award, unless visibility is `none`.
 * - Not a member but an open award exists: end it at `now`.
 *
 * Returns true when a new award was opened.
 */
async function reconcileMember(
  groupDb: Kysely<GroupDatabase>,
  memberDid: string,
  visibility: MembershipVisibility,
  now: string,
): Promise<boolean> {
  const [member, open] = await Promise.all([
    groupDb
      .selectFrom('group_members')
      .select(['role', 'added_at'])
      .where('member_did', '=', memberDid)
      .executeTakeFirst(),
    groupDb
      .selectFrom('membership_awards')
      .select(['rkey', 'role'])
      .where('member_did', '=', memberDid)
      .where('valid_until', 'is', null)
      .executeTakeFirst(),
  ])

  if (member && open) {
    if (open.role !== member.role) {
      await groupDb
        .updateTable('membership_awards')
        .set({ role: member.role, revision: sql`revision + 1` })
        .where('rkey', '=', open.rkey)
        .execute()
    }
    return false
  }
  if (member) {
    if (visibility === 'none') return false
    // DO NOTHING on conflict: the partial unique index allows one open award per
    // member, so a concurrent reconcile of the same DID cannot open a second one.
    const result = await groupDb
      .insertInto('membership_awards')
      .values({
        rkey: TID.nextStr(),
        member_did: memberDid,
        role: member.role,
        valid_from: sqliteToIso(member.added_at),
        created_at: now,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst()
    return Number(result.numInsertedOrUpdatedRows ?? 0) > 0
  }
  if (open) {
    await groupDb
      .updateTable('membership_awards')
      .set({ valid_until: now, revision: sql`revision + 1` })
      .where('rkey', '=', open.rkey)
      .execute()
  }
  return false
}

/** Mark every award of `memberDid` for deletion from the PDS. DB-only. */
async function eraseMember(
  groupDb: Kysely<GroupDatabase>,
  memberDid: string,
  now: string,
): Promise<void> {
  await groupDb
    .updateTable('membership_awards')
    .set({
      erased: 1,
      valid_until: sql`coalesce(valid_until, ${now})`,
      revision: sql`revision + 1`,
    })
    .where('member_did', '=', memberDid)
    .where('erased', '=', 0)
    .execute()
}

// --- PDS writes -------------------------------------------------------------

async function getRecordOrNull(
  agent: Agent,
  repo: string,
  collection: string,
  rkey: string,
): Promise<{ cid?: string; value: Record<string, unknown> } | null> {
  try {
    const res = await agent.com.atproto.repo.getRecord({ repo, collection, rkey })
    return { cid: res.data.cid, value: res.data.value }
  } catch (err) {
    if ((err as { error?: string })?.error === 'RecordNotFound') return null
    throw err
  }
}

/**
 * The group's display name for the definition's description: the profile
 * display name if there is one, else the handle, else the DID. Best-effort —
 * any lookup failure falls through to the next option.
 */
async function resolveGroupName(
  ctx: AppContext,
  agent: Agent,
  groupDid: string,
  handle: string | undefined,
): Promise<string> {
  for (const collection of PROFILE_COLLECTIONS) {
    try {
      const profile = await getRecordOrNull(agent, groupDid, collection, 'self')
      const displayName = profile?.value.displayName
      if (typeof displayName === 'string' && displayName.trim().length > 0) {
        return displayName.trim()
      }
    } catch {
      // try the next source
    }
  }
  if (handle) return handle
  try {
    const data = await ctx.idResolver.did.resolveAtprotoData(groupDid)
    if (data.handle) return data.handle
  } catch {
    // fall back to the DID
  }
  return groupDid
}

/** Must run inside the group's flush queue. */
async function ensureDefinitionLocked(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
  handle?: string,
): Promise<StrongRef> {
  const uri = membershipBadgeDefinitionUri(groupDid)
  const cached = await getDefinitionCid(groupDb)
  if (cached) return { uri, cid: cached }

  const cid = await ctx.pdsAgents.withAgent(groupDid, async (agent) => {
    // Adopt a definition that is already there (a re-imported group, or a
    // write whose response was lost) instead of rewriting it, so awards that
    // reference its CID stay valid.
    const existing = await getRecordOrNull(
      agent,
      groupDid,
      BADGE_DEFINITION_COLLECTION,
      MEMBERSHIP_BADGE_DEFINITION_RKEY,
    )
    if (existing?.cid && existing.value.badgeType === MEMBERSHIP_BADGE_TYPE) return existing.cid

    const name = await resolveGroupName(ctx, agent, groupDid, handle)
    const res = await agent.com.atproto.repo.putRecord({
      repo: groupDid,
      collection: BADGE_DEFINITION_COLLECTION,
      rkey: MEMBERSHIP_BADGE_DEFINITION_RKEY,
      record: buildDefinitionRecord(groupDid, name, new Date().toISOString()),
    })
    return res.data.cid
  })
  await storeDefinitionCid(groupDb, cid)
  return { uri, cid }
}

/**
 * Write (or adopt) the group's membership badge definition and cache its CID.
 * Throws if the PDS cannot be reached; callers that must not fail wrap it.
 */
export async function ensureMembershipBadgeDefinition(
  ctx: AppContext,
  groupDid: string,
  opts: { handle?: string } = {},
): Promise<StrongRef> {
  return flushQueue.run(groupDid, () =>
    ensureDefinitionLocked(ctx, groupDid, ctx.groupDbs.get(groupDid), opts.handle),
  )
}

/**
 * Push every pending award row of the group to its PDS.
 *
 * Under `none`, an award that was never published stays unpublished, and an
 * open award is not updated; only ending an already-published award and
 * erasing are written, so no award keeps claiming a membership that has ended.
 *
 * PDS failures are logged and leave the row pending; only a database failure
 * throws.
 */
export async function flushMembershipAwards(
  ctx: AppContext,
  groupDid: string,
): Promise<FlushResult> {
  return flushQueue.run(groupDid, async () => {
    const groupDb = ctx.groupDbs.get(groupDid)
    const visibility = await getMembershipVisibility(groupDb)
    const rows: AwardRow[] = await groupDb
      .selectFrom('membership_awards')
      .select([
        'rkey',
        'member_did',
        'role',
        'valid_from',
        'valid_until',
        'created_at',
        'revision',
        'synced_revision',
        'erased',
      ])
      .where((eb) =>
        eb.or([
          eb('erased', '=', 1),
          eb('synced_revision', 'is', null),
          eb('synced_revision', '<', eb.ref('revision')),
        ]),
      )
      .orderBy('created_at')
      .orderBy('rkey')
      .execute()

    let written = 0
    let pending = 0
    let definition: StrongRef | null | undefined

    for (const row of rows) {
      try {
        if (row.erased) {
          await ctx.pdsAgents.withAgent(groupDid, (agent) =>
            agent.com.atproto.repo.deleteRecord({
              repo: groupDid,
              collection: BADGE_AWARD_COLLECTION,
              rkey: row.rkey,
            }),
          )
          // Erased rows are terminal — nothing changes them again — so the row
          // can go as soon as the record has.
          await groupDb.deleteFrom('membership_awards').where('rkey', '=', row.rkey).execute()
          written++
          continue
        }

        if (visibility === 'none' && (row.valid_until === null || row.synced_revision === null)) {
          pending++
          continue
        }

        if (definition === undefined) {
          try {
            definition = await ensureDefinitionLocked(ctx, groupDid, groupDb)
          } catch (err) {
            definition = null
            ctx.logger.warn(
              { err, groupDid },
              'membership badge: could not write the badge definition; awards left pending',
            )
          }
        }
        if (definition === null) {
          pending++
          continue
        }

        const record = buildAwardRecord(definition, row)
        const res = await ctx.pdsAgents.withAgent(groupDid, (agent) =>
          agent.com.atproto.repo.putRecord({
            repo: groupDid,
            collection: BADGE_AWARD_COLLECTION,
            rkey: row.rkey,
            record,
          }),
        )
        // Record the revision we wrote, not "in sync": if the row changed while
        // the write was in flight it stays pending and the next flush rewrites it.
        await groupDb
          .updateTable('membership_awards')
          .set({ cid: res.data.cid, synced_revision: row.revision })
          .where('rkey', '=', row.rkey)
          .execute()
        written++
      } catch (err) {
        pending++
        ctx.logger.warn(
          { err, groupDid, rkey: row.rkey, memberDid: row.member_did },
          'membership badge: award write failed; left pending for retry',
        )
      }
    }

    return { written, pending }
  })
}

/**
 * Bring the group's award records in line with membership after a change to
 * the given DIDs, then flush. `reconcile` opens, refreshes or ends each DID's
 * award to match its current membership; `erase` deletes every award of a DID.
 *
 * Never throws: a membership operation must not fail because its badge could
 * not be written. Failures are logged and left pending for the next flush.
 */
export async function updateMembershipAwards(
  ctx: AppContext,
  groupDid: string,
  change: { reconcile?: string[]; erase?: string[] },
): Promise<void> {
  try {
    const groupDb = ctx.groupDbs.get(groupDid)
    const visibility = await getMembershipVisibility(groupDb)
    const now = new Date().toISOString()
    for (const did of change.erase ?? []) await eraseMember(groupDb, did, now)
    for (const did of change.reconcile ?? []) {
      await reconcileMember(groupDb, did, visibility, now)
    }
    await flushMembershipAwards(ctx, groupDid)
  } catch (err) {
    ctx.logger.error({ err, groupDid }, 'membership badge: failed to update award state')
  }
}

/**
 * Idempotent backfill and reconciliation for one group: open an award for every
 * current member who lacks one (unless visibility is `none`), refresh roles that
 * drifted, end awards of DIDs that are no longer members, then flush everything
 * pending. Safe to run any number of times.
 */
export async function syncMembershipAwards(ctx: AppContext, groupDid: string): Promise<SyncResult> {
  const groupDb = ctx.groupDbs.get(groupDid)
  const visibility = await getMembershipVisibility(groupDb)
  const now = new Date().toISOString()

  const [members, open] = await Promise.all([
    groupDb.selectFrom('group_members').select('member_did').execute(),
    groupDb
      .selectFrom('membership_awards')
      .select('member_did')
      .where('valid_until', 'is', null)
      .execute(),
  ])
  const dids = new Set([...members, ...open].map((r) => r.member_did))

  let backfilled = 0
  for (const did of dids) {
    if (await reconcileMember(groupDb, did, visibility, now)) backfilled++
  }
  const { written, pending } = await flushMembershipAwards(ctx, groupDid)
  return { backfilled, written, pending }
}

/**
 * Seed a newly registered or imported group: write the badge definition and the
 * owner's award. Never throws — registration must not fail on a badge write.
 */
export async function initMembershipBadges(
  ctx: AppContext,
  groupDid: string,
  ownerDid: string,
  handle: string,
): Promise<void> {
  try {
    await ensureMembershipBadgeDefinition(ctx, groupDid, { handle })
  } catch (err) {
    ctx.logger.warn(
      { err, groupDid },
      'membership badge: could not write the badge definition at registration; will retry',
    )
  }
  await updateMembershipAwards(ctx, groupDid, { reconcile: [ownerDid] })
}

/**
 * Strong refs of the published, open awards of the given members, keyed by DID.
 * A member whose award has not been written yet is absent.
 */
export async function openAwardRefs(
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  memberDids: string[],
): Promise<Map<string, StrongRef>> {
  const refs = new Map<string, StrongRef>()
  if (memberDids.length === 0) return refs
  const rows = await groupDb
    .selectFrom('membership_awards')
    .select(['member_did', 'rkey', 'cid'])
    .where('member_did', 'in', memberDids)
    .where('valid_until', 'is', null)
    .where('cid', 'is not', null)
    .execute()
  for (const row of rows) {
    refs.set(row.member_did, { uri: membershipAwardUri(groupDid, row.rkey), cid: row.cid! })
  }
  return refs
}
