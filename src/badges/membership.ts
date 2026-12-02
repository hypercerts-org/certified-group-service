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
import { XRPCError } from '@atproto/xrpc-server'
import type Database from 'better-sqlite3'
import { sql, type Kysely } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import type { Operation } from '../rbac/permissions.js'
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

/** Profile records consulted (in order) for the group's display name. */
const PROFILE_COLLECTIONS = ['app.certified.actor.profile', 'app.bsky.actor.profile']

/** Longest group name put into the definition's description, in code points. */
const MAX_GROUP_NAME_LENGTH = 100

/**
 * Time bounds for talking to the group's PDS. Not configuration: exported so
 * tests can shorten them.
 */
export const membershipBadgeLimits = {
  /** Upper bound on any single call to the group's PDS (login included). */
  callTimeoutMs: 10_000,
  /** How long group.destroy waits for its final award writes. */
  destroyBudgetMs: 30_000,
  /** Pause between groups in the boot-time retry pass. */
  bootRetryPauseMs: 250,
}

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
 * A profile display name or handle as plain, single-line, bounded text: control
 * and bidirectional-override characters become spaces, whitespace collapses,
 * and anything past {@link MAX_GROUP_NAME_LENGTH} is cut with an ellipsis. The
 * certified profile can be written by any member, so its display name is
 * untrusted input to the definition's description.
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
 * definition's key is replaced, never adopted.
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
 * One call to the group's PDS, bounded by {@link membershipBadgeLimits}: the
 * request is aborted and the promise rejected when the time is up, whether the
 * agent is still logging in or waiting for the response.
 */
