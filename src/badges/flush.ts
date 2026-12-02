/** The per-group badge queue and the flush that writes pending award rows to the PDS. See membership.ts. */
import type { Kysely } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import { PerGroupQueue } from '../per-group-queue.js'
import {
  BADGE_AWARD_COLLECTION,
  type StrongRef,
  membershipAwardUri,
  buildAwardRecord,
  type AwardRow,
} from './records.js'
import { getMembershipVisibility, readSettings, awardsAdopted } from './settings.js'
import {
  membershipBadgeLimits,
  pdsCall,
  stopsFlush,
  isInvalidSwap,
  getRecordOrNull,
} from './pds.js'
import { PENDING_ROW, isPending, countPending } from './awards.js'
import { ensureDefinitionLocked } from './definition.js'
import { adoptExistingAwardsLocked, adoptionBackoff } from './takeover.js'

export interface FlushResult {
  /** PDS writes (puts and deletes) that succeeded in this flush. */
  written: number
  /** Rows still waiting for a PDS write after this flush. */
  pending: number
}

// A generic per-group promise queue, reused under its own instance: badge work
// for one group runs one job at a time, so two jobs never write the
// definition or the same award concurrently.
const queue = new PerGroupQueue()

const inflight = new Set<Promise<void>>()

const flushScheduled = new Set<string>()

/**
 * Per group, rows whose last write failed for a reason of their own (a 4xx
 * other than 401/429), and when. A flush from the top tries them after every
 * other pending row, oldest failure first, so they cannot hold the rest up.
 */
const failedRows = new Map<string, Map<string, number>>()

/** Per group, the timer that flushes it again once its takeover back-off ends. */
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Per group, the token of its live flush chain. A flush from the top claims it
 * only once it has covered every row pending when it started — it reached the
 * end of its list, or paused and queued the rest — never when it stopped early
 * (the PDS unavailable, a failed definition write), so an older chain it did
 * not cover carries on. A continuation carries its chain's token and stops at
 * once when another has claimed the group, so a group has one live chain
 * however many flushes paused. Dropped when a destroy commits.
 */
const latestFlush = new Map<string, object>()

/**
 * Per group, a token for its current life in the service, replaced when a
 * destroy commits. A flush (or its takeover listing) still running then finds
 * its token gone, even if the same DID has been imported again meanwhile, and
 * touches the group no more.
 */
const groupLives = new Map<string, object>()

function lifeOf(groupDid: string): object {
  let life = groupLives.get(groupDid)
  if (!life) groupLives.set(groupDid, (life = {}))
  return life
}

/** Where a flush that paused at its time limit carries on. */
interface Continuation {
  /** The rows it had not reached, in order. */
  rkeys: readonly string[]
  /** The token of the chain it belongs to. */
  chain: object
}

/**
 * Groups a group.destroy is tearing down: no new flush is scheduled, and any
 * flush but the destroy's own stops before its next write. Cleared when the
 * destroy commits (the group is then retired) or fails.
 */
export const retiringGroups = new Set<string>()

/** Destroyed groups: queued work for them is dropped. */
export const retiredGroups = new Set<string>()

/**
 * Run `fn` on the group's queue, tracked for {@link membershipBadgeWorkIdle}.
 * The returned promise settles with `fn`.
 */
export function runOnQueue<T>(groupDid: string, fn: () => Promise<T>): Promise<T> {
  const result = queue.run(groupDid, fn)
  const settled = result.then(
    () => {},
    () => {},
  )
  inflight.add(settled)
  void settled.then(() => inflight.delete(settled))
  return result
}

/**
 * Run `fn` on the group's queue unless the queue is still busy at `deadline`:
 * a job that has not started by then is cancelled and `{ ran: false }`
 * returned. One that has started is waited for (it must bound itself, e.g. by
 * passing `deadline` on to {@link flushLocked}); if it throws, so does this.
 */
export async function runOnQueueBefore<T>(
  groupDid: string,
  deadline: number,
  fn: () => Promise<T>,
): Promise<{ ran: true; value: T } | { ran: false }> {
  let started = false
  let cancelled = false
  const job = runOnQueue(groupDid, async () => {
    if (cancelled) return undefined
    started = true
    return fn()
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()))
  })
  const settled = job.then(
    () => 'settled' as const,
    () => 'settled' as const,
  )
  const first = await Promise.race([settled, timedOut])
  clearTimeout(timer)
  if (first === 'timeout' && !started) {
    cancelled = true
    return { ran: false }
  }
  return { ran: true, value: (await job) as T }
}

