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
  initMembershipBadges,
  membershipBadgeDefinitionUri,
  membershipBadgeLimits,
  membershipBadgeWorkIdle,
  setMembershipVisibility,
  syncMembershipAwards,
  updateMembershipAwards,
} from '../src/badges/membership.js'
import { flushLocked, runOnQueue } from '../src/badges/flush.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const OWNER = 'did:plc:owner1'
const ALICE = 'did:plc:alice'
const DID_TYPE = 'app.certified.defs#did'
const defaults = { ...membershipBadgeLimits }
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
    Object.assign(membershipBadgeLimits, defaults)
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

  it('stops a running flush instead of waiting for it, and publishes nothing new meanwhile', async () => {
    membershipBadgeLimits.destroyBudgetMs = 300
    const many = Array.from({ length: 30 }, (_, i) => `did:plc:m${i}`)
    for (const did of many) await seedMember(groupDb, did, 'member', OWNER)
    pds.beforeWrite = async (_op, input) => {
      if (input.collection === BADGE_AWARD_COLLECTION) {
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    }
    // A flush of about 900 ms; the destroy comes 100 ms in.
    await updateMembershipAwards(ctx, group, { reconcile: many })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const publishedBefore = new Set(awards().map((a) => a.rkey))
    const started = Date.now()
    const teardown = await endMembershipAwardsForDestroy(ctx, group)
    expect(Date.now() - started).toBeLessThan(250)
    teardown.commit()
    await membershipBadgeWorkIdle()

    // Only the write already in flight landed after the destroy began, and
    // every published award is ended.
    expect(awards().filter((a) => !publishedBefore.has(a.rkey)).length).toBeLessThanOrEqual(1)
    expect(awards().length).toBeGreaterThan(0)
    expect(awards().filter((a) => !a.value.validUntil)).toEqual([])
  })

  /** Hold the group's badge queue until the returned function is called. */
  const holdQueue = () => {
    let release!: () => void
    void runOnQueue(group, () => new Promise<void>((resolve) => (release = resolve)))
    return () => release()
  }

  it('a flush that starts while the group is being destroyed writes nothing', async () => {
    await syncMembershipAwards(ctx, group)
    await membershipBadgeWorkIdle()
    await seedMember(groupDb, 'did:plc:carol', 'member', OWNER)
    const release = holdQueue()
    await updateMembershipAwards(ctx, group, { reconcile: ['did:plc:carol'] })
    const destroying = endMembershipAwardsForDestroy(ctx, group)
    release()
    const teardown = await destroying
    teardown.commit()
    await membershipBadgeWorkIdle()
    expect(awardsOf('did:plc:carol')).toEqual([])
    expect(awards().filter((a) => !a.value.validUntil)).toEqual([])
  })

  it('a registration whose writes had not started when the group was destroyed writes nothing', async () => {
    const release = holdQueue()
    await initMembershipBadges(ctx, group, OWNER, 'g.example.com', 'register')
    const destroying = endMembershipAwardsForDestroy(ctx, group)
    release()
    const teardown = await destroying
    teardown.abort()
    // Aborted: the group carries on, and its flush publishes the owner's award.
    await membershipBadgeWorkIdle()
    expect(awardsOf(OWNER)).toHaveLength(1)
    expect(awardsOf(OWNER)[0].value.validUntil).toBeUndefined()
  })

  it("the destroy's flush leaves a group never taken over alone, even when asked directly", async () => {
    pds.failing.add('listRecords')
    await updateMembershipAwards(ctx, group, { reconcile: [OWNER] })
    await membershipBadgeWorkIdle()
    pds.failing.delete('listRecords')
    const before = pds.calls.length
    expect(await flushLocked(ctx, group, { publishedOnly: true })).toEqual({
      written: 0,
      pending: 1,
    })
    expect(pds.calls.slice(before)).toEqual([])
    // And a destroy of it that fails has nothing to reopen.
    const teardown = await endMembershipAwardsForDestroy(ctx, group)
    teardown.abort()
    await membershipBadgeWorkIdle()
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
