/** The group's membership badge definition: written, adopted or verified. See membership.ts. */
import { sql, type Kysely } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import {
  BADGE_DEFINITION_COLLECTION,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  type StrongRef,
  membershipBadgeDefinitionUri,
  buildDefinitionRecord,
  isCanonicalDefinition,
} from './records.js'
import { readSettings, storeDefinitionCid } from './settings.js'
import { pdsCall, getRecordOrNull } from './pds.js'
import { memberAuthored } from './awards.js'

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
 *
 * If `stop()` holds once the record has been read, it throws instead of
 * writing (a flush checks for a destroy this way).
 */
export async function ensureDefinitionLocked(
  ctx: AppContext,
  groupDid: string,
  groupDb: Kysely<GroupDatabase>,
  opts: { handle?: string; verify?: boolean; deadline?: number; stop?: () => boolean } = {},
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
    if (opts.stop?.()) throw new Error('membership badge definition write stopped')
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