/**
 * Forget the in-memory badge state of a destroyed group: failed-row marks, a
 * pending takeover retry, its flush chain and its life, so work still running
 * or queued for it stops.
 */
export function forgetGroupFlushState(groupDid: string): void {
  failedRows.delete(groupDid)
  clearTimeout(retryTimers.get(groupDid))
  retryTimers.delete(groupDid)
  latestFlush.delete(groupDid)
  groupLives.delete(groupDid)
}

/** Cancel every pending takeover retry timer. Called at shutdown, and by tests. */
export function cancelMembershipBadgeTimers(): void {
  for (const timer of retryTimers.values()) clearTimeout(timer)
  retryTimers.clear()
}

/**
 * Once the group's takeover back-off ends, flush it again — the takeover is
 * retried then, not only at the next membership change. At most one timer per
 * group; unref'd, so it never keeps the process alive.
 */
function retryTakeoverLater(ctx: AppContext, groupDid: string): void {
  const backoff = adoptionBackoff.get(groupDid)
  if (!backoff || retryTimers.has(groupDid)) return
  const timer = setTimeout(
    () => {
      retryTimers.delete(groupDid)
      scheduleMembershipFlush(ctx, groupDid)
    },
    Math.max(0, backoff.until - Date.now()) + 1,
  )
  timer.unref()
  retryTimers.set(groupDid, timer)
}

/**
 * The group's pending rows in the order a flush from the top writes them:
 * oldest first (`created_at`, then `rkey`), except that rows whose last write
 * failed for a reason of their own go last, oldest failure first.
 */
async function pendingInFlushOrder(
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
): Promise<string[]> {
  const rows = await groupDb
    .selectFrom('membership_awards')
    .select('rkey')
    .where(PENDING_ROW)
    .orderBy('created_at')
    .orderBy('rkey')
    .execute()
  const failed = failedRows.get(groupDid)
  if (!failed?.size) return rows.map((r) => r.rkey)
  const first: string[] = []
  const last: string[] = []
  for (const { rkey } of rows) (failed.has(rkey) ? last : first).push(rkey)
  // Forget marks of rows no longer pending (written or gone some other way).
  const pending = new Set(rows.map((r) => r.rkey))
  for (const rkey of failed.keys()) if (!pending.has(rkey)) failed.delete(rkey)
  last.sort((a, b) => failed.get(a)! - failed.get(b)!)
  return [...first, ...last]
}

