/** Taking over award records an earlier registration of the account left in its repo. See membership.ts. */
import { AtUri, isValidAtUri, isValidDatetime, isValidDid, isValidRecordKey } from '@atproto/syntax'
import type { Kysely } from 'kysely'
import { CID } from 'multiformats/cid'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import {
  BADGE_AWARD_COLLECTION,
  membershipBadgeDefinitionUri,
  membershipAwardUri,
} from './records.js'
import { readSettings } from './settings.js'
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

function roleFromNote(note: unknown): string {
  return note === 'admin' || note === 'owner' ? note : 'member'
}

/**
 * The fields a takeover needs from one listed record, or null when the record is
 * not a membership award of this group: it must sit in this repo's award
 * collection under a valid key, cite exactly the group's definition URI, and
 * name a valid DID as subject. Only short, validated strings are kept — the
 * note is reduced to a role — so each kept record is a few hundred bytes at
 * most, whatever the PDS sends.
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
    role: roleFromNote(value.note),
    validFrom: datetimeOrUndefined(value.validFrom),
    validUntil:
      value.validUntil === undefined ? undefined : (datetimeOrUndefined(value.validUntil) ?? null),
    createdAt: datetimeOrUndefined(value.createdAt),
  }
}

/** Rough heap cost of one kept record: its strings plus object overhead. */
function retainedBytes(a: ExistingAward): number {
  return (
    128 +
    2 *
      (a.rkey.length +
        a.cid.length +
        a.subject.length +
        a.role.length +
        (a.validFrom?.length ?? 0) +
        (a.validUntil?.length ?? 0) +
        (a.createdAt?.length ?? 0))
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
 * records listed, `adoptMaxRetainedBytes` of kept data, a page no larger than
 * requested, a cursor that never repeats, and `deadline` overall — breaking any
 * of them throws {@link AdoptionLimitError}. A page refused as too large (the
 * pool's response cap) is asked for again with half the records, down to one.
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
      retained += retainedBytes(award)
      if (retained > membershipBadgeLimits.adoptMaxRetainedBytes) {
        throw new AdoptionLimitError(
          `membership award records exceed ${membershipBadgeLimits.adoptMaxRetainedBytes} bytes`,
        )
      }
      found.push(award)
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

/** Groups whose takeover failed, and when it may be tried again. */
export const adoptionBackoff = new Map<string, { until: number; delayMs: number }>()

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
 * Returns false when the takeover could not run now: the repo could not be
 * read, or listing it broke a bound. Either way it is logged and not tried
 * again before a back-off of `adoptBackoffMs`, doubling to `adoptBackoffMaxMs`.
 */
export async function adoptExistingAwardsLocked(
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
    const delayMs = backoff
      ? Math.min(backoff.delayMs * 2, membershipBadgeLimits.adoptBackoffMaxMs)
      : membershipBadgeLimits.adoptBackoffMs
    adoptionBackoff.set(groupDid, { until: Date.now() + delayMs, delayMs })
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
      const forged = planted.has(membershipAwardUri(groupDid, r.rkey))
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
