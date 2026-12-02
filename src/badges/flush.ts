/** The per-group badge queue and the flush that writes pending award rows to the PDS. See membership.ts. */
import type { AppContext } from '../context.js'
import { PerGroupQueue } from '../per-group-queue.js'
import {
  BADGE_AWARD_COLLECTION,
  type StrongRef,
  membershipAwardUri,
  buildAwardRecord,
  type AwardRow,
} from './records.js'
import { getMembershipVisibility, readSettings } from './settings.js'
import {
  membershipBadgeLimits,
  pdsCall,
  stopsFlush,
  isInvalidSwap,
  getRecordOrNull,
} from './pds.js'
import { PENDING_ROW, isPending, countPending } from './awards.js'
import { ensureDefinitionLocked } from './definition.js'
import { adoptExistingAwardsLocked } from './takeover.js'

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
 * Groups a group.destroy is tearing down: no new flush is scheduled, and a flush
 * already queued publishes nothing new. Cleared when the destroy fails.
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
 * rest pending; any other failed write is logged and the flush moves on.
 *
 * It starts no new write once `flushBudgetMs` has passed since any takeover
 * finished, or after `deadline` (which
 * also cuts every PDS call to the time left). Stopped for time with rows still
 * pending, it schedules a fresh flush at the back of the queue to carry on, so
 * other work queued for the group meanwhile gets its turn.
 *
 * Under visibility `none` an award that was never published stays unpublished;
 * already-published awards keep being updated, ended and erased. With
 * `publishedOnly` — and for a group being destroyed — never-published awards
 * are skipped whatever the visibility, and a group whose existing records have
 * not been taken over yet is left alone: it has published nothing.
 *
 * Every write swaps on the CID the service last wrote (none, for an award never
 * published), so a write the service gave up on cannot land later over a newer
 * one. On a swap mismatch the record is re-read and written once more over
 * whatever is there.
 */
export async function flushLocked(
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
  if (publishedOnly && (await readSettings(groupDb))?.membership_awards_adopted !== 1) {
    return { written, pending: await countPending(groupDb) }
  }
  if (!(await adoptExistingAwardsLocked(ctx, groupDid, groupDb, deadline))) {
    return { written, pending: await countPending(groupDb) }
  }
  // Counted from here, so a flush that follows a slow takeover still writes.
  const yieldAt = Date.now() + membershipBadgeLimits.flushBudgetMs

  const visibility = await getMembershipVisibility(groupDb)
  const rkeys = await groupDb
    .selectFrom('membership_awards')
    .select('rkey')
    .where(PENDING_ROW)
    .orderBy('created_at')
    .orderBy('rkey')
    .execute()

  let definition: StrongRef | undefined
  let outOfTime = false
  for (const { rkey } of rkeys) {
    if (Date.now() >= yieldAt || (deadline !== undefined && Date.now() >= deadline)) {
      outOfTime = true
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

  const pending = await countPending(groupDb)
  if (outOfTime && pending > 0) {
    ctx.logger.info(
      { groupDid, written, pending },
      'membership badge: flush paused at its time limit; continuing in a new job',
    )
    scheduleMembershipFlush(ctx, groupDid)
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
