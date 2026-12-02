/**
 * Membership badges: the group service publishes each group's membership as
 * `app.certified.badge.*` records in the GROUP's own repo, written with the
 * group's stored credentials (the same path `group.repo.createRecord` uses).
 *
 * - One `app.certified.badge.definition` per group (badgeType `membership`), at
 *   the fixed rkey {@link MEMBERSHIP_BADGE_DEFINITION_RKEY}.
 * - One `app.certified.badge.award` per membership period. Removing a member
 *   ends the period (`validUntil`); `eraseHistory` deletes the records instead;
 *   re-adding a member starts a new period with a new award.
 *
 * The per-group `membership_awards` table is the source of truth for what the
 * records should say; the repo is a projection of it. Request handlers only
 * change the table (local, synchronous SQLite) and then schedule a flush, which
 * runs in the background on a per-group queue and pushes every pending row to
 * the PDS. A request never waits for the group's PDS, and a failed write never
 * fails a membership operation: the row stays pending and the next flush for
 * that group retries it (the next membership change, `settings.set`, or the
 * retry pass at boot). Award rkeys are assigned before the first write, so a
 * retry overwrites the same record rather than creating a duplicate.
 *
 * These records are reserved: {@link assertNotReservedBadgeRecord} refuses any
 * write through the generic repo endpoints that would forge, overwrite or
 * delete them.
 */
import type { Agent } from '@atproto/api'
import { TID } from '@atproto/common-web'
import { AtUri, isValidAtUri, isValidDatetime, isValidDid, isValidRecordKey } from '@atproto/syntax'
import { XRPCError } from '@atproto/xrpc-server'
import type Database from 'better-sqlite3'
import { sql, type Kysely } from 'kysely'
import { CID } from 'multiformats/cid'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import { ROLE_HIERARCHY, type Operation, type Role } from '../rbac/permissions.js'
// A generic per-group promise queue, reused under its own instance: badge work
// for one group runs one job at a time, so two jobs never write the
// definition or the same award concurrently.
import { OwnershipLock as PerGroupQueue } from '../transfer/ownership-lock.js'

export const MEMBERSHIP_VISIBILITIES = ['public', 'memberChoice', 'none'] as const
export type MembershipVisibility = (typeof MEMBERSHIP_VISIBILITIES)[number]
export const DEFAULT_MEMBERSHIP_VISIBILITY: MembershipVisibility = 'public'

export const BADGE_DEFINITION_COLLECTION = 'app.certified.badge.definition'
export const BADGE_AWARD_COLLECTION = 'app.certified.badge.award'
export const MEMBERSHIP_BADGE_TYPE = 'membership'
export const MEMBERSHIP_BADGE_TITLE = 'Group member'
const DID_UNION_TYPE = 'app.certified.defs#did'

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

/** Longest group name put into the definition's description, in code points. */
const MAX_GROUP_NAME_LENGTH = 100

/**
 * Time bounds for talking to the group's PDS. Not configuration: exported so
 * tests can shorten them.
 */
export const membershipBadgeLimits = {
  /** Upper bound on any single call to the group's PDS. */
  callTimeoutMs: 10_000,
  /**
   * How long group.destroy may spend on badges, counted from when it is called:
   * waiting for the group's queue, ending awards and writing them.
   */
  destroyBudgetMs: 30_000,
  /** Pause between groups in the boot-time retry pass. */
  bootRetryPauseMs: 250,
  /** Upper bound on the boot-time retry of any one group. */
  bootRetryGroupBudgetMs: 60_000,
  /** Most listRecords pages read when taking over a repo's existing awards. */
  adoptMaxPages: 100,
  /** Upper bound on taking over a repo's existing awards. */
  adoptBudgetMs: 60_000,
  /** Wait before retrying a takeover that hit one of the bounds above (doubles, capped). */
  adoptBackoffMs: 60_000,
  adoptBackoffMaxMs: 3_600_000,
  /** A sync re-reads the definition at most this often per group. */
  definitionVerifyIntervalMs: 60_000,
}

/** Records per listRecords page requested during a takeover. */
const LIST_PAGE_SIZE = 100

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

export interface SyncResult {
  /** Awards opened for current members who had none. */
  backfilled: number
  /** Award writes waiting when the call returned; they run in the background. */
  queued: number
}

type AwardRow = {
  rkey: string
  member_did: string
  role: string
  valid_from: string
  valid_until: string | null
  created_at: string
  cid: string | null
  revision: number
  synced_revision: number | null
  erased: number
}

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

/**
 * A group name (its handle, or its DID) as plain, single-line, bounded text:
 * control and bidirectional-override characters become spaces, whitespace
 * collapses, and anything past {@link MAX_GROUP_NAME_LENGTH} is cut with an
 * ellipsis.
 */
export function plainTextName(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2028\u2029\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const chars = Array.from(cleaned)
  if (chars.length <= MAX_GROUP_NAME_LENGTH) return cleaned
  return `${chars
    .slice(0, MAX_GROUP_NAME_LENGTH - 1)
    .join('')
    .trimEnd()}…`
}

export function buildDefinitionRecord(groupDid: string, groupName: string, createdAt: string) {
  return {
    $type: BADGE_DEFINITION_COLLECTION,
    badgeType: MEMBERSHIP_BADGE_TYPE,
    title: MEMBERSHIP_BADGE_TITLE,
    description: `Member of ${plainTextName(groupName)}.`,
    allowedIssuers: [{ $type: DID_UNION_TYPE, did: groupDid }],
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
    subject: { $type: DID_UNION_TYPE, did: row.member_did },
    ...(note !== undefined ? { note } : {}),
    validFrom: row.valid_from,
    ...(row.valid_until !== null ? { validUntil: row.valid_until } : {}),
    createdAt: row.created_at,
  }
}

