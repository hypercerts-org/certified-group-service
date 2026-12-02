/** Entry points: membership changes, sync, registration, destroy and the boot retry. See membership.ts. */
import { sql } from 'kysely'
import type { AppContext } from '../context.js'
import { getMembershipVisibility, readSettings } from './settings.js'
import { membershipBadgeLimits } from './pds.js'
import { countPending, reconcileMember, eraseMember } from './awards.js'
import { ensureDefinitionLocked } from './definition.js'
import { adoptionBackoff } from './takeover.js'
import {
  retiringGroups,
  retiredGroups,
  runOnQueue,
  inBackground,
  scheduleMembershipFlush,
  flushLocked,
} from './flush.js'

export interface SyncResult {
  /** Awards opened for current members who had none. */
  backfilled: number
  /** Award writes waiting when the call returned; they run in the background. */
  queued: number
}

const syncScheduled = new Set<string>()

/** When each group's definition was last re-read by a sync. */
const definitionVerifiedAt = new Map<string, number>()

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
