/** Local award state: the `membership_awards` rows that say what each award should be. See membership.ts. */
import { TID } from '@atproto/common-web'
import type Database from 'better-sqlite3'
import { sql, type Kysely } from 'kysely'
import type { GroupDatabase } from '../db/schema.js'
import { ROLE_HIERARCHY, type Role } from '../rbac/permissions.js'
import { sqliteToIso } from '../db/timestamps.js'
import { type StrongRef, membershipAwardUri, type AwardRow } from './records.js'
import type { MembershipVisibility } from './settings.js'

export const PENDING_ROW = sql<boolean>`(erased = 1 OR synced_revision IS NULL OR synced_revision < revision)`

export function isPending(row: AwardRow): boolean {
  return row.erased === 1 || row.synced_revision === null || row.synced_revision < row.revision
}

export async function countPending(groupDb: Kysely<GroupDatabase>): Promise<number> {
  const row = await groupDb
    .selectFrom('membership_awards')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where(PENDING_ROW)
    .executeTakeFirstOrThrow()
  return Number(row.n)
}

/**
 * Pending rows that change something already public: a published award not yet
 * rewritten, or a record to delete. What a destroy's flush has to write; rows
 * never published are not, since it publishes nothing new.
 */
export async function countPendingPublished(groupDb: Kysely<GroupDatabase>): Promise<number> {
  const row = await groupDb
    .selectFrom('membership_awards')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where(sql<boolean>`(erased = 1 OR synced_revision < revision)`)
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
export async function reconcileMember(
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
export async function eraseMember(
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
export async function memberAuthored(
  groupDb: Kysely<GroupDatabase>,
  uri: string,
): Promise<boolean> {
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
