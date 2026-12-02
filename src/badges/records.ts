/** Membership badge record shapes: collections, keys, URIs and the records the service writes. See membership.ts. */

export const BADGE_DEFINITION_COLLECTION = 'app.certified.badge.definition'

export const BADGE_AWARD_COLLECTION = 'app.certified.badge.award'

export const MEMBERSHIP_BADGE_TYPE = 'membership'

export const MEMBERSHIP_BADGE_TITLE = 'Group member'

const DID_UNION_TYPE = 'app.certified.defs#did'

/**
 * Record key of every group's membership badge definition.
 *
 * The definition lexicon declares `key: tid`, so a literal key such as
 * `membership` would not be a valid record key for it. The zero TID (timestamp
 * 0, clock id 0) is a valid TID that never collides with a generated one, so
 * every group uses it: the definition's URI is derivable from the group DID
 * alone, and writing it is idempotent.
 */
export const MEMBERSHIP_BADGE_DEFINITION_RKEY = '2222222222222'

/** Longest group name put into the definition's description, in code points. */
const MAX_GROUP_NAME_LENGTH = 100

export interface StrongRef {
  uri: string
  cid: string
}

export type AwardRow = {
  rkey: string
  member_did: string
  role: string
  valid_from: string
  valid_until: string | null
  created_at: string
  cid: string | null
  revision: number
  synced_revision: number | null
  erased: number
}

export function membershipBadgeDefinitionUri(groupDid: string): string {
  return `at://${groupDid}/${BADGE_DEFINITION_COLLECTION}/${MEMBERSHIP_BADGE_DEFINITION_RKEY}`
}

export function membershipAwardUri(groupDid: string, rkey: string): string {
  return `at://${groupDid}/${BADGE_AWARD_COLLECTION}/${rkey}`
}

/** The award `note`: the role as display text, omitted for plain members. */
export function awardNote(role: string): string | undefined {
  return role === 'member' ? undefined : role
}

/**
 * A group name (its handle, or its DID) as plain, single-line, bounded text:
 * control and bidirectional-override characters become spaces, whitespace
 * collapses, and anything past {@link MAX_GROUP_NAME_LENGTH} is cut with an
 * ellipsis.
 */
export function plainTextName(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2028\u2029\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const chars = Array.from(cleaned)
  if (chars.length <= MAX_GROUP_NAME_LENGTH) return cleaned
  return `${chars
    .slice(0, MAX_GROUP_NAME_LENGTH - 1)
    .join('')
    .trimEnd()}…`
}

export function buildDefinitionRecord(groupDid: string, groupName: string, createdAt: string) {
  return {
    $type: BADGE_DEFINITION_COLLECTION,
    badgeType: MEMBERSHIP_BADGE_TYPE,
    title: MEMBERSHIP_BADGE_TITLE,
    description: `Member of ${plainTextName(groupName)}.`,
    allowedIssuers: [{ $type: DID_UNION_TYPE, did: groupDid }],
    createdAt,
  }
}

export function buildAwardRecord(
  definition: StrongRef,
  row: Pick<AwardRow, 'member_did' | 'role' | 'valid_from' | 'valid_until' | 'created_at'>,
) {
  const note = awardNote(row.role)
  return {
    $type: BADGE_AWARD_COLLECTION,
    badge: { uri: definition.uri, cid: definition.cid },
    subject: { $type: DID_UNION_TYPE, did: row.member_did },
    ...(note !== undefined ? { note } : {}),
    validFrom: row.valid_from,
    ...(row.valid_until !== null ? { validUntil: row.valid_until } : {}),
    createdAt: row.created_at,
  }
}

/**
 * The group's own membership definition, as the service writes it: badgeType
 * `membership` and the group as the only allowed issuer. Anything else at the
 * definition's key is replaced, never adopted — and so is a canonical-looking
 * record a member wrote there (see {@link memberAuthored}).
 */
export function isCanonicalDefinition(value: Record<string, unknown>, groupDid: string): boolean {
  const issuers = value.allowedIssuers
  if (value.badgeType !== MEMBERSHIP_BADGE_TYPE || !Array.isArray(issuers)) return false
  if (issuers.length !== 1) return false
  const issuer = issuers[0] as { $type?: unknown; did?: unknown } | null
  return issuer?.$type === DID_UNION_TYPE && issuer.did === groupDid
}
