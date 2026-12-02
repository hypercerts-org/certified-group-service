/**
 * group.destroy's badge teardown, driven directly: what it ends, and what a
 * failed destroy puts back when membership changed while it ran.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { finalizeGroup } from '../src/api/group/finalize.js'
import { GroupDbPool } from '../src/db/group-db-pool.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const OWNER = 'did:plc:owner1'
const ALICE = 'did:plc:alice'
const DID_TYPE = 'app.certified.defs#did'
const defaults = { ...membershipBadgeLimits }
let seq = 0

type Teardown = Awaited<ReturnType<typeof endMembershipAwardsForDestroy>>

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

  it('a flush writing the definition when the destroy begins writes no award after it', async () => {
    // No definition yet: the flush writes it before the first award.
    let destroying: Promise<Teardown> | undefined
    pds.beforeWrite = async (_op, input) => {
      if (input.collection !== BADGE_DEFINITION_COLLECTION || destroying) return
      destroying = endMembershipAwardsForDestroy(ctx, group)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    await updateMembershipAwards(ctx, group, { reconcile: [OWNER, ALICE] })
    await vi.waitFor(() => expect(destroying).toBeDefined())
    const teardown = await destroying!
    teardown.commit()
    await membershipBadgeWorkIdle()
    expect(pds.writes().map((w) => w.collection)).toEqual([BADGE_DEFINITION_COLLECTION])
  })

  it('a flush reading the definition when the destroy begins does not write it', async () => {
    let destroying: Promise<Teardown> | undefined
    pds.failWhen = (op, input) => {
      if (op === 'getRecord' && input.collection === BADGE_DEFINITION_COLLECTION && !destroying) {
        destroying = endMembershipAwardsForDestroy(ctx, group)
      }
      return false
    }
    await updateMembershipAwards(ctx, group, { reconcile: [OWNER, ALICE] })
    await vi.waitFor(() => expect(destroying).toBeDefined())
    const teardown = await destroying!
    teardown.commit()
    await membershipBadgeWorkIdle()
    expect(pds.writes()).toEqual([])
  })

  it('a sync re-reading the definition when the destroy begins does not write it', async () => {
    await syncMembershipAwards(ctx, group)
    await membershipBadgeWorkIdle()
    // Removed out of band: the next sync's check of it would write it again.
    pds.records.delete(
      `${group}/${BADGE_DEFINITION_COLLECTION}/${MEMBERSHIP_BADGE_DEFINITION_RKEY}`,
    )
    let destroying: Promise<Teardown> | undefined
    let before = 0
    pds.failWhen = (op, input) => {
      if (op === 'getRecord' && input.collection === BADGE_DEFINITION_COLLECTION && !destroying) {
        destroying = endMembershipAwardsForDestroy(ctx, group)
        before = pds.calls.length
      }
      return false
    }
    await syncMembershipAwards(ctx, group)
    await vi.waitFor(() => expect(destroying).toBeDefined())
    const teardown = await destroying!
    teardown.commit()
    await membershipBadgeWorkIdle()
    expect(
      pds.calls
        .slice(before)
        .filter((c) => c.op === 'putRecord' && c.collection === BADGE_DEFINITION_COLLECTION),
    ).toEqual([])
  })

  it('a registration reading the definition when the destroy begins does not write it', async () => {
    let destroying: Promise<Teardown> | undefined
    pds.failWhen = (op, input) => {
      if (op === 'getRecord' && input.collection === BADGE_DEFINITION_COLLECTION && !destroying) {
        destroying = endMembershipAwardsForDestroy(ctx, group)
      }
      return false
    }
    await initMembershipBadges(ctx, group, OWNER, 'g.example.com', 'register')
    await vi.waitFor(() => expect(destroying).toBeDefined())
    const teardown = await destroying!
    teardown.commit()
    await membershipBadgeWorkIdle()
    expect(pds.writes()).toEqual([])
  })

  it('a destroy that cannot check the award records members wrote logs what it left', async () => {
    await syncMembershipAwards(ctx, group)
    await membershipBadgeWorkIdle()
    const warned: Array<{ obj: unknown; msg: string }> = []
    const logged = {
      ...ctx,
      logger: {
        ...ctx.logger,
        warn: (obj: unknown, msg: string) => warned.push({ obj, msg }),
      } as unknown as AppContext['logger'],
    }
    for (const rkey of ['3kplanted0001', '3kplanted0002']) {
      await groupDb
        .insertInto('group_record_authors')
        .values({
          record_uri: `at://${group}/${BADGE_AWARD_COLLECTION}/${rkey}`,
          author_did: ALICE,
          collection: BADGE_AWARD_COLLECTION,
        })
        .execute()
    }
    pds.failing.add('getRecord')
    const teardown = await endMembershipAwardsForDestroy(logged, group)
    teardown.commit()
    // The awards were still ended; the planted ones are left, and named.
    expect(awards().filter((a) => !a.value.validUntil)).toEqual([])
    const left = warned.find((w) => /before every award record/.test(w.msg))
    expect(left?.obj).toMatchObject({
      unchecked: 2,
      uris: [
        `at://${group}/${BADGE_AWARD_COLLECTION}/3kplanted0001`,
        `at://${group}/${BADGE_AWARD_COLLECTION}/3kplanted0002`,
      ],
    })
  })

  it('a flush re-reading a record after a swap mismatch when the destroy begins does not write it again', async () => {
    await syncMembershipAwards(ctx, group)
    await membershipBadgeWorkIdle()
    const [alice] = awardsOf(ALICE)
    // A write the service gave up on landed after all: another CID.
    pds.put(BADGE_AWARD_COLLECTION, alice.rkey, { ...alice.value, note: 'stale' }, group)
    let destroying: Promise<Teardown> | undefined
    pds.failWhen = (op, input) => {
      if (op === 'getRecord' && input.collection === BADGE_AWARD_COLLECTION && !destroying) {
        destroying = endMembershipAwardsForDestroy(ctx, group)
      }
      return false
    }
    const endsWritten: unknown[] = []
    pds.beforeWrite = (_op, input) => {
      if (destroying) endsWritten.push(input.record?.validUntil)
    }
    // ALICE becomes an admin: her award is rewritten, and the swap fails.
    await groupDb
      .updateTable('group_members')
      .set({ role: 'admin' })
      .where('member_did', '=', ALICE)
      .execute()
    await updateMembershipAwards(ctx, group, { reconcile: [ALICE] })
    await vi.waitFor(() => expect(destroying).toBeDefined())
    const teardown = await destroying!
    teardown.commit()
    await membershipBadgeWorkIdle()
    // Only the destroy wrote once it had begun, and only ends.
    expect(endsWritten.length).toBeGreaterThan(0)
    expect(endsWritten.every((validUntil) => typeof validUntil === 'string')).toBe(true)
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

/**
 * An imported group's takeover listing still in flight when the group's
 * destroy commits, with the real per-group database pool on disk.
 */
