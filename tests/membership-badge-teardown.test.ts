/**
 * group.destroy's badge teardown, driven directly: what it ends, and what a
 * failed destroy puts back when membership changed while it ran.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Kysely } from 'kysely'
import { createTestContext, seedMember } from './helpers/mock-server.js'
import { FakePds } from './helpers/fake-pds.js'
import {
  BADGE_AWARD_COLLECTION,
  BADGE_DEFINITION_COLLECTION,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  buildDefinitionRecord,
  endMembershipAwardsForDestroy,
  membershipBadgeDefinitionUri,
  membershipBadgeWorkIdle,
  setMembershipVisibility,
  syncMembershipAwards,
  updateMembershipAwards,
} from '../src/badges/membership.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const OWNER = 'did:plc:owner1'
const ALICE = 'did:plc:alice'
const DID_TYPE = 'app.certified.defs#did'
let seq = 0

describe('membership badge teardown', () => {
  let ctx: AppContext
  let globalDb: Kysely<GlobalDatabase>
  let groupDb: Kysely<GroupDatabase>
  let pds: FakePds
  let group: string

  const awards = () => pds.list(BADGE_AWARD_COLLECTION, group)
  const awardsOf = (did: string) =>
    awards().filter((a) => (a.value.subject as { did: string }).did === did)

  /** ALICE leaves and comes back: a new membership period. */
  const readd = async (did: string) => {
    await groupDb.deleteFrom('group_members').where('member_did', '=', did).execute()
    await groupDb
      .insertInto('group_members')
      .values({ member_did: did, role: 'member', added_by: OWNER, added_at: '2030-01-01 00:00:00' })
      .execute()
  }

  beforeEach(async () => {
    group = `did:plc:teardown${seq++}`
    pds = new FakePds()
    const tc = await createTestContext({ pdsAgents: pds.pool() })
    ctx = tc.ctx
    globalDb = tc.globalDb
    groupDb = tc.groupDb
    await seedMember(groupDb, OWNER, 'owner')
    await seedMember(groupDb, ALICE, 'member', OWNER)
  })

  afterEach(async () => {
    await membershipBadgeWorkIdle()
    await groupDb.destroy()
    await globalDb.destroy()
  })

  it('leaves a group whose old records were never taken over alone: it published nothing', async () => {
    // Left by an earlier registration: the definition and ALICE's open award.
    const defCid = pds.put(
      BADGE_DEFINITION_COLLECTION,
      MEMBERSHIP_BADGE_DEFINITION_RKEY,
      buildDefinitionRecord(group, 'g', '2024-01-01T00:00:00.000Z'),
      group,
    )
    pds.put(
      BADGE_AWARD_COLLECTION,
      '3kold00000000',
      {
        $type: BADGE_AWARD_COLLECTION,
        badge: { uri: membershipBadgeDefinitionUri(group), cid: defCid },
        subject: { $type: DID_TYPE, did: ALICE },
        validFrom: '2024-01-01T00:00:00.000Z',
        createdAt: '2024-01-01T00:00:00.000Z',
      },
      group,
    )
    // The takeover could not run yet.
    pds.failing.add('listRecords')
    await updateMembershipAwards(ctx, group, { reconcile: [OWNER, ALICE] })
    await membershipBadgeWorkIdle()
    pds.failing.delete('listRecords')

    const before = pds.calls.length
    const teardown = await endMembershipAwardsForDestroy(ctx, group)
    teardown.commit()
    await membershipBadgeWorkIdle()
    expect(pds.calls.slice(before)).toEqual([])
    expect(awards().map((a) => [a.rkey, a.value.validUntil])).toEqual([
      ['3kold00000000', undefined],
    ])
  })

  describe('a destroy that fails', () => {
    let originals: string[]

    beforeEach(async () => {
      await syncMembershipAwards(ctx, group)
      await membershipBadgeWorkIdle()
      originals = awards()
        .map((a) => a.rkey)
        .sort()
      expect(originals).toHaveLength(2)
    })

    it('while a settings.set ran: each member keeps one award, the original, reopened', async () => {
      const teardown = await endMembershipAwardsForDestroy(ctx, group)
      expect(awards().every((a) => a.value.validUntil)).toBe(true)
      await syncMembershipAwards(ctx, group)
      teardown.abort()
      await membershipBadgeWorkIdle()

      expect(
        awards()
          .map((a) => a.rkey)
          .sort(),
      ).toEqual(originals)
      expect(awards().every((a) => a.value.validUntil === undefined)).toBe(true)
      expect(await groupDb.selectFrom('membership_awards').select('rkey').execute()).toHaveLength(2)
    })

    it('while a role changed: the reopened award carries the new role', async () => {
      const teardown = await endMembershipAwardsForDestroy(ctx, group)
      await groupDb
        .updateTable('group_members')
        .set({ role: 'admin' })
        .where('member_did', '=', ALICE)
        .execute()
      await updateMembershipAwards(ctx, group, { reconcile: [ALICE] })
      teardown.abort()
      await membershipBadgeWorkIdle()

      const [award] = awardsOf(ALICE)
      expect(awardsOf(ALICE)).toHaveLength(1)
      expect(originals).toContain(award.rkey)
      expect(award.value).toMatchObject({ note: 'admin' })
      expect(award.value.validUntil).toBeUndefined()
    })

    it('for a member who left and came back meanwhile: the old award stays ended, a new one opens', async () => {
      const teardown = await endMembershipAwardsForDestroy(ctx, group)
      await readd(ALICE)
      await updateMembershipAwards(ctx, group, { reconcile: [ALICE] })
      teardown.abort()
      await membershipBadgeWorkIdle()

      const mine = awardsOf(ALICE)
      expect(mine).toHaveLength(2)
      const old = mine.find((a) => originals.includes(a.rkey))!
      const fresh = mine.find((a) => !originals.includes(a.rkey))!
      expect(old.value.validUntil).toBeDefined()
      expect(fresh.value.validUntil).toBeUndefined()
      expect(fresh.value.validFrom).toBe('2030-01-01T00:00:00.000Z')
    })

    it('under visibility none, for a member who left and came back: nothing is reopened', async () => {
      await setMembershipVisibility(groupDb, 'none')
      const teardown = await endMembershipAwardsForDestroy(ctx, group)
      await readd(ALICE)
      await updateMembershipAwards(ctx, group, { reconcile: [ALICE] })
      teardown.abort()
      await membershipBadgeWorkIdle()

      const mine = awardsOf(ALICE)
      expect(mine).toHaveLength(1)
      expect(mine[0].value.validUntil).toBeDefined()
      // The owner, still a member throughout, gets theirs back.
      expect(awardsOf(OWNER)[0].value.validUntil).toBeUndefined()
    })

    it('reopens every award it ended, in batches, however many', async () => {
      const many = Array.from({ length: 1200 }, (_, i) => `did:plc:m${i}`)
      await groupDb
        .insertInto('group_members')
        .values(many.map((did) => ({ member_did: did, role: 'member' as const, added_by: OWNER })))
        .execute()
      await updateMembershipAwards(ctx, group, { reconcile: many })
      await membershipBadgeWorkIdle()
      const teardown = await endMembershipAwardsForDestroy(ctx, group)
      expect(awards().filter((a) => !a.value.validUntil)).toHaveLength(0)
      teardown.abort()
      await membershipBadgeWorkIdle()
      expect(awards()).toHaveLength(1202)
      expect(awards().filter((a) => a.value.validUntil)).toHaveLength(0)
    })
  })
})
