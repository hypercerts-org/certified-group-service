import { Kysely, sql } from 'kysely'

/**
 * Public membership (TECH-959). The group publishes a membership badge award
 * for each member it makes public; the member accepts it from their own repo.
 *
 * - `group_settings`: one row. `member_visibility` decides who gets an award
 *   (`public`: every member, `perMember`: members whose `public` flag is set,
 *   `private`: no one). The membership badge definition the service wrote in
 *   the group's repo is recorded here once it exists, with its content.
 * - `group_members.public` / `note`: an admin's per-member choice and the
 *   member's public role title (the award's `note`).
 * - `membership_awards`: every award the service wrote, current (`ended_at`
 *   null) and ended, so it can edit, end or erase them and refuse anyone
 *   else's writes to them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('group_settings')
    .addColumn('id', 'integer', (col) => col.primaryKey().check(sql`id = 1`))
    .addColumn('member_visibility', 'text', (col) => col.notNull().defaultTo('public'))
    .addColumn('membership_definition_uri', 'text')
    .addColumn('membership_definition_cid', 'text')
    // The definition as written, so it can be put back unchanged (same CID,
    // which every award names) if it is deleted or edited outside the service.
    .addColumn('membership_definition_record', 'text')
    .execute()
  await sql`INSERT INTO group_settings (id) VALUES (1)`.execute(db)

  await db.schema
    .alterTable('group_members')
    .addColumn('public', 'integer', (col) => col.notNull().defaultTo(1))
    .execute()
  await db.schema.alterTable('group_members').addColumn('note', 'text').execute()

  await db.schema
    .createTable('membership_awards')
    .addColumn('uri', 'text', (col) => col.primaryKey())
    .addColumn('member_did', 'text', (col) => col.notNull())
    // The award record as last written, so it can be rewritten (role change,
    // end) without reading it back from the PDS.
    .addColumn('record', 'text', (col) => col.notNull())
    .addColumn('ended_at', 'text')
    .execute()
  await db.schema
    .createIndex('idx_membership_awards_member')
    .on('membership_awards')
    .columns(['member_did'])
    .execute()
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable('membership_awards').ifExists().execute()
  await db.schema.alterTable('group_members').dropColumn('note').execute()
  await db.schema.alterTable('group_members').dropColumn('public').execute()
  await db.schema.dropTable('group_settings').ifExists().execute()
}
