/**
 * A group's PDS is whatever server its account lives on — for an imported
 * group, one its importer chose. Taking over the award records already in its
 * repo must stay bounded whatever that server answers, and a group whose PDS
 * misbehaves must not hold up any other group.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { Kysely } from 'kysely'
import { createTestContext, seedMember } from './helpers/mock-server.js'
import { createTestGroupDb } from './helpers/test-db.js'
import { FakePds } from './helpers/fake-pds.js'
import { finalizeGroup } from '../src/api/group/finalize.js'
import {
  BADGE_AWARD_COLLECTION,
  BADGE_DEFINITION_COLLECTION,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  buildDefinitionRecord,
  flushMembershipAwards,
  membershipBadgeDefinitionUri,
  membershipBadgeLimits,
  membershipBadgeWorkIdle,
  retryPendingMembershipAwards,
  updateMembershipAwards,
  cancelMembershipBadgeTimers,
} from '../src/badges/membership.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const OWNER = 'did:plc:owner1'
const FOUNDER = 'did:plc:founder'
const DID_TYPE = 'app.certified.defs#did'
const defaults = { ...membershipBadgeLimits }
let seq = 0

describe('membership badges against a misbehaving PDS', () => {
  let ctx: AppContext
  let globalDb: Kysely<GlobalDatabase>
  let groupDb: Kysely<GroupDatabase>
  let pds: FakePds
  let warnings: Array<{ obj: Record<string, unknown>; msg: string }>
  let group: string

  const listCalls = () => pds.calls.filter((c) => c.op === 'listRecords').length
  const awardPuts = () =>
    pds.calls.filter((c) => c.op === 'putRecord' && c.collection === BADGE_AWARD_COLLECTION)
  const pendingRows = () =>
    groupDb
      .selectFrom('membership_awards')
      .select(['member_did', 'synced_revision'])
      .where('synced_revision', 'is', null)
      .execute()

  /** A junk record of about `bytes` bytes, citing nothing. */
  const junk = (repo: string, rkey: string, bytes = 2000) => ({
    uri: `at://${repo}/${BADGE_AWARD_COLLECTION}/${rkey}`,
    cid: 'bafyreigdmqpykrgxyaxtlafqpqhzrb7qy2rh75nldvfd4tucqmqqme5yje',
    value: { junk: 'x'.repeat(bytes) },
  })

  const importGroup = async (did: string) => {
    await finalizeGroup(ctx, {
      groupDid: did,
      pdsUrl: 'https://evil.example',
      appPassword: 'x',
      ownerDid: FOUNDER,
      recoveryKeyMaterial: null,
      action: 'group.import',
      handle: 'evil.example',
    })
    await membershipBadgeWorkIdle()
  }

  beforeEach(async () => {
    group = `did:plc:hostile${seq++}`
    pds = new FakePds()
    warnings = []
    const tc = await createTestContext({ pdsAgents: pds.pool() })
    ctx = {
      ...tc.ctx,
      logger: {
        ...tc.ctx.logger,
        warn: (obj: Record<string, unknown>, msg: string) => warnings.push({ obj, msg }),
      } as unknown as AppContext['logger'],
    }
    globalDb = tc.globalDb
    groupDb = tc.groupDb
    await seedMember(groupDb, OWNER, 'owner')
    membershipBadgeLimits.adoptMaxPages = 5
  })

  afterEach(async () => {
    Object.assign(membershipBadgeLimits, defaults)
    pds.listRecordsOverride = undefined
    await membershipBadgeWorkIdle()
    await groupDb.destroy()
    await globalDb.destroy()
  })

  it('gives up on a listing that never ends, writes no award, and backs off', async () => {
    let page = 0
    pds.listRecordsOverride = async (input) => ({
      records: Array.from({ length: 100 }, (_, i) => junk(input.repo, `3k${page}x${i}`)),
      cursor: `c${++page}`,
    })
    await importGroup(group)

    expect(listCalls()).toBe(5)
    expect(awardPuts()).toHaveLength(0)
    expect(await pendingRows()).toEqual([{ member_did: FOUNDER, synced_revision: null }])
    const [gaveUp] = warnings.filter((w) => /gave up reading/.test(w.msg))
    expect(gaveUp.obj).toMatchObject({
      groupDid: group,
      reason: 'more than 5 listRecords requests',
    })

    // Backing off: the next flush does not list again.
    await updateMembershipAwards(ctx, group, { reconcile: [OWNER] })
    await membershipBadgeWorkIdle()
    expect(listCalls()).toBe(5)
    expect(awardPuts()).toHaveLength(0)
  })

  it('tries again by itself once the back-off has passed, doubling, and catches up', async () => {
    membershipBadgeLimits.adoptBackoffMs = 60
    pds.listRecordsOverride = async () => ({ records: [junk(group, 'a')], cursor: 'same' })
    await importGroup(group)
    // Page 1, then the cursor repeats on page 2.
    expect(listCalls()).toBe(2)
    expect(
      warnings.some((w) => w.obj.reason === 'listRecords returned a repeated or invalid cursor'),
    ).toBe(true)

    // Nothing else happens; the retry after 60 ms meets the same PDS: it doubles.
    await vi.waitFor(() => expect(listCalls()).toBe(4), { timeout: 1000, interval: 5 })
    await membershipBadgeWorkIdle()
    expect(
      warnings.filter((w) => /gave up reading/.test(w.msg)).map((w) => w.obj.retryInMs),
    ).toEqual([60, 120])

    // The PDS behaves before the next retry, 120 ms on.
    pds.listRecordsOverride = undefined
    await vi.waitFor(() => expect(pds.list(BADGE_AWARD_COLLECTION, group)).toHaveLength(1), {
      timeout: 1000,
      interval: 5,
    })
    expect(listCalls()).toBe(5)
  })

  it('retries a failed request soon, a few times, then backs off long; a quiet spell starts afresh', async () => {
    membershipBadgeLimits.adoptRetryMs = 20
    membershipBadgeLimits.adoptRetryAttempts = 2
    membershipBadgeLimits.adoptBackoffMs = 50
    membershipBadgeLimits.adoptBackoffMaxMs = 80
    pds.failing.add('listRecords')
    await importGroup(group)
    const delays = () =>
      warnings
        .filter((w) => /could not read existing award records/.test(w.msg))
        .map((w) => w.obj.retryInMs as number)
    await vi.waitFor(() => expect(delays().length).toBeGreaterThanOrEqual(5), {
      timeout: 2000,
      interval: 5,
    })
    const [first, second, ...long] = delays()
    for (const short of [first, second]) {
      expect(short).toBeGreaterThanOrEqual(10)
      expect(short).toBeLessThanOrEqual(30)
    }
    expect(long.slice(0, 3)).toEqual([50, 80, 80])

    // No retry for longer than adoptBackoffMaxMs after the last back-off ended:
    // the next failure is treated as a first one again.
    await membershipBadgeWorkIdle()
    cancelMembershipBadgeTimers()
    await new Promise((resolve) => setTimeout(resolve, 200))
    const before = delays().length
    await flushMembershipAwards(ctx, group)
    const [again] = delays().slice(before)
    expect(again).toBeGreaterThanOrEqual(10)
    expect(again).toBeLessThanOrEqual(30)
  })

  it('gives up on a page larger than it asked for', async () => {
    pds.listRecordsOverride = async (input) => ({
      records: Array.from({ length: 101 }, (_, i) => junk(input.repo, `r${i}`, 10)),
    })
    await importGroup(group)
    expect(listCalls()).toBe(1)
    expect(awardPuts()).toHaveLength(0)
    expect(
      warnings.some((w) => w.obj.reason === 'a listRecords page was larger than requested'),
    ).toBe(true)
  })

  it('gives up when listing takes longer than its budget', async () => {
    membershipBadgeLimits.adoptMaxPages = 1000
    membershipBadgeLimits.adoptBudgetMs = 60
    let page = 0
    pds.listRecordsOverride = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      return { records: [junk(input.repo, `r${page}`, 10)], cursor: `c${++page}` }
    }
    const started = Date.now()
    await importGroup(group)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(listCalls()).toBeLessThanOrEqual(4)
    expect(awardPuts()).toHaveLength(0)
  })

  it('keeps only valid membership awards of this repo from what it is sent', async () => {
    const defUri = membershipBadgeDefinitionUri(group)
    const defCid = pds.put(
      BADGE_DEFINITION_COLLECTION,
      MEMBERSHIP_BADGE_DEFINITION_RKEY,
      buildDefinitionRecord(group, 'x', '2025-01-01T00:00:00.000Z'),
      group,
    )
    const award = (uri: string, subject: unknown, extra: Record<string, unknown> = {}) => ({
      uri,
      cid: defCid,
      value: {
        $type: BADGE_AWARD_COLLECTION,
        badge: { uri: defUri, cid: defCid },
        subject: { $type: DID_TYPE, did: subject },
        validFrom: '2025-01-01T00:00:00.000Z',
        validUntil: '2025-02-01T00:00:00.000Z',
        createdAt: '2025-01-01T00:00:00.000Z',
        ...extra,
      },
    })
    pds.listRecordsOverride = async () => ({
      records: [
        award(`at://${group}/${BADGE_AWARD_COLLECTION}/3kaaaaaaaaa2a`, 'did:plc:kept'),
        // Another repo, another collection, a bad key, a bad subject, a bad CID.
        award(`at://did:plc:elsewhere/${BADGE_AWARD_COLLECTION}/3kaaaaaaaaa2b`, 'did:plc:a'),
        award(`at://${group}/app.bsky.feed.post/3kaaaaaaaaa2c`, 'did:plc:b'),
        award(`at://${group}/${BADGE_AWARD_COLLECTION}/bad key`, 'did:plc:c'),
        award(`at://${group}/${BADGE_AWARD_COLLECTION}/3kaaaaaaaaa2d`, 'not a did'),
        {
          ...award(`at://${group}/${BADGE_AWARD_COLLECTION}/3kaaaaaaaaa2e`, 'did:plc:d'),
          cid: 'x',
        },
        // A huge note and a garbage end date are dropped, not stored.
        award(`at://${group}/${BADGE_AWARD_COLLECTION}/3kaaaaaaaaa2f`, 'did:plc:e', {
          note: 'n'.repeat(100_000),
          validUntil: 'whenever',
        }),
        null,
        'garbage',
      ],
    })
    await importGroup(group)

    const rows = await groupDb
      .selectFrom('membership_awards')
      .select(['rkey', 'member_did', 'role', 'valid_until'])
      .where('member_did', '!=', FOUNDER)
      .orderBy('rkey')
      .execute()
    expect(rows.map((r) => [r.rkey, r.member_did, r.role])).toEqual([
      ['3kaaaaaaaaa2a', 'did:plc:kept', 'member'],
      ['3kaaaaaaaaa2f', 'did:plc:e', 'member'],
    ])
    expect(rows[0].valid_until).toBe('2025-02-01T00:00:00.000Z')
    // Ended now, and rewritten with a valid end.
    expect(rows[1].valid_until).not.toBe('whenever')
    expect(pds.calls.some((c) => c.op === 'putRecord' && c.rkey === '3kaaaaaaaaa2f')).toBe(true)
  })

  /** A membership award of `group` as listRecords returns it. */
  const listedAward = (rkey: string, did: string, extra: Record<string, unknown> = {}) => ({
    uri: `at://${group}/${BADGE_AWARD_COLLECTION}/${rkey}`,
    cid: 'bafyreigdmqpykrgxyaxtlafqpqhzrb7qy2rh75nldvfd4tucqmqqme5yje',
    value: {
      $type: BADGE_AWARD_COLLECTION,
      badge: { uri: membershipBadgeDefinitionUri(group), cid: 'x' },
      subject: { $type: DID_TYPE, did },
      validFrom: '2025-01-01T00:00:00.000Z',
      validUntil: '2025-02-01T00:00:00.000Z',
      createdAt: '2025-01-01T00:00:00.000Z',
      ...extra,
    },
  })

  it('keeps a few hundred bytes per record, however large the records it is sent', async () => {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    membershipBadgeLimits.adoptMaxPages = 1000
    const PAGES = 40
    const heap: number[] = []
    let page = 0
    pds.listRecordsOverride = async () => {
      gc()
      heap.push(process.memoryUsage().heapUsed)
      const p = page++
      if (p >= PAGES) return { records: [] }
      // A fresh 1 MB note on each page, as a parsed response would hold.
      const note = JSON.parse(JSON.stringify('n'.repeat(1_000_000))) as string
      const rkey = `3kaaaaaaaa${String(p).padStart(3, 'a')}`
      return { records: [listedAward(rkey, `did:plc:past${p}`, { note })], cursor: `c${p}` }
    }
    await importGroup(group)
    expect(page).toBe(PAGES + 1)
    // About 40 MB if the notes were kept.
    expect(heap[heap.length - 1] - heap[0]).toBeLessThan(10_000_000)
    expect(
      await groupDb
        .selectFrom('membership_awards')
        .select('rkey')
        .where('member_did', 'like', 'did:plc:past%')
        .execute(),
    ).toHaveLength(PAGES)
  })

  it('keeps nothing of the response a kept record was read from', async () => {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    membershipBadgeLimits.adoptMaxPages = 1000
    const PAGES = 40
    const heap: number[] = []
    let page = 0
    pds.listRecordsOverride = async () => {
      gc()
      heap.push(process.memoryUsage().heapUsed)
      const p = page++
      if (p >= PAGES) return { records: [] }
      // Every string field a substring of a fresh 1 MB string, which a kept
      // substring would keep alive.
      const did = `did:plc:past${String(p).padStart(20, 'x')}`
      const date = '2025-01-01T00:00:00.000Z'
      const big = `${did}${date}${'p'.repeat(1_000_000)}`
      const award = listedAward(
        `3kaaaaaaaa${String(p).padStart(3, 'a')}`,
        big.slice(0, did.length),
        {
          validFrom: big.slice(did.length, did.length + date.length),
          createdAt: big.slice(did.length, did.length + date.length),
        },
      )
      return { records: [award], cursor: `c${p}` }
    }
    await importGroup(group)
    expect(page).toBe(PAGES + 1)
    expect(heap[heap.length - 1] - heap[0]).toBeLessThan(10_000_000)
    expect(
      await groupDb
        .selectFrom('membership_awards')
        .select('rkey')
        .where('member_did', 'like', 'did:plc:past%')
        .execute(),
    ).toHaveLength(PAGES)
  })

  it('takes over only records at their canonical URI', async () => {
    const award = listedAward('3kaaaaaaaaaaa', 'did:plc:past1')
    pds.listRecordsOverride = async () => ({
      records: [
        { ...award, uri: `${award.uri}#/${'f'.repeat(8000)}` },
        { ...award, uri: award.uri.replace(group, 'evil.example') },
        { ...award, uri: `${award.uri}/extra` },
        { ...listedAward('3kaaaaaaaaaab', 'did:plc:past2') },
      ],
    })
    await importGroup(group)
    expect(
      (
        await groupDb
          .selectFrom('membership_awards')
          .select('rkey')
          .where('member_did', 'like', 'did:plc:past%')
          .execute()
      ).map((r) => r.rkey),
    ).toEqual(['3kaaaaaaaaaab'])
  })

  it('gives up once it has listed more records than its budget', async () => {
    membershipBadgeLimits.adoptMaxListed = 150
    let page = 0
    pds.listRecordsOverride = async (input) => ({
      records: Array.from({ length: 100 }, (_, i) => junk(input.repo, `r${page}x${i}`, 10)),
      cursor: `c${++page}`,
    })
    await importGroup(group)
    expect(listCalls()).toBe(2)
    expect(awardPuts()).toHaveLength(0)
    expect(warnings.some((w) => w.obj.reason === 'more than 150 award records in the repo')).toBe(
      true,
    )
  })

  it('gives up once the membership awards it keeps pass its byte budget', async () => {
    membershipBadgeLimits.adoptMaxRetainedBytes = 2000
    pds.listRecordsOverride = async () => ({
      records: Array.from({ length: 20 }, (_, i) =>
        listedAward(`3kaaaaaaaa${String(i).padStart(3, 'a')}`, `did:plc:past${i}`),
      ),
    })
    await importGroup(group)
    expect(awardPuts()).toHaveLength(0)
    const [gaveUp] = warnings.filter((w) => /gave up reading/.test(w.msg))
    expect(gaveUp.obj).toMatchObject({
      groupDid: group,
      reason: 'membership award records exceed 2000 bytes',
      hint: expect.stringContaining('docs/deployment.md') as unknown,
    })
  })

  it('counts the cursors it keeps against the same byte budget', async () => {
    membershipBadgeLimits.adoptMaxRetainedBytes = 2000
    // No membership award at all, only fresh 512-character cursors.
    let page = 0
    pds.listRecordsOverride = async (input) => ({
      records: [junk(input.repo, `3k${page}`)],
      cursor: String(++page).padStart(512, 'c'),
    })
    await importGroup(group)
    expect(listCalls()).toBe(4)
    const [gaveUp] = warnings.filter((w) => /gave up reading/.test(w.msg))
    expect(gaveUp.obj).toMatchObject({ reason: 'membership award records exceed 2000 bytes' })
  })

  it('an operator can mark the takeover done, and the next flush writes without listing', async () => {
    pds.listRecordsOverride = async (input) => ({
      records: [junk(input.repo, 'a', 10)],
      cursor: 'same',
    })
    await importGroup(group)
    expect(awardPuts()).toHaveLength(0)
    const listed = listCalls()

    // The documented escape hatch, run against the group's database.
    ctx.groupDbs
      .getRaw(group)
      .prepare(
        `INSERT INTO group_settings (id, membership_awards_adopted) VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET membership_awards_adopted = 1`,
      )
      .run()
    expect(await flushMembershipAwards(ctx, group)).toEqual({ written: 1, pending: 0 })
    expect(listCalls()).toBe(listed)
  })

  it('boot retry does not wait behind a group whose queue is busy', async () => {
    membershipBadgeLimits.bootRetryPauseMs = 0
    membershipBadgeLimits.bootRetryGroupBudgetMs = 150
    const busy = `did:plc:busy${seq}`
    const good = `did:plc:good${seq}`
    const dbs = new Map(
      await Promise.all([busy, good].map(async (did) => [did, await createTestGroupDb()] as const)),
    )
    const twoGroups = {
      ...ctx,
      groupDbs: {
        get: (did: string) => dbs.get(did)!.db,
        getRaw: (did: string) => dbs.get(did)!.raw,
      },
    } as unknown as AppContext
    for (let i = 0; i < 10; i++) await seedMember(dbs.get(busy)!.db, `did:plc:m${i}`, 'member')
    await seedMember(dbs.get(good)!.db, FOUNDER, 'owner')
    // The good group has an award left pending before the restart.
    pds.failing.add('putRecord')
    await updateMembershipAwards(twoGroups, good, { reconcile: [FOUNDER] })
    await membershipBadgeWorkIdle()
    pds.failing.delete('putRecord')

    // A membership change on the busy group starts a flush of 10 slow writes.
    pds.beforeWrite = async (_op, input) => {
      if (input.repo === busy && input.collection === BADGE_AWARD_COLLECTION) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    await updateMembershipAwards(twoGroups, busy, {
      reconcile: Array.from({ length: 10 }, (_, i) => `did:plc:m${i}`),
    })
    const started = Date.now()
    await retryPendingMembershipAwards(twoGroups, [busy, good])
    expect(Date.now() - started).toBeLessThan(600)
    expect(pds.list(BADGE_AWARD_COLLECTION, good)).toHaveLength(1)
    expect(warnings.some((w) => /boot retry skipped a group/.test(w.msg))).toBe(true)
    await membershipBadgeWorkIdle()
    expect(pds.list(BADGE_AWARD_COLLECTION, busy)).toHaveLength(10)
    for (const { db } of dbs.values()) await db.destroy()
  })

  it("a hostile group's boot retry is bounded and does not hold up the next group", async () => {
    membershipBadgeLimits.adoptMaxPages = 1000
    membershipBadgeLimits.bootRetryPauseMs = 0
    membershipBadgeLimits.bootRetryGroupBudgetMs = 80
    membershipBadgeLimits.adoptBackoffMs = 0
    membershipBadgeLimits.adoptRetryMs = 0
    const good = `did:plc:good${seq}`
    // Each group gets its own database here.
    const dbs = new Map(
      await Promise.all(
        [group, good].map(async (did) => [did, await createTestGroupDb()] as const),
      ),
    )
    const twoGroups = {
      ...ctx,
      groupDbs: {
        get: (did: string) => dbs.get(did)!.db,
        getRaw: (did: string) => dbs.get(did)!.raw,
        migrateGroup: async () => {},
        destroyGroup: async () => {},
        destroyAll: async () => {},
      },
    } as unknown as AppContext
    // Both groups have a pending owner award; only the hostile repo stalls.
    for (const did of [group, good]) {
      await seedMember(dbs.get(did)!.db, FOUNDER, 'owner')
      pds.failing.add('listRecords')
      await updateMembershipAwards(twoGroups, did, { reconcile: [FOUNDER] })
      await membershipBadgeWorkIdle()
      pds.failing.delete('listRecords')
    }

    let page = 0
    pds.listRecordsOverride = async (input) => {
      if (input.repo === good) return { records: [] }
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { records: [junk(input.repo, `r${page}`, 10)], cursor: `c${++page}` }
    }
    const started = Date.now()
    await retryPendingMembershipAwards(twoGroups, [group, good])
    expect(Date.now() - started).toBeLessThan(1000)
    expect(pds.list(BADGE_AWARD_COLLECTION, good)).toHaveLength(1)
    expect(pds.list(BADGE_AWARD_COLLECTION, group)).toHaveLength(0)
    for (const { db } of dbs.values()) await db.destroy()
  })
})
