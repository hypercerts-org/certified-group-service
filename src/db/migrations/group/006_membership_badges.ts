import { Kysely, sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('group_settings')
    // Group-level settings live in one row. The CHECK-pinned `id` makes that a
    // schema invariant (same pattern as pending_ownership_transfer); a missing
    // row means "all defaults", so existing groups need no backfill here.
    .addColumn('id', 'integer', (col) => col.primaryKey().check(sql`id = 1`))
    // public | memberChoice | none. See src/badges/membership.ts.
    .addColumn('membership_visibility', 'text', (col) => col.notNull().defaultTo('public'))
    // CID of the membership badge definition record in the group's repo, cached
    // once it has been written or adopted. NULL until then.
    .addColumn('membership_badge_definition_cid', 'text')
    // 1 once award records already in the group's repo (from an earlier
    // registration of the same account) have been taken over, or when there
    // can be none. Checked before the group's first award write, so a
    // re-imported group never opens a second award for someone who still has
    // an open one. 0, or no row, means the takeover still has to run.
    .addColumn('membership_awards_adopted', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('updated_at', 'text', (col) => col.defaultTo(sql`(datetime('now'))`).notNull())
    .execute()

  await db.schema
    .createTable('membership_awards')
    // Record key of the app.certified.badge.award record in the group's repo. A
    // TID assigned before the first PDS write, so a retried write lands on the
    // same record instead of creating a duplicate.
    .addColumn('rkey', 'text', (col) => col.primaryKey())
    .addColumn('member_did', 'text', (col) => col.notNull())
    // The role written into the award's `note`.
    .addColumn('role', 'text', (col) => col.notNull())
    // ISO 8601 timestamps, written verbatim into the record.
    .addColumn('valid_from', 'text', (col) => col.notNull())
    .addColumn('valid_until', 'text')
    .addColumn('created_at', 'text', (col) => col.notNull())
    // CID of the last version written to the PDS. NULL until the first write
    // succeeds.
    .addColumn('cid', 'text')
    // Bumped on every local change. The row is in sync when synced_revision
    // equals revision; anything else is a pending PDS write.
    .addColumn('revision', 'integer', (col) => col.notNull().defaultTo(1))
    .addColumn('synced_revision', 'integer')
    // 1 = the record must be deleted from the PDS (member.remove with
    // eraseHistory). The row is dropped once the delete succeeds.
    .addColumn('erased', 'integer', (col) => col.notNull().defaultTo(0))
    .execute()

  // At most one open award per member. A re-added member gets a new row only
  // after the previous one has been ended.
  await db.schema
    .createIndex('idx_membership_awards_active_member')
    .on('membership_awards')
    .column('member_did')
    .unique()
    .where(sql.ref('valid_until'), 'is', null)
    .execute()

  await db.schema
    .createIndex('idx_membership_awards_member')
    .on('membership_awards')
    .column('member_did')
    .execute()

  // A group that already has members existed before membership badges: the
  // service never wrote an award for it, so there is nothing to take over —
  // unless a member wrote one through the repo endpoints (it has an authorship
  // row). Such a group is left unmarked, so its takeover runs and deletes those
  // forgeries. A group being registered or imported runs this before its owner
  // is seeded, gets no row, and is marked by initMembershipBadges.
  await sql`INSERT INTO group_settings (id, membership_awards_adopted)
            SELECT 1, 1 WHERE EXISTS (SELECT 1 FROM group_members)
              AND NOT EXISTS (SELECT 1 FROM group_record_authors
                               WHERE collection = 'app.certified.badge.award')`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex('idx_membership_awards_member').ifExists().execute()
  await db.schema.dropIndex('idx_membership_awards_active_member').ifExists().execute()
  await db.schema.dropTable('membership_awards').ifExists().execute()
  await db.schema.dropTable('group_settings').ifExists().execute()
}
