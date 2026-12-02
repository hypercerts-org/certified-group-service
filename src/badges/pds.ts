/** Talking to the group's PDS: bounded calls and how their failures are read. See membership.ts. */
import type { Agent } from '@atproto/api'
import type { AppContext } from '../context.js'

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
  /**
   * A flush starts no new write after this long; whatever is left is flushed by
   * a fresh job at the back of the group's queue, so other queued work gets in.
   */
  flushBudgetMs: 60_000,
  /** Pause between groups in the boot-time retry pass. */
  bootRetryPauseMs: 250,
  /**
   * Upper bound on the boot-time retry of any one group, counted from when the
   * pass reaches it: waiting for the group's queue, then flushing.
   */
  bootRetryGroupBudgetMs: 60_000,
  /** Most listRecords requests made when taking over a repo's existing awards. */
  adoptMaxPages: 500,
  /** Most award records (of any kind) listed when taking over. */
  adoptMaxListed: 10_000,
  /** Most bytes of membership award data kept in memory during a takeover. */
  adoptMaxRetainedBytes: 4 * 1024 * 1024,
  /** Upper bound on taking over a repo's existing awards. */
  adoptBudgetMs: 60_000,
  /**
   * Wait before retrying a takeover whose listing request failed (a timeout,
   * 5xx, unreadable answer): jittered between half and one and a half times
   * this, for up to `adoptRetryAttempts` failures in a row.
   */
  adoptRetryMs: 10_000,
  adoptRetryAttempts: 5,
  /**
   * Wait before retrying a takeover that broke a bound, or kept failing: doubles
   * on each further failure, capped, and starts afresh after a quiet spell of
   * `adoptBackoffMaxMs`.
   */
  adoptBackoffMs: 60_000,
  adoptBackoffMaxMs: 3_600_000,
  /** A sync re-reads the definition at most this often per group. */
  definitionVerifyIntervalMs: 60_000,
}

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
export async function pdsCall<T>(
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
export function stopsFlush(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status
  if (typeof status !== 'number') return true
  return status < 400 || status === 401 || status === 429 || status >= 500
}

export function isInvalidSwap(err: unknown): boolean {
  return (err as { error?: unknown } | null)?.error === 'InvalidSwap'
}

export async function getRecordOrNull(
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
