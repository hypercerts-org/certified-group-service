/**
 * Membership badges: the group service publishes each group's membership as
 * `app.certified.badge.*` records in the GROUP's own repo, written with the
 * group's stored credentials (the same path `group.repo.createRecord` uses).
 *
 * - One `app.certified.badge.definition` per group (badgeType `membership`), at
 *   the fixed rkey {@link MEMBERSHIP_BADGE_DEFINITION_RKEY}.
 * - One `app.certified.badge.award` per membership period. Removing a member
 *   ends the period (`validUntil`); `eraseHistory` deletes the records instead;
 *   re-adding a member starts a new period with a new award.
 *
 * The per-group `membership_awards` table is the source of truth for what the
 * records should say; the repo is a projection of it. Request handlers only
 * change the table (local, synchronous SQLite) and then schedule a flush, which
 * runs in the background on a per-group queue and pushes every pending row to
 * the PDS. A request never waits for the group's PDS, and a failed write never
 * fails a membership operation: the row stays pending and the next flush for
 * that group retries it (the next membership change, `settings.set`, or the
 * retry pass at boot). Award rkeys are assigned before the first write, so a
 * retry overwrites the same record rather than creating a duplicate.
 *
 * These records are reserved: {@link assertNotReservedBadgeRecord} refuses any
 * write through the generic repo endpoints that would forge, overwrite or
 * delete them.
 */
export {
  BADGE_DEFINITION_COLLECTION,
  BADGE_AWARD_COLLECTION,
  MEMBERSHIP_BADGE_TYPE,
  MEMBERSHIP_BADGE_TITLE,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  membershipBadgeDefinitionUri,
  membershipAwardUri,
  awardNote,
  plainTextName,
  buildDefinitionRecord,
  buildAwardRecord,
  type StrongRef,
} from './records.js'
export {
  MEMBERSHIP_VISIBILITIES,
  DEFAULT_MEMBERSHIP_VISIBILITY,
  isMembershipVisibility,
  getMembershipVisibility,
  setMembershipVisibility,
  type MembershipVisibility,
} from './settings.js'
export { membershipBadgeLimits } from './pds.js'
export { highestAwardRole, recordRemovalInTransaction, openAwardRefs } from './awards.js'
export {
  membershipBadgeWorkIdle,
  cancelMembershipBadgeTimers,
  scheduleMembershipFlush,
  flushMembershipAwards,
  type FlushResult,
} from './flush.js'
export {
  updateMembershipAwards,
  eraseFormerMemberAwards,
  syncMembershipAwards,
  initMembershipBadges,
  endMembershipAwardsForDestroy,
  retryPendingMembershipAwards,
  type SyncResult,
  type MembershipBadgeTeardown,
} from './lifecycle.js'
export { assertNotReservedBadgeRecord, type RepoWriteTarget } from './reserved.js'