async function pdsCall<T>(
  ctx: AppContext,
  groupDid: string,
  fn: (agent: Agent, opts: { signal: AbortSignal }) => Promise<T>,
): Promise<T> {
  const ms = membershipBadgeLimits.callTimeoutMs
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

async function getRecordOrNull(
  ctx: AppContext,
  groupDid: string,
  collection: string,
  rkey: string,
): Promise<{ cid?: string; value: Record<string, unknown> } | null> {
  try {
    const res = await pdsCall(ctx, groupDid, (agent, opts) =>
      agent.com.atproto.repo.getRecord({ repo: groupDid, collection, rkey }, opts),
    )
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
  groupDid: string,
  handle: string | undefined,
): Promise<string> {
  for (const collection of PROFILE_COLLECTIONS) {
    try {
      const profile = await getRecordOrNull(ctx, groupDid, collection, 'self')
      const displayName = profile?.value.displayName
      if (typeof displayName === 'string' && plainTextName(displayName).length > 0) {
        return displayName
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
  opts: { handle?: string; verify?: boolean } = {},
): Promise<StrongRef> {
  const uri = membershipBadgeDefinitionUri(groupDid)
  const cached = (await readSettings(groupDb))?.membership_badge_definition_cid ?? null
  if (cached && !opts.verify) return { uri, cid: cached }

  const existing = await getRecordOrNull(
    ctx,
    groupDid,
    BADGE_DEFINITION_COLLECTION,
    MEMBERSHIP_BADGE_DEFINITION_RKEY,
  )
  let cid: string
  if (existing?.cid && isCanonicalDefinition(existing.value, groupDid)) {
    cid = existing.cid
  } else {
    const name = await resolveGroupName(ctx, groupDid, opts.handle)
    const res = await pdsCall(ctx, groupDid, (agent, callOpts) =>
      agent.com.atproto.repo.putRecord(
        {
          repo: groupDid,
          collection: BADGE_DEFINITION_COLLECTION,
          rkey: MEMBERSHIP_BADGE_DEFINITION_RKEY,
          record: buildDefinitionRecord(groupDid, name, new Date().toISOString()),
        },
        callOpts,
      ),
    )
    cid = res.data.cid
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

/** Every award record in the group's repo, read with listRecords. */
async function listAwardRecords(ctx: AppContext, groupDid: string) {
  const records: Array<{ uri: string; cid: string; value: Record<string, unknown> }> = []
  let cursor: string | undefined
  do {
    const res = await pdsCall(ctx, groupDid, (agent, opts) =>
      agent.com.atproto.repo.listRecords(
        { repo: groupDid, collection: BADGE_AWARD_COLLECTION, limit: 100, cursor },
        opts,
      ),
    )
    records.push(...res.data.records)
    cursor = res.data.records.length > 0 ? res.data.cursor : undefined
  } while (cursor)
  return records
}

function roleFromNote(note: unknown): string {
  return note === 'admin' || note === 'owner' ? note : 'member'
}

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
 */
async function adoptExistingAwardsLocked(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
): Promise<void> {
  if ((await readSettings(groupDb))?.membership_awards_adopted === 1) return

  const definitionUri = membershipBadgeDefinitionUri(groupDid)
  const records = (await listAwardRecords(ctx, groupDid))
    .map((r) => ({
      rkey: r.uri.split('/').pop()!,
      cid: r.cid,
      value: r.value,
      subject: (r.value.subject as { did?: unknown } | undefined)?.did,
      createdAt: typeof r.value.createdAt === 'string' ? r.value.createdAt : '',
    }))
    .filter(
      (r) =>
        (r.value.badge as { uri?: unknown } | undefined)?.uri === definitionUri &&
        typeof r.subject === 'string',
    )
    // Newest first: of several open records for one member, the newest is kept.
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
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
       (rkey, member_did, role, valid_from, valid_until, created_at, cid, revision, synced_revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  )
  raw.transaction(() => {
    for (const r of records) {
      if (tracked.get(r.rkey)) continue
      const did = r.subject as string
      const validFrom = typeof r.value.validFrom === 'string' ? r.value.validFrom : now
      const createdAt = r.createdAt || now
      if (typeof r.value.validUntil === 'string') {
        // Ended: history, already in its final form, so tracked as in sync.
        const role = roleFromNote(r.value.note)
        insert.run(r.rkey, did, role, validFrom, r.value.validUntil, createdAt, r.cid, 1)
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
        insert.run(r.rkey, did, member.role, validFrom, null, createdAt, r.cid, 0)
      } else {
        insert.run(r.rkey, did, roleFromNote(r.value.note), validFrom, now, createdAt, r.cid, 0)
      }
    }
    raw
      .prepare(
        `INSERT INTO group_settings (id, membership_awards_adopted) VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET membership_awards_adopted = 1`,
      )
      .run()
  })()
}

// --- background work ----------------------------------------------------------

const queue = new PerGroupQueue()
const inflight = new Set<Promise<void>>()
const flushScheduled = new Set<string>()
/** Groups being destroyed: queued work for them is dropped. */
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
  if (flushScheduled.has(groupDid)) return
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
 * `publishedOnly`, never-published awards are skipped whatever the visibility.
 */
async function flushLocked(
  ctx: AppContext,
  groupDid: string,
  opts: { publishedOnly?: boolean; deadline?: number } = {},
): Promise<FlushResult> {
  if (retiredGroups.has(groupDid)) return { written: 0, pending: 0 }
  const groupDb = ctx.groupDbs.get(groupDid)
  if ((await countPending(groupDb)) === 0) return { written: 0, pending: 0 }

  let written = 0
  try {
    await adoptExistingAwardsLocked(ctx, groupDid, groupDb)
  } catch (err) {
    ctx.logger.warn(
      { err, groupDid },
      'membership badge: could not read existing award records; awards left pending',
    )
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
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) break

    const row: AwardRow | undefined = await groupDb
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
      .where('rkey', '=', rkey)
      .executeTakeFirst()
    if (!row || !isPending(row)) continue
    const unpublished = row.synced_revision === null
    if (!row.erased && unpublished && (visibility === 'none' || opts.publishedOnly)) continue

    if (!row.erased && !definition) {
      try {
        definition = await ensureDefinitionLocked(ctx, groupDid, groupDb)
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
        await pdsCall(ctx, groupDid, (agent, callOpts) =>
          agent.com.atproto.repo.deleteRecord(
            { repo: groupDid, collection: BADGE_AWARD_COLLECTION, rkey },
            callOpts,
          ),
        )
        // Erased rows are terminal — nothing changes them again — so the row
        // can go as soon as the record has.
        await groupDb.deleteFrom('membership_awards').where('rkey', '=', rkey).execute()
      } else {
        const record = buildAwardRecord(definition!, row)
        const res = await pdsCall(ctx, groupDid, (agent, callOpts) =>
          agent.com.atproto.repo.putRecord(
            { repo: groupDid, collection: BADGE_AWARD_COLLECTION, rkey, record },
            callOpts,
          ),
        )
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

  inBackground(ctx, groupDid, 'sync', async () => {
    if ((await readSettings(groupDb))?.membership_badge_definition_cid) {
      try {
        await ensureDefinitionLocked(ctx, groupDid, groupDb, { verify: true })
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

/**
 * For `group.destroy`: end every published open award and wait (bounded by
 * {@link membershipBadgeLimits}) for the writes, so no award keeps claiming a
 * membership the service no longer governs. Pending erasures are flushed too.
 * Best-effort; never throws.
 */
export async function endMembershipAwardsForDestroy(
  ctx: AppContext,
  groupDid: string,
): Promise<void> {
  try {
    const groupDb = ctx.groupDbs.get(groupDid)
    await groupDb
      .updateTable('membership_awards')
      .set({ valid_until: new Date().toISOString(), revision: sql`revision + 1` })
      .where('valid_until', 'is', null)
      .where('erased', '=', 0)
      .where('synced_revision', 'is not', null)
      .execute()
    const { pending } = await runOnQueue(groupDid, () =>
      flushLocked(ctx, groupDid, {
        publishedOnly: true,
        deadline: Date.now() + membershipBadgeLimits.destroyBudgetMs,
      }),
    )
    if (pending > 0) {
      ctx.logger.warn(
        { groupDid, pending },
        'membership badge: group destroyed with award writes still pending',
      )
    }
  } catch (err) {
    ctx.logger.warn({ err, groupDid }, 'membership badge: could not end awards before destroy')
  }
}

/** For `group.destroy`, once the group is gone: drop any badge work still queued for it. */
export function retireMembershipBadges(groupDid: string): void {
  retiredGroups.add(groupDid)
}

/**
 * Boot-time retry: flush every group that has pending award rows, one group at
 * a time with a pause between them. Retries writes that failed before the
 * restart; it opens no new awards (that is `settings.set`). Never throws.
 */
export async function retryPendingMembershipAwards(
  ctx: AppContext,
  groupDids: readonly string[],
): Promise<void> {
  for (const groupDid of groupDids) {
    try {
      if ((await countPending(ctx.groupDbs.get(groupDid))) === 0) continue
      const { written, pending } = await flushMembershipAwards(ctx, groupDid)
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
 * Whether a strong ref's URI names the group's membership definition. A handle
 * may name the group as well as its DID, so any non-DID authority is treated as
 * the group rather than resolved.
 */
function citesMembershipDefinition(badge: unknown, groupDid: string): boolean {
  const uri = (badge as { uri?: unknown } | null | undefined)?.uri
  if (typeof uri !== 'string') return false
  const match = /^at:\/\/([^/]+)\/([^/]+)\/([^/?#]+)/.exec(uri)
  if (!match) return false
  const [, authority, collection, rkey] = match
  if (collection !== BADGE_DEFINITION_COLLECTION || rkey !== MEMBERSHIP_BADGE_DEFINITION_RKEY) {
    return false
  }
  return authority === groupDid || !authority.startsWith('did:')
}

async function reservedRecordReason(
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  target: RepoWriteTarget,
): Promise<string | null> {
  const recordType = target.record?.$type
  const isDefinition =
    target.collection === BADGE_DEFINITION_COLLECTION || recordType === BADGE_DEFINITION_COLLECTION
  const isAward =
    target.collection === BADGE_AWARD_COLLECTION || recordType === BADGE_AWARD_COLLECTION

  if (isDefinition) {
    if (target.rkey === MEMBERSHIP_BADGE_DEFINITION_RKEY) {
      return "This key holds the group's membership badge definition, which only the group service writes"
    }
    if (target.record?.badgeType === MEMBERSHIP_BADGE_TYPE) {
      return 'Membership badge definitions are written only by the group service'
    }
  }
  if (isAward) {
    if (target.record && citesMembershipDefinition(target.record.badge, groupDid)) {
      return 'Membership badge awards are issued only by the group service'
    }
    if (target.rkey) {
      const tracked = await groupDb
        .selectFrom('membership_awards')
        .select('rkey')
        .where('rkey', '=', target.rkey)
        .executeTakeFirst()
      if (tracked) {
        return 'This record is a membership badge award, which only the group service writes'
      }
    }
  }
  return null
}

/**
 * Refuse a write through the generic repo endpoints (create/put/delete) that
 * would forge, overwrite or delete a membership badge record: the definition at
 * its fixed key, any definition with badgeType `membership`, any award citing
 * the group's membership definition, or any award the service tracks. Other
 * badge records (endorsement awards and the like) pass. Applies to every
 * caller, admins and API keys included. The refusal is audited and thrown as
 * `403 ReservedRecord`.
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
  const reason = await reservedRecordReason(groupDb, groupDid, target)
  if (!reason) return
  await ctx.audit.log(groupDb, callerDid, operation, 'denied', {
    collection: target.collection,
    ...(target.rkey ? { rkey: target.rkey } : {}),
    ...(principal.authKind === 'apiKey' ? { apiKeyRef: principal.apiKeyRef } : {}),
    reason,
  })
  throw new XRPCError(403, reason, 'ReservedRecord')
}
