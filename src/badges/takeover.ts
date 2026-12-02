/** Taking over award records an earlier registration of the account left in its repo. See membership.ts. */
import { isValidDatetime, isValidDid, isValidRecordKey } from '@atproto/syntax'
import type { Kysely } from 'kysely'
import { CID } from 'multiformats/cid'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import {
  BADGE_AWARD_COLLECTION,
  membershipBadgeDefinitionUri,
  membershipAwardUri,
} from './records.js'
import { readSettings, awardsAdopted } from './settings.js'
import { membershipBadgeLimits, pdsCall } from './pds.js'
import { ResponseTooLargeError } from '../pds/limited-fetch.js'

/** Records per listRecords page requested during a takeover, at most. */
const LIST_PAGE_SIZE = 100

/** A takeover stopped at one of its bounds: the PDS is misbehaving, or hostile. */
class AdoptionLimitError extends Error {}

/** An award record in the repo that cites the group's membership definition. */
interface ExistingAward {
  rkey: string
  cid: string
  subject: string
  /** The role its note names: `admin`, `owner` or `member`. */
  role: string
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
 * The role a note names, as one of three string literals: never the note's own
 * string from the response, so every kept role is a shared constant and costs
 * nothing of its own.
 */
function roleFromNote(note: unknown): 'admin' | 'owner' | 'member' {
  if (note === 'admin') return 'admin'
  if (note === 'owner') return 'owner'
  return 'member'
}

/**
 * A copy of `s` that shares no memory with the response it was read from. A
 * substring (or a string from a parsed response) can keep its whole parent
 * alive; only the copy is kept.
 */
function own(s: string): string {
  return Buffer.from(s, 'utf8').toString('utf8')
}

function ownOrUndefined(s: string | undefined): string | undefined {
  return s === undefined ? undefined : own(s)
}

/**
 * The fields a takeover needs from one listed record, or null when the record is
 * not a membership award of this group: its URI must be exactly
 * `at://<group DID>/app.certified.badge.award/<valid key>`, it must cite exactly
 * the group's definition URI, and name a valid DID as subject. Only short,
 * validated strings are kept, each copied out of the response — the note is
 * reduced to a role — so a kept record costs what {@link retainedBytes} says,
 * whatever the PDS sends.
 */
function existingAward(record: unknown, groupDid: string): ExistingAward | null {
  const r = record as { uri?: unknown; cid?: unknown; value?: unknown } | null
  if (!r || typeof r.uri !== 'string' || !isCid(r.cid)) return null
  const prefix = membershipAwardUri(groupDid, '')
  if (!r.uri.startsWith(prefix)) return null
  const rkey = r.uri.slice(prefix.length)
  if (!isValidRecordKey(rkey)) return null
  const value = r.value as Record<string, unknown> | null
  if (!value || typeof value !== 'object') return null
  if ((value.badge as { uri?: unknown } | null)?.uri !== membershipBadgeDefinitionUri(groupDid)) {
    return null
  }
  const subject = (value.subject as { did?: unknown } | null)?.did
  if (typeof subject !== 'string' || subject.length > 2048 || !isValidDid(subject)) return null
  const validUntil =
    value.validUntil === undefined ? undefined : (datetimeOrUndefined(value.validUntil) ?? null)
  return {
    rkey: own(rkey),
    cid: own(r.cid),
    subject: own(subject),
    role: roleFromNote(value.note),
    validFrom: ownOrUndefined(datetimeOrUndefined(value.validFrom)),
    validUntil: validUntil === null ? null : ownOrUndefined(validUntil),
    createdAt: ownOrUndefined(datetimeOrUndefined(value.createdAt)),
  }
}

/** Heap cost of one string a kept record holds: header plus one byte a character (all are ASCII). */
const stringBytes = (s: string | null | undefined) => (s ? 24 + s.length : 0)

/**
 * Heap cost of one kept record, an upper bound: the object and its slot in the
 * list, plus each string it holds. The role is a literal ({@link roleFromNote}),
 * not counted. (Measured on Node 22: about 400 bytes for a typical record,
 * against 448 here.)
 */
function retainedBytes(a: ExistingAward): number {
  return (
    128 +
    stringBytes(a.rkey) +
    stringBytes(a.cid) +
    stringBytes(a.subject) +
    stringBytes(a.validFrom) +
    stringBytes(a.validUntil) +
    stringBytes(a.createdAt)
  )
}

function isResponseTooLarge(err: unknown): boolean {
  return (
    err instanceof ResponseTooLargeError ||
    (err as { cause?: unknown } | null)?.cause instanceof ResponseTooLargeError
  )
}

/**
 * Every membership award in the group's repo, listed page by page and filtered
 * as it goes. Bounded: at most `adoptMaxPages` requests, `adoptMaxListed`
 * records listed, `adoptMaxRetainedBytes` of kept data (the records, and the
 * cursors kept to spot a repeat), a page no larger than requested, a cursor
 * that never repeats, and `deadline` overall — breaking any of them throws
 * {@link AdoptionLimitError}. A page refused as too large (the pool's response
 * cap) is asked for again with half the records, down to one.
 */
async function listExistingAwards(
  ctx: AppContext,
  groupDid: string,
  deadline: number,
): Promise<ExistingAward[]> {
  const found: ExistingAward[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  let limit = LIST_PAGE_SIZE
  let listed = 0
  let retained = 0
  const keep = (bytes: number) => {
    retained += bytes
    if (retained > membershipBadgeLimits.adoptMaxRetainedBytes) {
      throw new AdoptionLimitError(
        `membership award records exceed ${membershipBadgeLimits.adoptMaxRetainedBytes} bytes`,
      )
    }
  }
  for (let page = 0; ; page++) {
    if (page >= membershipBadgeLimits.adoptMaxPages) {
      throw new AdoptionLimitError(`more than ${page} listRecords requests`)
    }
    if (Date.now() >= deadline) throw new AdoptionLimitError('listing award records took too long')
    let res
    try {
      res = await pdsCall(
        ctx,
        groupDid,
        (agent, opts) =>
          agent.com.atproto.repo.listRecords(
            { repo: groupDid, collection: BADGE_AWARD_COLLECTION, limit, cursor },
            opts,
          ),
        deadline,
      )
    } catch (err) {
      if (!isResponseTooLarge(err)) throw err
      if (limit === 1)
        throw new AdoptionLimitError('a single award record exceeds the response cap')
      limit = Math.max(1, Math.floor(limit / 2))
      continue
    }
    const records: unknown = res.data.records
    if (!Array.isArray(records) || records.length > limit) {
      throw new AdoptionLimitError('a listRecords page was larger than requested')
    }
    listed += records.length
    if (listed > membershipBadgeLimits.adoptMaxListed) {
      throw new AdoptionLimitError(
        `more than ${membershipBadgeLimits.adoptMaxListed} award records in the repo`,
      )
    }
    for (const record of records) {
      const award = existingAward(record, groupDid)
      if (!award) continue
      keep(retainedBytes(award))
      found.push(award)
    }
    const next: unknown = res.data.cursor
    if (records.length === 0 || next === undefined || next === null || next === '') return found
    if (typeof next !== 'string' || next.length > 512 || seenCursors.has(next)) {
      throw new AdoptionLimitError('listRecords returned a repeated or invalid cursor')
    }
    // The string and its slot in the set.
    keep(32 + stringBytes(next))
    seenCursors.add(next)
    cursor = next
  }
}

/**
 * Groups whose takeover failed, and when it may be tried again. `failures`
 * counts failed requests in a row (retried soon, a few times); `longDelayMs` is
 * the last long back-off (doubled on the next one).
 */
export const adoptionBackoff = new Map<
  string,
  { until: number; failures: number; longDelayMs: number }
>()

/** The back-off after a failed takeover, recorded in {@link adoptionBackoff}. */
function backOff(groupDid: string, limitBroken: boolean): number {
  const now = Date.now()
  const last = adoptionBackoff.get(groupDid)
  // A long quiet spell since the last back-off ended starts afresh.
  const prev = last && now - last.until < membershipBadgeLimits.adoptBackoffMaxMs ? last : undefined
  const failures = limitBroken ? 0 : (prev?.failures ?? 0) + 1
  let delayMs: number
  let longDelayMs = prev?.longDelayMs ?? 0
  if (failures > 0 && failures <= membershipBadgeLimits.adoptRetryAttempts) {
    // A failed request: most likely a blip, so try again soon, with jitter.
    delayMs = Math.round(membershipBadgeLimits.adoptRetryMs * (0.5 + Math.random()))
  } else {
    longDelayMs = longDelayMs
      ? Math.min(longDelayMs * 2, membershipBadgeLimits.adoptBackoffMaxMs)
      : membershipBadgeLimits.adoptBackoffMs
    delayMs = longDelayMs
  }
  adoptionBackoff.set(groupDid, { until: now + delayMs, failures, longDelayMs })
  return delayMs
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
 * - A record a member wrote (it has an authorship row: written through the repo
 *   endpoints before they refused membership awards) is a forgery, not the
 *   service's: it is deleted, never taken over or rewritten.
 * - Every record of a DID whose history was erased before the takeover ran
 *   (it has erased rows) is deleted too: the erase covered it.
 *
 * Only a group that entered the service by `group.import` runs this: one
 * that existed before membership badges, or was created by `group.register`,
 * starts adopted (see migration 006 and `initMembershipBadges`).
 *
 * Returns false when the takeover could not run now, logged, with a back-off
 * in {@link adoptionBackoff} (the caller arranges the retry): after a failed
 * request `adoptRetryMs` (jittered) for up to `adoptRetryAttempts` failures in
 * a row; after a broken bound, or more failures, `adoptBackoffMs` doubling to
 * `adoptBackoffMaxMs`.
 *
 * Also false, with nothing written, logged or backed off, when `abandoned()`
 * holds once the listing returns: the group is being, or has been, destroyed
 * meanwhile. Everything after the listing is synchronous, so that check holds
 * until the takeover is written.
 */
export async function adoptExistingAwardsLocked(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
  deadline: number | undefined,
  abandoned: () => boolean,
): Promise<boolean> {
  if (awardsAdopted(await readSettings(groupDb))) return true
  const backoff = adoptionBackoff.get(groupDid)
  if (backoff && Date.now() < backoff.until) return false
  // Taken now, with the database still open: asked for after a destroy, the
  // pool would create a fresh, empty file at the deleted path.
  const raw = ctx.groupDbs.getRaw(groupDid)

  let listed: ExistingAward[]
  try {
    listed = await listExistingAwards(
      ctx,
      groupDid,
      Math.min(Date.now() + membershipBadgeLimits.adoptBudgetMs, deadline ?? Infinity),
    )
  } catch (err) {
    if (abandoned()) return false
    const delayMs = backOff(groupDid, err instanceof AdoptionLimitError)
    if (err instanceof AdoptionLimitError) {
      ctx.logger.warn(
        {
          groupDid,
          reason: err.message,
          retryInMs: delayMs,
          hint: 'if this group really has that many award records, mark its takeover done: see "Membership badge takeover" in docs/deployment.md',
        },
        "membership badge: gave up reading the group's existing award records; awards left pending",
      )
    } else {
      ctx.logger.warn(
        { err, groupDid, retryInMs: delayMs },
        'membership badge: could not read existing award records; awards left pending',
      )
    }
    return false
  }
  if (abandoned()) return false
  adoptionBackoff.delete(groupDid)

  // Newest first: of several open records for one member, the newest is kept.
  const records = listed.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  const inRepo = new Set(records.map((r) => r.rkey))
  const now = new Date().toISOString()

  const tracked = raw.prepare(`SELECT 1 FROM membership_awards WHERE rkey = ?`)
  // A member wrote it through the repo endpoints.
  const planted = raw.prepare(`SELECT 1 FROM group_record_authors WHERE record_uri = ?`)
  const memberRole = raw.prepare(`SELECT role FROM group_members WHERE member_did = ?`)
  const erasedDids = raw.prepare(
    `SELECT DISTINCT member_did FROM membership_awards WHERE erased = 1`,
  )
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
    const erased = new Set(
      (erasedDids.all() as Array<{ member_did: string }>).map((row) => row.member_did),
    )
    for (const r of records) {
      if (tracked.get(r.rkey)) continue
      const did = r.subject
      const validFrom = r.validFrom ?? now
      const createdAt = r.createdAt ?? now
      const forged = planted.get(membershipAwardUri(groupDid, r.rkey)) !== undefined
      if (forged || erased.has(did)) {
        // Tracked only so the flush deletes it: a forgery, or history an
        // eraseHistory asked for before the takeover could run.
        insert.run(r.rkey, did, r.role, validFrom, r.validUntil ?? now, createdAt, r.cid, 0, 1)
        if (forged) removedForgeries++
        continue
      }
      if (r.validUntil !== undefined) {
        // Ended: history, already in its final form, so tracked as in sync.
        // A record claiming an end it does not state validly is ended now.
        const validUntil = r.validUntil ?? now
        insert.run(
          r.rkey,
          did,
          r.role,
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
        insert.run(r.rkey, did, r.role, validFrom, now, createdAt, r.cid, 0, 0)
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