/**
 * The group's own membership definition, as the service writes it: badgeType
 * `membership` and the group as the only allowed issuer. Anything else at the
 * definition's key is replaced, never adopted — and so is a canonical-looking
 * record a member wrote there (see {@link memberAuthored}).
 */
function isCanonicalDefinition(value: Record<string, unknown>, groupDid: string): boolean {
  const issuers = value.allowedIssuers
  if (value.badgeType !== MEMBERSHIP_BADGE_TYPE || !Array.isArray(issuers)) return false
  if (issuers.length !== 1) return false
  const issuer = issuers[0] as { $type?: unknown; did?: unknown } | null
  return issuer?.$type === DID_UNION_TYPE && issuer.did === groupDid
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

async function readSettings(groupDb: Kysely<GroupDatabase>) {
  return groupDb
    .selectFrom('group_settings')
    .select(['membership_badge_definition_cid', 'membership_awards_adopted'])
    .where('id', '=', 1)
    .executeTakeFirst()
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

const PENDING_ROW = sql<boolean>`(erased = 1 OR synced_revision IS NULL OR synced_revision < revision)`

function isPending(row: AwardRow): boolean {
  return row.erased === 1 || row.synced_revision === null || row.synced_revision < row.revision
}

async function countPending(groupDb: Kysely<GroupDatabase>): Promise<number> {
  const row = await groupDb
    .selectFrom('membership_awards')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where(PENDING_ROW)
    .executeTakeFirstOrThrow()
  return Number(row.n)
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
): Promise<number> {
  const result = await groupDb
    .updateTable('membership_awards')
    .set({
      erased: 1,
      valid_until: sql`coalesce(valid_until, ${now})`,
      revision: sql`revision + 1`,
    })
    .where('member_did', '=', memberDid)
    .where('erased', '=', 0)
    .executeTakeFirst()
  return Number(result.numUpdatedRows)
}

/**
 * The highest role any of the DID's (not erased) awards records, or null when it
 * has none. `member.remove` uses it to apply the role rule to a former member,
 * whose role is otherwise gone with their membership.
 */
export async function highestAwardRole(
  groupDb: Kysely<GroupDatabase>,
  memberDid: string,
): Promise<Role | null> {
  const rows = await groupDb
    .selectFrom('membership_awards')
    .select('role')
    .where('member_did', '=', memberDid)
    .where('erased', '=', 0)
    .execute()
  let highest: Role | null = null
  for (const { role } of rows) {
    const known: Role = role in ROLE_HIERARCHY ? (role as Role) : 'member'
    if (highest === null || ROLE_HIERARCHY[known] > ROLE_HIERARCHY[highest]) highest = known
  }
  return highest
}

/**
 * Whether a member wrote this record through the generic repo endpoints (it has
 * an authorship row). The service never records authorship for its own badge
 * records, so a membership badge record with one is a member's — planted before
 * those endpoints refused them — and is never taken over as the service's own.
 */
async function memberAuthored(groupDb: Kysely<GroupDatabase>, uri: string): Promise<boolean> {
  const row = await groupDb
    .selectFrom('group_record_authors')
    .select('record_uri')
    .where('record_uri', '=', uri)
    .executeTakeFirst()
  return row !== undefined
}

/**
 * The award half of `member.remove`, for the caller to run inside the same
 * SQLite transaction that deletes the membership (synchronous, raw
 * connection), so a crash cannot keep the removal and lose the award change —
 * in particular an `eraseHistory` request. Ends the open award, or marks every
 * award of the member for deletion.
 */
export function recordRemovalInTransaction(
  raw: Database.Database,
  memberDid: string,
  erase: boolean,
  now: string,
): void {
  if (erase) {
    raw
      .prepare(
        `UPDATE membership_awards
           SET erased = 1, valid_until = coalesce(valid_until, ?), revision = revision + 1
         WHERE member_did = ? AND erased = 0`,
      )
      .run(now, memberDid)
  } else {
    raw
      .prepare(
        `UPDATE membership_awards
           SET valid_until = ?, revision = revision + 1
         WHERE member_did = ? AND valid_until IS NULL AND erased = 0`,
      )
      .run(now, memberDid)
  }
}

// --- talking to the group's PDS ----------------------------------------------

class PdsCallTimeout extends Error {
  constructor(ms: number) {
    super(`the group's PDS did not answer within ${ms} ms`)
  }
}

/**
 * One call to the group's PDS, bounded by {@link membershipBadgeLimits} and by
 * `deadline` when one is given. When the time is up the promise is rejected and
 * the request's signal aborted. A login the agent pool runs first never sees
 * the signal: it is abandoned, not cancelled, and finishes (or fails) on its own.
 */
async function pdsCall<T>(
  ctx: AppContext,
  groupDid: string,
  fn: (agent: Agent, opts: { signal: AbortSignal }) => Promise<T>,
  deadline?: number,
): Promise<T> {
  const ms = Math.max(
    0,
    Math.min(
      membershipBadgeLimits.callTimeoutMs,
      deadline === undefined ? Infinity : deadline - Date.now(),
    ),
  )
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new PdsCallTimeout(ms))
    }, ms)
  })
  const work = ctx.pdsAgents.withAgent(groupDid, (agent) =>
    fn(agent, { signal: controller.signal }),
  )
  // The loser of the race must not surface as an unhandled rejection.
  work.catch(() => {})
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Whether an error means the rest of a flush is pointless: the PDS is down,
 * timing out, rate-limiting, unreachable, or refusing the group's credentials.
 * Any other 4xx is about that one record, so the flush moves on.
 */
function stopsFlush(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status !== 'number') return true
  return status < 400 || status === 401 || status === 429 || status >= 500
}

function isInvalidSwap(err: unknown): boolean {
  return (err as { error?: unknown } | null)?.error === 'InvalidSwap'
}

