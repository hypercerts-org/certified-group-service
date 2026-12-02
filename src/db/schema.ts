import type { Generated } from 'kysely'

/** Global tables stored in global.sqlite */
export interface GlobalDatabase {
  groups: GroupsTable
  nonce_cache: NonceCacheTable
  member_index: MemberIndexTable
}

/** Per-group tables stored in per-group SQLite files */
export interface GroupDatabase {
  group_members: GroupMembersTable
  group_record_authors: GroupRecordAuthorsTable
  group_audit_log: GroupAuditLogTable
  group_api_keys: GroupApiKeysTable
  pending_ownership_transfer: PendingOwnershipTransferTable
  group_settings: GroupSettingsTable
  membership_awards: MembershipAwardsTable
}

interface GroupsTable {
  did: string
  pds_url: string
  encrypted_app_password: string
  encrypted_recovery_key: string | null
  created_at: Generated<string>
}

interface NonceCacheTable {
  jti: string
  expires_at: string
}

interface GroupMembersTable {
  member_did: string
  role: 'member' | 'admin' | 'owner'
  added_by: string
  added_at: Generated<string>
}

interface MemberIndexTable {
  member_did: string
  group_did: string
  role: string
  added_by: string
  added_at: Generated<string>
}

interface GroupRecordAuthorsTable {
  record_uri: string
  author_did: string
  collection: string
  created_at: Generated<string>
}

interface GroupAuditLogTable {
  id: Generated<number>
  actor_did: string
  action: string
  collection: string | null
  rkey: string | null
  result: 'permitted' | 'denied'
  detail: string | null // JSON string
  jti: string | null
  created_at: Generated<string>
}

interface GroupApiKeysTable {
  key_ref: string
  key_hash: string
  name: string
  scopes: string // JSON array of @atproto/oauth-scopes scope strings
  created_by: string
  created_at: Generated<string>
  last_used_at: string | null
  revoked_at: string | null
}

interface PendingOwnershipTransferTable {
  id: Generated<number> // always 1 — pinned single row (see migration 005)
  proposer_did: string
  recipient_did: string
  created_at: Generated<string>
  expires_at: string
}

interface GroupSettingsTable {
  id: Generated<number> // always 1 — pinned single row (see migration 006)
  membership_visibility: Generated<string>
  membership_badge_definition_cid: string | null
  membership_awards_adopted: Generated<number> // 0 | 1
  updated_at: Generated<string>
}

interface MembershipAwardsTable {
  rkey: string // TID of the app.certified.badge.award record
  member_did: string
  role: string
  valid_from: string // ISO 8601
  valid_until: string | null // ISO 8601; null while the membership is open
  created_at: string // ISO 8601
  cid: string | null // CID of the last version written to the PDS
  revision: Generated<number>
  synced_revision: number | null
  erased: Generated<number> // 0 | 1
}
