/**
 * Global test hooks. Membership badge writes run in the background after a
 * request returns; wait for them around every test so one test's queued work
 * never runs into the next test's context.
 */
import { beforeEach, afterEach } from 'vitest'
import { cancelMembershipBadgeTimers, membershipBadgeWorkIdle } from '../src/badges/membership.js'

beforeEach(async () => {
  await membershipBadgeWorkIdle()
})

afterEach(async () => {
  // A takeover retry timer would fire into the next test's context.
  cancelMembershipBadgeTimers()
  await membershipBadgeWorkIdle()
})