async function getRecordOrNull(
  ctx: AppContext,
  groupDid: string,
  collection: string,
  rkey: string,
  deadline?: number,
): Promise<{ cid?: string; value: Record<string, unknown> } | null> {
  try {
    const res = await pdsCall(
      ctx,
      groupDid,
      (agent, opts) => agent.com.atproto.repo.getRecord({ repo: groupDid, collection, rkey }, opts),
      deadline,
    )
    return { cid: res.data.cid, value: res.data.value }
  } catch (err) {
    if ((err as { error?: string })?.error === 'RecordNotFound') return null
    throw err
  }
}

/**
 * The group's name for the definition's description: the handle given at
 * registration, else the handle in the group's DID document, else the DID.
 * Profile records are deliberately not consulted: any member can write the
 * group's certified profile, and the definition speaks for the group.
 */
async function resolveGroupName(
  ctx: AppContext,
  groupDid: string,
  handle: string | undefined,
): Promise<string> {
  if (handle) return handle
  try {
    const data = await ctx.idResolver.did.resolveAtprotoData(groupDid)
    if (data.handle) return data.handle
  } catch {
    // fall back to the DID
  }
  return groupDid
}

/**
 * Write (or adopt) the group's membership definition and return its strong
 * ref. Must run inside the group's queue.
 *
 * With a cached CID and no `verify`, nothing is read. Otherwise the record at
 * the definition's key is read: it is adopted only if it is canonical (see
 * {@link isCanonicalDefinition}), and rewritten otherwise. When the CID differs
 * from the cached one, every published award is queued for rewriting, so no
 * award keeps citing a CID that is no longer the definition.
 */
async function ensureDefinitionLocked(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
  opts: { handle?: string; verify?: boolean; deadline?: number } = {},
): Promise<StrongRef> {
  const uri = membershipBadgeDefinitionUri(groupDid)
  const cached = (await readSettings(groupDb))?.membership_badge_definition_cid ?? null
  if (cached && !opts.verify) return { uri, cid: cached }

  const existing = await getRecordOrNull(
    ctx,
    groupDid,
    BADGE_DEFINITION_COLLECTION,
    MEMBERSHIP_BADGE_DEFINITION_RKEY,
    opts.deadline,
  )
  const planted = existing !== null && (await memberAuthored(groupDb, uri))
  let cid: string
  if (existing?.cid && !planted && isCanonicalDefinition(existing.value, groupDid)) {
    cid = existing.cid
  } else {
    const name = await resolveGroupName(ctx, groupDid, opts.handle)
    // Swap on what was just read, so a concurrent change is not silently lost.
    const res = await pdsCall(
      ctx,
      groupDid,
      (agent, callOpts) =>
        agent.com.atproto.repo.putRecord(
          {
            repo: groupDid,
            collection: BADGE_DEFINITION_COLLECTION,
            rkey: MEMBERSHIP_BADGE_DEFINITION_RKEY,
            record: buildDefinitionRecord(groupDid, name, new Date().toISOString()),
            swapRecord: existing?.cid ?? null,
          },
          callOpts,
        ),
      opts.deadline,
    )
    cid = res.data.cid
    if (planted) {
      // The key is the service's; drop the member's authorship of it.
      await groupDb.deleteFrom('group_record_authors').where('record_uri', '=', uri).execute()
    }
  }

  if (cid !== cached) {
    await storeDefinitionCid(groupDb, cid)
    if (cached !== null) {
      ctx.logger.warn(
        { groupDid, previousCid: cached, cid },
        'membership badge: definition changed; rewriting published awards',
      )
      await groupDb
        .updateTable('membership_awards')
        .set({ revision: sql`revision + 1` })
        .where('erased', '=', 0)
        .where('synced_revision', 'is not', null)
        .execute()
    }
  }
  return { uri, cid }
}

/** A takeover stopped at one of its bounds: the PDS is misbehaving, or hostile. */
class AdoptionLimitError extends Error {}

/** An award record in the repo that cites the group's membership definition. */
interface ExistingAward {
  rkey: string
  cid: string
  subject: string
  note: unknown
  validFrom: string | undefined
  /** undefined: open; null: it claims an end, but not a valid datetime. */
  validUntil: string | null | undefined
  createdAt: string | undefined
}

function datetimeOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 64 && isValidDatetime(value)
    ? value
    : undefined
}

function isCid(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false
  try {
    CID.parse(value)
    return true
  } catch {
    return false
  }
}

/**
 * The fields a takeover needs from one listed record, or null when the record is
 * not a membership award of this group: it must sit in this repo's award
 * collection under a valid key, cite exactly the group's definition URI, and
 * name a valid DID as subject. Everything else on the record is dropped here, so
 * what a takeover keeps in memory is small whatever the PDS sends.
 */
function existingAward(record: unknown, groupDid: string): ExistingAward | null {
  const r = record as { uri?: unknown; cid?: unknown; value?: unknown } | null
  if (!r || typeof r.uri !== 'string' || !isValidAtUri(r.uri) || !isCid(r.cid)) return null
  const value = r.value as Record<string, unknown> | null
  if (!value || typeof value !== 'object') return null
  if ((value.badge as { uri?: unknown } | null)?.uri !== membershipBadgeDefinitionUri(groupDid)) {
    return null
  }
  const at = new AtUri(r.uri)
  if (at.host !== groupDid || at.collection !== BADGE_AWARD_COLLECTION) return null
  if (!isValidRecordKey(at.rkey)) return null
  const subject = (value.subject as { did?: unknown } | null)?.did
  if (typeof subject !== 'string' || subject.length > 2048 || !isValidDid(subject)) return null
  return {
    rkey: at.rkey,
    cid: r.cid,
    subject,
    note: value.note,
    validFrom: datetimeOrUndefined(value.validFrom),
    validUntil:
      value.validUntil === undefined ? undefined : (datetimeOrUndefined(value.validUntil) ?? null),
    createdAt: datetimeOrUndefined(value.createdAt),
  }
}