describe('membership badge teardown during a takeover listing', () => {
  const GROUP = 'did:plc:racegroup'
  let dir: string
  let pool: GroupDbPool
  let pds: FakePds
  let ctx: AppContext
  let globalDb: Kysely<GlobalDatabase>
  let logged: string[]
  let listCalls: number
  let listing: { closed: Promise<void>; open: () => void }

  const file = () =>
    join(dir, 'groups', createHash('sha256').update(GROUP).digest('hex') + '.sqlite')

  const doImport = () =>
    finalizeGroup(ctx, {
      groupDid: GROUP,
      pdsUrl: 'https://pds.example',
      appPassword: 'x',
      ownerDid: OWNER,
      recoveryKeyMaterial: null,
      action: 'group.import',
      handle: 'race.example',
    })

  /** group.destroy's order: end the awards, drop the group, commit, delete the file. */
  const destroy = async () => {
    const badges = await endMembershipAwardsForDestroy(ctx, GROUP)
    await globalDb.deleteFrom('member_index').where('group_did', '=', GROUP).execute()
    await globalDb.deleteFrom('groups').where('did', '=', GROUP).execute()
    badges.commit()
    await pool.destroyGroup(GROUP)
  }

  /** The first listing waits for `listing.open()`, then returns `first()`; later ones are empty. */
  const holdFirstListing = (first: () => { records: unknown[] }) => {
    pds.listRecordsOverride = async () => {
      if (++listCalls > 1) return { records: [] }
      await listing.closed
      return first()
    }
  }

  const awardPuts = () =>
    pds.writes('putRecord').filter((w) => w.collection === BADGE_AWARD_COLLECTION)

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cgs-teardown-'))
    pool = new GroupDbPool(join(dir, 'groups'))
    pds = new FakePds()
    const tc = await createTestContext({ pdsAgents: pds.pool(), groupDbs: pool })
    await tc.groupDb.destroy()
    globalDb = tc.globalDb
    logged = []
    const log = (_obj: unknown, msg: string) => logged.push(msg)
    ctx = {
      ...tc.ctx,
      logger: { ...tc.ctx.logger, error: log, warn: log } as unknown as AppContext['logger'],
    }
    listCalls = 0
    let open!: () => void
    const closed = new Promise<void>((resolve) => (open = resolve))
    listing = { closed, open }
  })

  afterEach(async () => {
    listing.open()
    await membershipBadgeWorkIdle()
    await pool.destroyAll()
    await globalDb.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['empty', () => ({ records: [] })],
    [
      'holding an award',
      () => ({
        records: [
          {
            uri: `at://${GROUP}/${BADGE_AWARD_COLLECTION}/3kaaaaaaaaa2a`,
            cid: 'bafyreigdmqpykrgxyaxtlafqpqhzrb7qy2rh75nldvfd4tucqmqqme5yje',
            value: {
              $type: BADGE_AWARD_COLLECTION,
              badge: { uri: membershipBadgeDefinitionUri(GROUP), cid: 'x' },
              subject: { $type: DID_TYPE, did: OWNER },
              validFrom: '2025-01-01T00:00:00.000Z',
              createdAt: '2025-01-01T00:00:00.000Z',
            },
          },
        ],
      }),
    ],
  ])('a listing (%s) that returns after the destroy writes nothing', async (_, first) => {
    holdFirstListing(first)
    await doImport()
    await vi.waitFor(() => expect(listCalls).toBe(1))
    await destroy()
    listing.open()
    await membershipBadgeWorkIdle()
    // The deleted file is not created again, and nothing failed on the way.
    expect(existsSync(file())).toBe(false)
    expect(logged).toEqual([])
    expect(awardPuts()).toEqual([])
  })

  it('a stale listing cannot mark the takeover of the same DID imported again done', async () => {
    holdFirstListing(() => ({ records: [] }))
    await doImport()
    await vi.waitFor(() => expect(listCalls).toBe(1))
    await destroy()
    await doImport()
    listing.open()
    await membershipBadgeWorkIdle()
    // The new group ran its own listing, then published the owner's award.
    expect(listCalls).toBe(2)
    expect(logged).toEqual([])
    expect(awardPuts()).toHaveLength(1)
    const db = pool.get(GROUP)
    expect(
      await db.selectFrom('group_settings').select('membership_awards_adopted').execute(),
    ).toEqual([{ membership_awards_adopted: 1 }])
  })

  it('a stale listing that fails arms no back-off for the same DID imported again', async () => {
    pds.listRecordsOverride = async () => {
      if (++listCalls > 1) return { records: [] }
      await listing.closed
      throw Object.assign(new Error('upstream 502'), { status: 502 })
    }
    await doImport()
    await vi.waitFor(() => expect(listCalls).toBe(1))
    await destroy()
    listing.open()
    await membershipBadgeWorkIdle()
    expect(logged).toEqual([])
    await doImport()
    await membershipBadgeWorkIdle()
    expect(listCalls).toBe(2)
    expect(awardPuts()).toHaveLength(1)
  })

  it('deletes the membership awards members planted, so a re-import cannot adopt them', async () => {
    await doImport()
    await membershipBadgeWorkIdle()
    // Written by members through createRecord before membership awards were
    // refused: a planted membership award, and an endorsement.
    const plant = (rkey: string, badgeUri: string) => {
      pds.put(
        BADGE_AWARD_COLLECTION,
        rkey,
        {
          $type: BADGE_AWARD_COLLECTION,
          badge: { uri: badgeUri, cid: 'x' },
          subject: { $type: DID_TYPE, did: 'did:plc:mallory' },
          validFrom: '2020-01-01T00:00:00.000Z',
          createdAt: '2020-01-01T00:00:00.000Z',
        },
        GROUP,
      )
      return pool
        .get(GROUP)
        .insertInto('group_record_authors')
        .values({
          record_uri: `at://${GROUP}/${BADGE_AWARD_COLLECTION}/${rkey}`,
          author_did: 'did:plc:mallory',
          collection: BADGE_AWARD_COLLECTION,
        })
        .execute()
    }
    await plant('3kplantedaa2a', membershipBadgeDefinitionUri(GROUP))
    await plant('3kendorseaa2a', `at://${GROUP}/app.certified.badge.definition/3kendorsedef0`)

    await destroy()
    expect(pds.get(BADGE_AWARD_COLLECTION, '3kplantedaa2a', GROUP)).toBeUndefined()
    expect(pds.get(BADGE_AWARD_COLLECTION, '3kendorseaa2a', GROUP)).toBeDefined()
    expect(logged).toContain(
      'membership badge: deleted membership awards that members wrote through the repo endpoints',
    )

    await doImport()
    await membershipBadgeWorkIdle()
    const tracked = await pool.get(GROUP).selectFrom('membership_awards').select('rkey').execute()
    expect(tracked.map((r) => r.rkey)).not.toContain('3kplantedaa2a')
  })
})
