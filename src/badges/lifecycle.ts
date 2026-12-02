/** Entry points: membership changes, sync, registration, destroy and the boot retry. See membership.ts. */
import { sql, type Kysely } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import { BADGE_AWARD_COLLECTION, membershipAwardUri } from './records.js'
import {
  getMembershipVisibility,
  readSettings,
  setAwardsAdopted,
  awardsAdopted,
} from './settings.js'
import { membershipBadgeLimits, pdsCall, getRecordOrNull, stopsFlush } from './pds.js'
import { membershipDefinitionCitation } from './reserved.js'
import { countPending, countPendingPublished, reconcileMember, eraseMember } from './awards.js'
import { ensureDefinitionLocked } from './definition.js'
import { adoptionBackoff } from './takeover.js'
import {
  retiringGroups,
  retiredGroups,
  runOnQueueBefore,
  inBackground,
  scheduleMembershipFlush,
  flushLocked,
  forgetGroupFlushState,
} from './flush.js'

/** Rows per statement when a list of keys goes into `IN (...)`. */
const BATCH = 500

/** A destroy of the group has begun (or committed): no PDS work but its own. */
const destroying = (groupDid: string) => retiringGroups.has(groupDid) || retiredGroups.has(groupDid)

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
      // A destroy has started: no PDS work but its own (abort() resumes).
      if (destroying(groupDid)) return
      const verifiedAt = definitionVerifiedAt.get(groupDid) ?? -Infinity
      const due = Date.now() - verifiedAt >= membershipBadgeLimits.definitionVerifyIntervalMs
      if (due && (await readSettings(groupDb))?.membership_badge_definition_cid) {
        try {
          await ensureDefinitionLocked(ctx, groupDid, groupDb, {
            verify: true,
            stop: () => destroying(groupDid),
          })
          definitionVerifiedAt.set(groupDid, Date.now())
        } catch (err) {
          if (destroying(groupDid)) return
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
 * then in the background write (or adopt) the definition and flush. An
 * imported account may hold award records an earlier registration left in its
 * repo, so its first flush takes them over; a registered one is brand new and
 * has none, so it skips that. Never throws.
 */
export async function initMembershipBadges(
  ctx: AppContext,
  groupDid: string,
  ownerDid: string,
  handle: string,
  how: 'register' | 'import',
): Promise<void> {
  retiredGroups.delete(groupDid)
  try {
    const groupDb = ctx.groupDbs.get(groupDid)
    // Explicit for an import too: a per-group file left by an interrupted
    // destroy is reused, with whatever it said.
    await setAwardsAdopted(groupDb, how === 'register')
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
    // Destroyed before this ran: nothing to publish (abort() resumes).
    if (destroying(groupDid)) return
    const groupDb = ctx.groupDbs.get(groupDid)
    try {
      await ensureDefinitionLocked(ctx, groupDid, groupDb, {
        handle,
        stop: () => destroying(groupDid),
      })
    } catch (err) {
      if (destroying(groupDid)) return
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
  abort(): void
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
  /** The rows this ended, with the member's `added_at` when it did. */
  const ended = new Map<string, { memberDid: string; addedAt: string }>()
  let endedAt = ''

  try {
    // Nothing is published before the takeover, so there is nothing to end —
    // and no reason to wait for a queue that may be busy with the takeover.
    if (!awardsAdopted(await readSettings(ctx.groupDbs.get(groupDid)))) {
      return teardown(ctx, groupDid, ended, endedAt)
    }
    const outcome = await runOnQueueBefore(groupDid, deadline, async () => {
      const groupDb = ctx.groupDbs.get(groupDid)
      endedAt = new Date().toISOString()
      const rows = await groupDb
        .updateTable('membership_awards')
        .set({ valid_until: endedAt, revision: sql`revision + 1` })
        .where('valid_until', 'is', null)
        .where('erased', '=', 0)
        .where('synced_revision', 'is not', null)
        .returning(['rkey', 'member_did'])
        .execute()
      for (let i = 0; i < rows.length; i += BATCH) {
        const batch = rows.slice(i, i + BATCH)
        const members = await groupDb
          .selectFrom('group_members')
          .select(['member_did', 'added_at'])
          .where(
            'member_did',
            'in',
            batch.map((r) => r.member_did),
          )
          .execute()
        const addedAt = new Map(members.map((m) => [m.member_did, m.added_at]))
        for (const r of batch) {
          ended.set(r.rkey, { memberDid: r.member_did, addedAt: addedAt.get(r.member_did) ?? '' })
        }
      }
      await flushLocked(ctx, groupDid, { publishedOnly: true, deadline })
      const pending = await countPendingPublished(groupDb)
      if (pending > 0) {
        ctx.logger.warn(
          { groupDid, pending },
          'membership badge: group destroyed with award writes still pending',
        )
      }
      await deletePlantedAwards(ctx, groupDid, groupDb, deadline)
    })
    if (!outcome.ran) {
      ctx.logger.warn(
        { groupDid },
        'membership badge: group destroyed before its badge queue was free; awards not ended',
      )
    }
  } catch (err) {
    ctx.logger.warn({ err, groupDid }, 'membership badge: could not end awards before destroy')
  }

  return teardown(ctx, groupDid, ended, endedAt)
}

/**
 * For a destroy: delete the membership awards members wrote through the repo
 * endpoints before those refused them. Only now can they be told apart, by
 * their authorship rows; those go with the group's database, and a later
 * re-import's takeover would adopt them as the service's own. Each award record
 * a member wrote (and the service does not track) is read back and deleted if
 * it cites the group's membership definition. Best-effort: a failed PDS call is
 * logged, it stops at `deadline` or once the PDS is unavailable, and it logs
 * the URIs it left unchecked.
 */
async function deletePlantedAwards(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
  deadline: number,
): Promise<void> {
  const prefix = membershipAwardUri(groupDid, '')
  const authored = await groupDb
    .selectFrom('group_record_authors')
    .select('record_uri')
    .where('collection', '=', BADGE_AWARD_COLLECTION)
    .where(sql<boolean>`substr(record_uri, 1, ${prefix.length}) = ${prefix}`)
    // A tracked key is the service's, or a forgery the flush already deletes.
    .where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM membership_awards
                      WHERE rkey = substr(record_uri, ${prefix.length + 1}))`,
    )
    .orderBy('created_at')
    .execute()
  const left = authored.map((r) => r.record_uri)
  let deleted = 0
  while (left.length > 0 && Date.now() < deadline) {
    const uri = left[0]
    const rkey = uri.slice(prefix.length)
    try {
      const record = await getRecordOrNull(ctx, groupDid, BADGE_AWARD_COLLECTION, rkey, deadline)
      if (record && membershipDefinitionCitation(record.value.badge, groupDid) === 'cites') {
        await pdsCall(
          ctx,
          groupDid,
          (agent, callOpts) =>
            agent.com.atproto.repo.deleteRecord(
              { repo: groupDid, collection: BADGE_AWARD_COLLECTION, rkey, swapRecord: record.cid },
              callOpts,
            ),
          deadline,
        )
        await groupDb.deleteFrom('group_record_authors').where('record_uri', '=', uri).execute()
        deleted++
      }
    } catch (err) {
      ctx.logger.warn({ err, groupDid, uri }, 'membership badge: could not check a planted award')
      if (stopsFlush(err)) break
    }
    left.shift()
  }
  if (deleted > 0) {
    ctx.logger.warn(
      { groupDid, count: deleted },
      'membership badge: deleted membership awards that members wrote through the repo endpoints',
    )
  }
  if (left.length > 0) {
    ctx.logger.warn(
      { groupDid, unchecked: left.length, uris: left.slice(0, 50) },
      'membership badge: group destroyed before every award record members wrote was checked; delete any that cite its membership definition by hand',
    )
  }
}

function teardown(
  ctx: AppContext,
  groupDid: string,
  ended: Map<string, { memberDid: string; addedAt: string }>,
  endedAt: string,
): MembershipBadgeTeardown {
  return {
    commit() {
      retiringGroups.delete(groupDid)
      retiredGroups.add(groupDid)
      adoptionBackoff.delete(groupDid)
      definitionVerifiedAt.delete(groupDid)
      forgetGroupFlushState(groupDid)
    },
    abort() {
      retiringGroups.delete(groupDid)
      try {
        reopenAfterFailedDestroy(ctx, groupDid, ended, endedAt)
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
 * Undo what a failed destroy did to the awards: reopen each award it ended,
 * with the member's current role, unless the member has left since or left and
 * came back (a new membership period, which gets its own award). An award a
 * membership change opened meanwhile — the ended one made it look as if the
 * member had none — was never published (nothing is while a group is being
 * torn down) and is dropped in favour of the reopened one.
 */
function reopenAfterFailedDestroy(
  ctx: AppContext,
  groupDid: string,
  ended: Map<string, { memberDid: string; addedAt: string }>,
  endedAt: string,
): void {
  if (ended.size === 0) return
  const raw = ctx.groupDbs.getRaw(groupDid)
  const member = raw.prepare(`SELECT role, added_at FROM group_members WHERE member_did = ?`)
  const stillEnded = raw.prepare(
    `SELECT 1 FROM membership_awards WHERE rkey = ? AND valid_until = ? AND erased = 0`,
  )
  const publishedOpen = raw.prepare(
    `SELECT 1 FROM membership_awards
      WHERE member_did = ? AND valid_until IS NULL AND synced_revision IS NOT NULL`,
  )
  const dropUnpublishedOpen = raw.prepare(
    `DELETE FROM membership_awards
      WHERE member_did = ? AND valid_until IS NULL AND synced_revision IS NULL AND erased = 0`,
  )
  const reopen = raw.prepare(
    `UPDATE membership_awards SET valid_until = NULL, role = ?, revision = revision + 1
      WHERE rkey = ?`,
  )
  const entries = [...ended]
  for (let i = 0; i < entries.length; i += BATCH) {
    raw.transaction(() => {
      for (const [rkey, { memberDid, addedAt }] of entries.slice(i, i + BATCH)) {
        const now = member.get(memberDid) as { role: string; added_at: string } | undefined
        if (!now || now.added_at !== addedAt) continue
        if (!stillEnded.get(rkey, endedAt) || publishedOpen.get(memberDid)) continue
        dropUnpublishedOpen.run(memberDid)
        reopen.run(now.role, rkey)
      }
    })()
  }
}

/**
 * Boot-time retry: flush every group that has pending award rows, one group at
 * a time with a pause between them, each bounded by `bootRetryGroupBudgetMs`
 * from when the pass reaches it, the wait for the group's queue included.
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
      // Bounded per group — the wait for its queue included — so one slow or
      // hostile PDS cannot hold up the rest. A group whose queue stays busy is
      // left to a flush queued behind that work, which the pass does not wait for.
      const deadline = Date.now() + membershipBadgeLimits.bootRetryGroupBudgetMs
      const outcome = await runOnQueueBefore(groupDid, deadline, () =>
        flushLocked(ctx, groupDid, { deadline }),
      )
      if (outcome.ran) {
        const { written, pending } = outcome.value
        ctx.logger.info({ groupDid, written, pending }, 'membership badge: retried pending awards')
      } else {
        scheduleMembershipFlush(ctx, groupDid)
        ctx.logger.warn(
          { groupDid },
          'membership badge: boot retry skipped a group whose badge queue stayed busy; flush queued',
        )
      }
    } catch (err) {
      ctx.logger.error({ err, groupDid }, 'membership badge: boot retry failed')
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, membershipBadgeLimits.bootRetryPauseMs).unref()
    })
  }
}