/**
 * Every membership award in the group's repo, listed page by page and filtered
 * as it goes. Bounded: at most `adoptMaxPages` pages, a page no larger than
 * requested, a cursor that never repeats, and `deadline` overall — breaking any
 * of them throws {@link AdoptionLimitError}.
 */
async function listExistingAwards(
  ctx: AppContext,
  groupDid: string,
  deadline: number,
): Promise<ExistingAward[]> {
  const found: ExistingAward[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; ; page++) {
    if (page >= membershipBadgeLimits.adoptMaxPages) {
      throw new AdoptionLimitError(`more than ${page} pages of award records`)
    }
    if (Date.now() >= deadline) throw new AdoptionLimitError('listing award records took too long')
    const res = await pdsCall(
      ctx,
      groupDid,
      (agent, opts) =>
        agent.com.atproto.repo.listRecords(
          { repo: groupDid, collection: BADGE_AWARD_COLLECTION, limit: LIST_PAGE_SIZE, cursor },
          opts,
        ),
      deadline,
    )
    const records: unknown = res.data.records
    if (!Array.isArray(records) || records.length > LIST_PAGE_SIZE) {
      throw new AdoptionLimitError('a listRecords page was larger than requested')
    }
    for (const record of records) {
      const award = existingAward(record, groupDid)
      if (award) found.push(award)
    }
    const next: unknown = res.data.cursor
    if (records.length === 0 || next === undefined || next === null || next === '') return found
    if (typeof next !== 'string' || next.length > 512 || seenCursors.has(next)) {
      throw new AdoptionLimitError('listRecords returned a repeated or invalid cursor')
    }
    seenCursors.add(next)
    cursor = next
  }
}

function roleFromNote(note: unknown): string {
  return note === 'admin' || note === 'owner' ? note : 'member'
}

/** Groups whose takeover hit a bound, and when it may be tried again. */
const adoptionBackoff = new Map<string, { until: number; delayMs: number }>()

/**
 * Take over award records already in the group's repo that cite its membership
 * definition — left there by an earlier registration of the same account
 * (destroy, then re-import). Runs once per group, inside its queue, before the
 * group's first award write; until it has succeeded no award is written, so a
 * re-imported group never opens a second award for someone who has one.
 *
 * - Ended records are tracked as they are, so `eraseHistory` can delete them.
 * - An open record of a current member becomes that member's award (rewritten
 *   with the current role and definition). A not-yet-published award the
 *   service opened meanwhile is dropped in its favour.
 * - Any other open record — a non-member's, or a second one for a member — is
 *   ended.
 * - A record a member wrote (it has an authorship row: written through the repo
 *   endpoints before they refused membership awards) is a forgery, not the
 *   service's: it is deleted, never taken over or rewritten.
 *
 * Returns false when the takeover could not run now: the repo could not be read
 * (retried by the next flush), or listing it broke a bound (logged, and not
 * retried before a back-off of `adoptBackoffMs`, doubling).
 */