/** Run `fn` on the group's queue without waiting for it. Never throws. */
export function inBackground(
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
 * rest pending; any other failed write is logged, the row marked so later
 * flushes try it after the others, and the flush moves on.
 *
 * It starts no new write once `flushBudgetMs` has passed since any takeover
 * finished (having attempted at least one write), or after `deadline` (which
 * also cuts every PDS call to the time left; a call cut off that way counts as
 * stopped for time). Stopped for time, it queues a job at the back of the queue
 * that carries on with the rows it had not reached (`resume`) — never back to
 * the first row, so the chain ends — and other work queued for the group
 * meanwhile gets its turn. A continuation stops at once if a newer flush has
 * covered its rows since (see {@link latestFlush}).
 *
 * While the group is being destroyed only the destroy's own flush
 * (`publishedOnly`) runs: any other checks before every PDS write — the
 * definition's, each award's, the re-put after a swap mismatch — and stops
 * without carrying on, so it never holds the destroy up or publishes a new
 * award. If the destroy fails, `abort()` schedules a fresh flush. A flush
 * still running when the destroy commits stops too, and touches the group's
 * database no more.
 *
 * Under visibility `none` an award that was never published stays unpublished;
 * already-published awards keep being updated, ended and erased. With
 * `publishedOnly` never-published awards are skipped whatever the visibility,
 * and a group whose existing records have not been taken over yet is left
 * alone: it has published nothing.
 *
 * Every write swaps on the CID the service last wrote (none, for an award never
 * published), so a write the service gave up on cannot land later over a newer
 * one. On a swap mismatch the record is re-read and written once more over
 * whatever is there.
 */
export async function flushLocked(
  ctx: AppContext,
  groupDid: string,
  opts: { publishedOnly?: boolean; deadline?: number; resume?: Continuation } = {},
): Promise<FlushResult> {
  if (retiredGroups.has(groupDid)) return { written: 0, pending: 0 }
  const groupDb = ctx.groupDbs.get(groupDid)
  if (opts.resume && latestFlush.get(groupDid) !== opts.resume.chain) {
    // Overtaken by a newer flush that covered these rows.
    return { written: 0, pending: await countPending(groupDb) }
  }
  const chain = opts.resume?.chain ?? {}
  const life = lifeOf(groupDid)
  const publishedOnly = opts.publishedOnly === true
  // The group's destroy committed while this ran (it may even have been
  // imported again since): touch nothing of it.
  const gone = () => retiredGroups.has(groupDid) || groupLives.get(groupDid) !== life
  // A destroy has started: leave the group to its own flush.
  const preempted = () => gone() || (retiringGroups.has(groupDid) && !publishedOnly)
  if ((await countPending(groupDb)) === 0) return { written: 0, pending: 0 }
  const { deadline } = opts

  let written = 0
  if (preempted() || (publishedOnly && !awardsAdopted(await readSettings(groupDb)))) {
    return { written, pending: await countPending(groupDb) }
  }
  if (!(await adoptExistingAwardsLocked(ctx, groupDid, groupDb, deadline, preempted))) {
    if (gone()) return { written, pending: 0 }
    // A destroy that fails schedules a fresh flush; one that commits ends it.
    if (!preempted()) retryTakeoverLater(ctx, groupDid)
    return { written, pending: await countPending(groupDb) }
  }
  // Counted from here, so a flush that follows a slow takeover still writes.
  const yieldAt = Date.now() + membershipBadgeLimits.flushBudgetMs

  const visibility = await getMembershipVisibility(groupDb)
  const rkeys = opts.resume?.rkeys ?? (await pendingInFlushOrder(groupDb, groupDid))

  let definition: StrongRef | undefined
  let attempted = 0
  let stoppedAt: number | undefined
  let i = 0
  for (; i < rkeys.length; i++) {
    const rkey = rkeys[i]
    if (preempted()) break
    const now = Date.now()
    if ((attempted > 0 && now >= yieldAt) || (deadline !== undefined && now >= deadline)) {
      stoppedAt = i
      break
    }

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
        definition = await ensureDefinitionLocked(ctx, groupDid, groupDb, {
          deadline,
          stop: preempted,
        })
      } catch (err) {
        if (preempted()) break
        // Cut off by its own deadline: out of time, as for an award write.
        if (deadline !== undefined && Date.now() >= deadline) {
          stoppedAt = i
          break
        }
        ctx.logger.warn(
          { err, groupDid },
          'membership badge: could not write the badge definition; awards left pending',
        )
        break
      }
      // The definition write can take a while: check again before the award's.
      if (preempted()) break
    }

    attempted++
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
          if (preempted()) break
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
      failedRows.get(groupDid)?.delete(rkey)
    } catch (err) {
      if (gone()) break
      ctx.logger.warn(
        { err, groupDid, rkey, memberDid: row.member_did },
        'membership badge: award write failed; left pending for retry',
      )
      if (stopsFlush(err)) {
        // Cut off by its own deadline: out of time, not a PDS that is down.
        if (deadline !== undefined && Date.now() >= deadline) stoppedAt = i
        break
      }
      let failed = failedRows.get(groupDid)
      if (!failed) failedRows.set(groupDid, (failed = new Map()))
      failed.set(rkey, Date.now())
    }
  }

  if (gone()) return { written, pending: 0 }
  const pending = await countPending(groupDb)
  if (stoppedAt !== undefined && !retiringGroups.has(groupDid)) {
    const resume = { rkeys: rkeys.slice(stoppedAt), chain }
    latestFlush.set(groupDid, chain)
    ctx.logger.info(
      { groupDid, written, pending, left: resume.rkeys.length },
      'membership badge: flush paused at its time limit; continuing in a new job',
    )
    inBackground(ctx, groupDid, 'flush', () => flushLocked(ctx, groupDid, { resume }))
  } else if (i === rkeys.length && !publishedOnly) {
    // Every row it set out to write was tried: older chains have nothing left.
    latestFlush.set(groupDid, chain)
  }
  return { written, pending }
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
