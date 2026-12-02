/** The group's badge settings: membership visibility and the cached definition CID. See membership.ts. */
import { sql, type Kysely } from 'kysely'
import type { GroupDatabase } from '../db/schema.js'

export const MEMBERSHIP_VISIBILITIES = ['public', 'memberChoice', 'none'] as const

export type MembershipVisibility = (typeof MEMBERSHIP_VISIBILITIES)[number]

export const DEFAULT_MEMBERSHIP_VISIBILITY: MembershipVisibility = 'public'

export function isMembershipVisibility(value: unknown): value is MembershipVisibility {
  return typeof value === 'string' && (MEMBERSHIP_VISIBILITIES as readonly string[]).includes(value)
}

export async function getMembershipVisibility(
  groupDb: Kysely<GroupDatabase>,
): Promise<MembershipVisibility> {
  const row = await groupDb
    .selectFrom('group_settings')
    .select('membership_visibility')
    .where('id', '=', 1)
    .executeTakeFirst()
  const value = row?.membership_visibility
  return isMembershipVisibility(value) ? value : DEFAULT_MEMBERSHIP_VISIBILITY
}

export async function setMembershipVisibility(
  groupDb: Kysely<GroupDatabase>,
  visibility: MembershipVisibility,
): Promise<void> {
  await groupDb
    .insertInto('group_settings')
    .values({ id: 1, membership_visibility: visibility })
    .onConflict((oc) =>
      oc.column('id').doUpdateSet({
        membership_visibility: visibility,
        updated_at: sql`datetime('now')`,
      }),
    )
    .execute()
}

export async function readSettings(groupDb: Kysely<GroupDatabase>) {
  return groupDb
    .selectFrom('group_settings')
    .select(['membership_badge_definition_cid', 'membership_awards_adopted'])
    .where('id', '=', 1)
    .executeTakeFirst()
}

export async function storeDefinitionCid(
  groupDb: Kysely<GroupDatabase>,
  cid: string,
): Promise<void> {
  await groupDb
    .insertInto('group_settings')
    .values({ id: 1, membership_badge_definition_cid: cid })
    .onConflict((oc) => oc.column('id').doUpdateSet({ membership_badge_definition_cid: cid }))
    .execute()
}