async function adoptExistingAwardsLocked(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
  deadline: number | undefined,
): Promise<boolean> {
  if ((await readSettings(groupDb))?.membership_awards_adopted === 1) return true
  const backoff = adoptionBackoff.get(groupDid)
  if (backoff && Date.now() < backoff.until) return false

  let listed: ExistingAward[]
  try {
    listed = await listExistingAwards(
      ctx,
      groupDid,
      Math.min(Date.now() + membershipBadgeLimits.adoptBudgetMs, deadline ?? Infinity),
    )
  } catch (err) {
    if (err instanceof AdoptionLimitError) {
      const delayMs = backoff
        ? Math.min(backoff.delayMs * 2, membershipBadgeLimits.adoptBackoffMaxMs)
        : membershipBadgeLimits.adoptBackoffMs
      adoptionBackoff.set(groupDid, { until: Date.now() + delayMs, delayMs })
      ctx.logger.warn(
        { groupDid, reason: err.message, retryInMs: delayMs },
        "membership badge: gave up reading the group's existing award records; awards left pending",
      )
    } else {
      ctx.logger.warn(
        { err, groupDid },
        'membership badge: could not read existing award records; awards left pending',
      )
    }
    return false
  }
  adoptionBackoff.delete(groupDid)

  // Member-written records, looked up in batches.
  const planted = new Set<string>()
  for (let i = 0; i < listed.length; i += 500) {
    const uris = listed.slice(i, i + 500).map((r) => membershipAwardUri(groupDid, r.rkey))
    const rows = await groupDb
      .selectFrom('group_record_authors')
      .select('record_uri')
      .where('record_uri', 'in', uris)
      .execute()
    for (const row of rows) planted.add(row.record_uri)
  }

  // Newest first: of several open records for one member, the newest is kept.
  const records = listed.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  const inRepo = new Set(records.map((r) => r.rkey))
  const now = new Date().toISOString()
  const raw = ctx.groupDbs.getRaw(groupDid)

  const tracked = raw.prepare(`SELECT 1 FROM membership_awards WHERE rkey = ?`)
  const memberRole = raw.prepare(`SELECT role FROM group_members WHERE member_did = ?`)
  const openAward = raw.prepare(
    `SELECT rkey, synced_revision FROM membership_awards
      WHERE member_did = ? AND valid_until IS NULL`,
  )
  const insert = raw.prepare(
    `INSERT INTO membership_awards
       (rkey, member_did, role, valid_from, valid_until, created_at, cid, revision, synced_revision, erased)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
  let removedForgeries = 0
  raw.transaction(() => {
    for (const r of records) {
      if (tracked.get(r.rkey)) continue
      const did = r.subject
      const validFrom = r.validFrom ?? now
      const createdAt = r.createdAt ?? now
      if (planted.has(membershipAwardUri(groupDid, r.rkey))) {
        // A forgery: tracked only so the flush deletes it.
        insert.run(r.rkey, did, 'member', validFrom, r.validUntil ?? now, createdAt, r.cid, 0, 1)
        removedForgeries++
        continue
      }
      if (r.validUntil !== undefined) {
        // Ended: history, already in its final form, so tracked as in sync.
        // A record claiming an end it does not state validly is ended now.
        const validUntil = r.validUntil ?? now
        insert.run(
          r.rkey,
          did,
          roleFromNote(r.note),
          validFrom,
          validUntil,
          createdAt,
          r.cid,
          r.validUntil === null ? 0 : 1,
          0,
        )
        continue
      }
      const member = memberRole.get(did) as { role: string } | undefined
      let open = openAward.get(did) as { rkey: string; synced_revision: number | null } | undefined
      if (member && open && open.synced_revision === null && !inRepo.has(open.rkey)) {
        raw.prepare(`DELETE FROM membership_awards WHERE rkey = ?`).run(open.rkey)
        open = undefined
      }
      // synced_revision 0 < revision 1: pending, and marked as published.
      if (member && !open) {
        insert.run(r.rkey, did, member.role, validFrom, null, createdAt, r.cid, 0, 0)
      } else {
        insert.run(r.rkey, did, roleFromNote(r.note), validFrom, now, createdAt, r.cid, 0, 0)
      }
    }
    raw
      .prepare(
        `INSERT INTO group_settings (id, membership_awards_adopted) VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET membership_awards_adopted = 1`,
      )
      .run()
  })()
  if (removedForgeries > 0) {
    ctx.logger.warn(
      { groupDid, count: removedForgeries },
      'membership badge: deleting membership awards that members wrote through the repo endpoints',
    )
  }
  return true
}

// --- background work ----------------------------------------------------------

const queue = new PerGroupQueue()
const inflight = new Set<Promise<void>>()
const flushScheduled = new Set<string>()
const syncScheduled = new Set<string>()
/** When each group's definition was last re-read by a sync. */
const definitionVerifiedAt = new Map<string, number>()
/**
 * Groups a group.destroy is tearing down: no new flush is scheduled, and a flush
 * already queued publishes nothing new. Cleared when the destroy fails.
 */
const retiringGroups = new Set<string>()
/** Destroyed groups: queued work for them is dropped. */
const retiredGroups = new Set<string>()

/**
 * Run `fn` on the group's queue, tracked for {@link membershipBadgeWorkIdle}.
 * The returned promise settles with `fn`.
 */
function runOnQueue<T>(groupDid: string, fn: () => Promise<T>): Promise<T> {
  const result = queue.run(groupDid, fn)
  const settled = result.then(
    () => {},
    () => {},
  )
  inflight.add(settled)
  void settled.then(() => inflight.delete(settled))
  return result
}

/** Run `fn` on the group's queue without waiting for it. Never throws. */
function inBackground(
  ctx: AppContext,
  groupDid: string,
  what: string,
  fn: () => Promise<unknown>,
): void {
  runOnQueue(groupDid, fn).catch((err: unknown) => {
    ctx.logger.error({ err, groupDid }, `membership badge: ${what} failed`)
  })
}

/**
 * Resolves once no membership badge work is queued or running, in any group.
 * For tests, and for anything that must observe the repo after a request.
 */
export async function membershipBadgeWorkIdle(): Promise<void> {
  while (inflight.size > 0) await Promise.all([...inflight])
}

/**
 * Schedule a background flush of the group's pending awards. At most one flush
 * per group waits in the queue: a change made while a flush is running
 * schedules exactly one more.
 */
export function scheduleMembershipFlush(ctx: AppContext, groupDid: string): void {
  if (flushScheduled.has(groupDid) || retiringGroups.has(groupDid)) return
  flushScheduled.add(groupDid)
  inBackground(ctx, groupDid, 'flush', async () => {
    flushScheduled.delete(groupDid)
    await flushLocked(ctx, groupDid)
  })
}

/**
 * Push the group's pending award rows to its PDS. Must run inside the group's
 * queue.
 *
 * Each row is re-read immediately before its write, so a row changed or erased
 * since the flush started is written as it is now. The flush stops at the
 * first error that says the PDS is unavailable ({@link stopsFlush}), leaving the
 * rest pending; any other failed write is logged and the flush moves on.
 *
 * Under visibility `none` an award that was never published stays unpublished;
 * already-published awards keep being updated, ended and erased. With
 * `publishedOnly` — and for a group being destroyed — never-published awards
 * are skipped whatever the visibility.
 *
 * Every write swaps on the CID the service last wrote (none, for an award never
 * published), so a write the service gave up on cannot land later over a newer
 * one. On a swap mismatch the record is re-read and written once more over
 * whatever is there.
 */
async function flushLocked(
  ctx: AppContext,
  groupDid: string,
  opts: { publishedOnly?: boolean; deadline?: number } = {},
): Promise<FlushResult> {
  if (retiredGroups.has(groupDid)) return { written: 0, pending: 0 }
  const groupDb = ctx.groupDbs.get(groupDid)
  if ((await countPending(groupDb)) === 0) return { written: 0, pending: 0 }
  const publishedOnly = opts.publishedOnly === true || retiringGroups.has(groupDid)
  const { deadline } = opts

  let written = 0
  if (!(await adoptExistingAwardsLocked(ctx, groupDid, groupDb, deadline))) {
    return { written, pending: await countPending(groupDb) }
  }

  const visibility = await getMembershipVisibility(groupDb)
  const rkeys = await groupDb
    .selectFrom('membership_awards')
    .select('rkey')
    .where(PENDING_ROW)
    .orderBy('created_at')
    .orderBy('rkey')
    .execute()

  let definition: StrongRef | undefined
  for (const { rkey } of rkeys) {
    if (deadline !== undefined && Date.now() >= deadline) break

    const row: AwardRow | undefined = await groupDb
      .selectFrom('membership_awards')
      .select([
        'rkey',
        'member_did',
        'role',
        'valid_from',
        'valid_until',
        'created_at',
        'cid',
        'revision',
        'synced_revision',
        'erased',
      ])
      .where('rkey', '=', rkey)
      .executeTakeFirst()
    if (!row || !isPending(row)) continue
    const unpublished = row.synced_revision === null
    if (!row.erased && unpublished && (visibility === 'none' || publishedOnly)) continue

    if (!row.erased && !definition) {
      try {
        definition = await ensureDefinitionLocked(ctx, groupDid, groupDb, { deadline })
      } catch (err) {
        ctx.logger.warn(
          { err, groupDid },
          'membership badge: could not write the badge definition; awards left pending',
        )
        break
      }
    }

    try {
      if (row.erased) {
        await pdsCall(
          ctx,
          groupDid,
          (agent, callOpts) =>
            agent.com.atproto.repo.deleteRecord(
              { repo: groupDid, collection: BADGE_AWARD_COLLECTION, rkey },
              callOpts,
            ),
          deadline,
        )
        // Erased rows are terminal — nothing changes them again — so the row
        // can go as soon as the record has, and with it any authorship row a
        // member's forged record had.
        await groupDb.deleteFrom('membership_awards').where('rkey', '=', rkey).execute()
        await groupDb
          .deleteFrom('group_record_authors')
          .where('record_uri', '=', membershipAwardUri(groupDid, rkey))
          .execute()
      } else {
        const record = buildAwardRecord(definition!, row)
        const put = (swapRecord: string | null) =>
          pdsCall(
            ctx,
            groupDid,
            (agent, callOpts) =>
              agent.com.atproto.repo.putRecord(
                { repo: groupDid, collection: BADGE_AWARD_COLLECTION, rkey, record, swapRecord },
                callOpts,
              ),
            deadline,
          )
        let res: Awaited<ReturnType<typeof put>>
        try {
          res = await put(row.cid)
        } catch (err) {
          if (!isInvalidSwap(err)) throw err
          // The record is not what the service last wrote: a write it gave up
          // on landed after all. Write over what is there now.
          const current = await getRecordOrNull(
            ctx,
            groupDid,
            BADGE_AWARD_COLLECTION,
            rkey,
            deadline,
          )
          res = await put(current?.cid ?? null)
        }
        // Record the revision we wrote, not "in sync": if the row changed while
        // the write was in flight it stays pending and the next flush rewrites it.
        await groupDb
          .updateTable('membership_awards')
          .set({ cid: res.data.cid, synced_revision: row.revision })
          .where('rkey', '=', rkey)
          .execute()
      }
      written++
    } catch (err) {
      ctx.logger.warn(
        { err, groupDid, rkey, memberDid: row.member_did },
        'membership badge: award write failed; left pending for retry',
      )
      if (stopsFlush(err)) break
    }
  }

  return { written, pending: await countPending(groupDb) }
}

// --- entry points -------------------------------------------------------------

/**
 * Write (or adopt) the group's membership badge definition and cache its CID.
 * Waits for the group's queue. Throws if the PDS cannot be reached.
 */
export async function ensureMembershipBadgeDefinition(
  ctx: AppContext,
  groupDid: string,
  opts: { handle?: string; verify?: boolean } = {},
): Promise<StrongRef> {
  return runOnQueue(groupDid, () =>
    ensureDefinitionLocked(ctx, groupDid, ctx.groupDbs.get(groupDid), opts),
  )
}

/**
 * Flush the group's pending awards now and wait for it (after any queued work).
 * Request handlers use {@link scheduleMembershipFlush} instead.
 */
export async function flushMembershipAwards(
  ctx: AppContext,
  groupDid: string,
): Promise<FlushResult> {
  return runOnQueue(groupDid, () => flushLocked(ctx, groupDid))
}

/**
 * Bring the group's award rows in line with membership after a change to the
 * given DIDs, and schedule the PDS writes. `reconcile` opens, refreshes or ends
 * each DID's award to match its current membership; `erase` marks every award
 * of a DID for deletion.
 *
 * Only local SQLite work is awaited; the PDS writes run in the background.
 * Never throws: a membership operation must not fail because of its badge.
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
    scheduleMembershipFlush(ctx, groupDid)
  } catch (err) {
    ctx.logger.error({ err, groupDid }, 'membership badge: failed to update award state')
  }
}

/**
 * Erase every award of a DID that is no longer a member (`member.remove` with
 * `eraseHistory` on a former member). Returns false when the DID has no awards
 * left to erase.
 */
export async function eraseFormerMemberAwards(
  ctx: AppContext,
  groupDid: string,
  did: string,
): Promise<boolean> {
  const erased = await eraseMember(ctx.groupDbs.get(groupDid), did, new Date().toISOString())
  if (erased === 0) return false
  scheduleMembershipFlush(ctx, groupDid)
  return true
}

/**
 * Idempotent backfill and reconciliation for one group: open an award for every
 * current member who lacks one (unless visibility is `none`), refresh roles that
 * drifted, end awards of DIDs that are no longer members. Local work only; the
 * PDS side — re-verifying the definition, then writing everything pending —
 * runs in the background. Safe to run any number of times.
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
  const queued = await countPending(groupDb)

  // At most one sync job waits per group: repeated calls merge into it.
  if (!syncScheduled.has(groupDid) && !retiringGroups.has(groupDid)) {
    syncScheduled.add(groupDid)
    inBackground(ctx, groupDid, 'sync', async () => {
      syncScheduled.delete(groupDid)
      if (retiredGroups.has(groupDid)) return
      const verifiedAt = definitionVerifiedAt.get(groupDid) ?? -Infinity
      const due = Date.now() - verifiedAt >= membershipBadgeLimits.definitionVerifyIntervalMs
      if (due && (await readSettings(groupDb))?.membership_badge_definition_cid) {
        try {
          await ensureDefinitionLocked(ctx, groupDid, groupDb, { verify: true })
          definitionVerifiedAt.set(groupDid, Date.now())
        } catch (err) {
          ctx.logger.warn(
            { err, groupDid },
            'membership badge: could not verify the badge definition; awards left pending',
          )
          return
        }
      }
      await flushLocked(ctx, groupDid)
    })
  }
  return { backfilled, queued }
}

/**
 * Seed a newly registered or imported group: open the owner's award locally,
 * then in the background write (or adopt) the definition and flush — which
 * first takes over any award records an earlier registration of the account
 * left in its repo. Never throws.
 */
export async function initMembershipBadges(
  ctx: AppContext,
  groupDid: string,
  ownerDid: string,
  handle: string,
): Promise<void> {
  retiredGroups.delete(groupDid)
  try {
    const groupDb = ctx.groupDbs.get(groupDid)
    await reconcileMember(
      groupDb,
      ownerDid,
      await getMembershipVisibility(groupDb),
      new Date().toISOString(),
    )
  } catch (err) {
    ctx.logger.error({ err, groupDid }, 'membership badge: failed to open the owner award')
  }
  inBackground(ctx, groupDid, 'registration', async () => {
    const groupDb = ctx.groupDbs.get(groupDid)
    try {
      await ensureDefinitionLocked(ctx, groupDid, groupDb, { handle })
    } catch (err) {
      ctx.logger.warn(
        { err, groupDid },
        'membership badge: could not write the badge definition at registration; will retry',
      )
      return
    }
    await flushLocked(ctx, groupDid)
  })
}

/** What `group.destroy` does with the badges once its own outcome is known. */
export interface MembershipBadgeTeardown {
  /** The destroy committed: drop any badge work for the group from now on. */
  commit(): void
  /** The destroy failed: reopen the awards it ended and resume normal work. */
  abort(): Promise<void>
}

/**
 * For `group.destroy`, before it drops the group: end every published open
 * award and write the ends, so no award keeps claiming a membership the service
 * no longer governs. Best-effort and bounded by `destroyBudgetMs`, counted from
 * this call: the time spent waiting for the group's queue counts, and if the
 * queue has not reached the job by then, nothing is ended (logged).
 *
 * The group is marked as being torn down first, so a membership change made
 * meanwhile publishes nothing new. The job runs on the group's queue, so it
 * sees — and ends — anything a flush queued before it published.
 *
 * The caller must settle the returned teardown: `commit` once the destroy has
 * committed, `abort` if it failed, which reopens the awards this ended.
 * Never throws.
 */
export async function endMembershipAwardsForDestroy(
  ctx: AppContext,
  groupDid: string,
): Promise<MembershipBadgeTeardown> {
  const deadline = Date.now() + membershipBadgeLimits.destroyBudgetMs
  retiringGroups.add(groupDid)
  const ended: { rkeys: string[]; at: string } = { rkeys: [], at: '' }
  let started = false
  let cancelled = false

  const job = runOnQueue(groupDid, async () => {
    if (cancelled) return
    started = true
    const groupDb = ctx.groupDbs.get(groupDid)
    const at = new Date().toISOString()
    const rows = await groupDb
      .updateTable('membership_awards')
      .set({ valid_until: at, revision: sql`revision + 1` })
      .where('valid_until', 'is', null)
      .where('erased', '=', 0)
      .where('synced_revision', 'is not', null)
      .returning('rkey')
      .execute()
    ended.at = at
    ended.rkeys = rows.map((r) => r.rkey)
    const { pending } = await flushLocked(ctx, groupDid, { publishedOnly: true, deadline })
    if (pending > 0) {
      ctx.logger.warn(
        { groupDid, pending },
        'membership badge: group destroyed with award writes still pending',
      )
    }
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()))
  })
  const outcome = await Promise.race([
    job.then(
      () => 'done' as const,
      (err: unknown) => {
        ctx.logger.warn({ err, groupDid }, 'membership badge: could not end awards before destroy')
        return 'failed' as const
      },
    ),
    timedOut,
  ])
  clearTimeout(timer)
  if (outcome === 'timeout') {
    if (started) {
      // Already writing: the flush stops at the deadline, and every call is cut
      // to the time left, so this returns promptly.
      await job.catch(() => {})
    } else {
      cancelled = true
      ctx.logger.warn(
        { groupDid },
        'membership badge: group destroyed before its badge queue was free; awards not ended',
      )
    }
  }

  return {
    commit() {
      retiringGroups.delete(groupDid)
      retiredGroups.add(groupDid)
      adoptionBackoff.delete(groupDid)
      definitionVerifiedAt.delete(groupDid)
    },
    async abort() {
      cancelled = true
      retiringGroups.delete(groupDid)
      try {
        if (ended.rkeys.length > 0) {
          // Reopen what the destroy ended — unless the member has left since, or
          // has another open award by now.
          await ctx.groupDbs
            .get(groupDid)
            .updateTable('membership_awards')
            .set({ valid_until: null, revision: sql`revision + 1` })
            .where('rkey', 'in', ended.rkeys)
            .where('valid_until', '=', ended.at)
            .where('erased', '=', 0)
            .where(
              sql<boolean>`EXISTS (SELECT 1 FROM group_members m
                 WHERE m.member_did = membership_awards.member_did)`,
            )
            .where(
              sql<boolean>`NOT EXISTS (SELECT 1 FROM membership_awards o
                 WHERE o.member_did = membership_awards.member_did AND o.valid_until IS NULL)`,
            )
            .execute()
        }
      } catch (err) {
        ctx.logger.error(
          { err, groupDid },
          'membership badge: could not reopen awards after a failed destroy',
        )
      }
      scheduleMembershipFlush(ctx, groupDid)
    },
  }
}

/**
 * Boot-time retry: flush every group that has pending award rows, one group at
 * a time with a pause between them, each bounded by `bootRetryGroupBudgetMs`.
 * Retries writes that failed before the restart; it opens no new awards (that
 * is `settings.set`). Never throws.
 */
export async function retryPendingMembershipAwards(
  ctx: AppContext,
  groupDids: readonly string[],
): Promise<void> {
  for (const groupDid of groupDids) {
    try {
      if ((await countPending(ctx.groupDbs.get(groupDid))) === 0) continue
      // Bounded per group, so one slow or hostile PDS cannot hold up the rest.
      const deadline = Date.now() + membershipBadgeLimits.bootRetryGroupBudgetMs
      const { written, pending } = await runOnQueue(groupDid, () =>
        flushLocked(ctx, groupDid, { deadline }),
      )
      ctx.logger.info({ groupDid, written, pending }, 'membership badge: retried pending awards')
    } catch (err) {
      ctx.logger.error({ err, groupDid }, 'membership badge: boot retry failed')
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, membershipBadgeLimits.bootRetryPauseMs).unref()
    })
  }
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

// --- reserved records ----------------------------------------------------------

/** What a generic repo write targets, as far as the reserved-record check needs. */
export interface RepoWriteTarget {
  collection: string
  rkey?: string
  /** The record being written; absent for a delete. */
  record?: Record<string, unknown>
}

/**
 * How an award's `badge.uri` relates to the group's membership definition.
 * Parsed with AtUri — never pattern-matched — so no spelling that a consumer's
 * parser would resolve to the definition slips through: a URI that is not a
 * valid at-uri is `invalid` (refused outright); a valid one `cites` the
 * definition when its collection and rkey are the definition's and its
 * authority is the group's DID or any handle. Handles are not resolved: one
 * naming another group's definition is refused too, which costs nothing.
 */
function membershipDefinitionCitation(
  badge: unknown,
  groupDid: string,
): 'cites' | 'invalid' | 'other' {
  const uri = (badge as { uri?: unknown } | null | undefined)?.uri
  if (typeof uri !== 'string') return 'other'
  if (!isValidAtUri(uri)) return 'invalid'
  const at = new AtUri(uri)
  if (
    at.collection !== BADGE_DEFINITION_COLLECTION ||
    at.rkey !== MEMBERSHIP_BADGE_DEFINITION_RKEY
  ) {
    return 'other'
  }
  return at.host === groupDid || !at.host.startsWith('did:') ? 'cites' : 'other'
}

interface Refusal {
  status: 400 | 403
  error: 'InvalidRequest' | 'ReservedRecord'
  reason: string
}

async function reservedRecordRefusal(
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  target: RepoWriteTarget,
): Promise<Refusal | null> {
  const reserved = (reason: string): Refusal => ({ status: 403, error: 'ReservedRecord', reason })
  const recordType = target.record?.$type
  const isDefinition =
    target.collection === BADGE_DEFINITION_COLLECTION || recordType === BADGE_DEFINITION_COLLECTION
  const isAward =
    target.collection === BADGE_AWARD_COLLECTION || recordType === BADGE_AWARD_COLLECTION

  if (isDefinition) {
    if (target.rkey === MEMBERSHIP_BADGE_DEFINITION_RKEY) {
      return reserved(
        "This key holds the group's membership badge definition, which only the group service writes",
      )
    }
    if (target.record?.badgeType === MEMBERSHIP_BADGE_TYPE) {
      return reserved('Membership badge definitions are written only by the group service')
    }
  }
  if (isAward) {
    const citation = target.record
      ? membershipDefinitionCitation(target.record.badge, groupDid)
      : 'other'
    if (citation === 'invalid') {
      return { status: 400, error: 'InvalidRequest', reason: 'badge.uri is not a valid at-uri' }
    }
    if (citation === 'cites') {
      return reserved('Membership badge awards are issued only by the group service')
    }
    if (target.rkey) {
      const tracked = await groupDb
        .selectFrom('membership_awards')
        .select('rkey')
        .where('rkey', '=', target.rkey)
        .executeTakeFirst()
      if (tracked) {
        return reserved(
          'This record is a membership badge award, which only the group service writes',
        )
      }
    }
  }
  return null
}

/**
 * Refuse a write through the generic repo endpoints (create/put/delete) that
 * would forge, overwrite or delete a membership badge record: anything at the
 * definition's fixed key, any definition with badgeType `membership`, any award
 * citing the group's membership definition, or any award key the service
 * tracks — `403 ReservedRecord`. An award whose `badge.uri` is not a valid
 * at-uri is refused as `400 InvalidRequest`. Other badge records (endorsement
 * awards and the like) pass. Applies to every caller, admins and API keys
 * included; every refusal is audited.
 */
export async function assertNotReservedBadgeRecord(
  ctx: AppContext,
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  callerDid: string,
  operation: Operation,
  target: RepoWriteTarget,
  principal: { authKind: 'jwt' | 'apiKey'; apiKeyRef?: string },
): Promise<void> {
  const refusal = await reservedRecordRefusal(groupDb, groupDid, target)
  if (!refusal) return
  await ctx.audit.log(groupDb, callerDid, operation, 'denied', {
    collection: target.collection,
    ...(target.rkey ? { rkey: target.rkey } : {}),
    ...(principal.authKind === 'apiKey' ? { apiKeyRef: principal.apiKeyRef } : {}),
    reason: refusal.reason,
  })
  throw new XRPCError(refusal.status, refusal.reason, refusal.error)
}
