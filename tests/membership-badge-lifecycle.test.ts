/**
 * Membership badge writes outside the request path: the background flush and
 * its failure handling, re-verifying the definition, taking over the award
 * records an earlier registration left in the repo, group.destroy, and the
 * boot-time retry.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import request from 'supertest'
import { FileMigrationProvider, Migrator, sql, type Kysely } from 'kysely'
import { createTestContext, createTestApp, mockAuth, seedMember } from './helpers/mock-server.js'
import { FakePds } from './helpers/fake-pds.js'
import memberAddHandler from '../src/api/member/add.js'
import memberRemoveHandler from '../src/api/member/remove.js'
import roleSetHandler from '../src/api/role/set.js'
import groupDestroyHandler from '../src/api/group/destroy.js'
import { finalizeGroup } from '../src/api/group/finalize.js'
import {
  BADGE_AWARD_COLLECTION,
  BADGE_DEFINITION_COLLECTION,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  buildDefinitionRecord,
  flushMembershipAwards,
  highestAwardRole,
  initMembershipBadges,
  membershipBadgeDefinitionUri,
  membershipBadgeLimits,
  membershipBadgeWorkIdle,
  openAwardRefs,
  plainTextName,
  retryPendingMembershipAwards,
  scheduleMembershipFlush,
  syncMembershipAwards,
  updateMembershipAwards,
} from '../src/badges/membership.js'
import { runOnQueue } from '../src/badges/flush.js'
import { PerGroupQueue } from '../src/per-group-queue.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const GROUP = 'did:plc:testgroup'
const OWNER = 'did:plc:owner1'
const ADMIN = 'did:plc:admin1'
const ALICE = 'did:plc:alice'
const BOB = 'did:plc:bob'
const CAROL = 'did:plc:carol'

const ADD = 'app.certified.group.member.add'
const REMOVE = 'app.certified.group.member.remove'
const ROLE_SET = 'app.certified.group.role.set'
const DESTROY = 'app.certified.group.destroy'

const DID_TYPE = 'app.certified.defs#did'
const defaults = { ...membershipBadgeLimits }

/** A promise the test resolves by hand, to hold a PDS write in flight. */
function gate() {
  let open!: () => void
  const closed = new Promise<void>((resolve) => (open = resolve))
  return { closed, open }
}

describe('membership badge lifecycle', () => {
  let ctx: AppContext
  let globalDb: Kysely<GlobalDatabase>
  let groupDb: Kysely<GroupDatabase>
  let pds: FakePds
  let warnings: Array<{ obj: unknown; msg: string }>

  const app = (did: string, group = GROUP) =>
    request(
      createTestApp({ ...ctx, authVerifier: mockAuth(did, group) }, (server, appCtx) => {
        memberAddHandler(server, appCtx)
        memberRemoveHandler(server, appCtx)
        roleSetHandler(server, appCtx)
        groupDestroyHandler(server, appCtx)
      }),
    )

  const awards = (repo = GROUP) => pds.list(BADGE_AWARD_COLLECTION, repo)
  const awardOf = (did: string, repo = GROUP) =>
    awards(repo).filter((a) => (a.value.subject as { did: string }).did === did)
  const awardPuts = () =>
    pds.calls.filter((c) => c.op === 'putRecord' && c.collection === BADGE_AWARD_COLLECTION)
  const definition = (repo = GROUP) =>
    pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, repo)!
  const rows = () => groupDb.selectFrom('membership_awards').selectAll().execute()

  beforeEach(async () => {
    pds = new FakePds()
    warnings = []
    const tc = await createTestContext({ pdsAgents: pds.pool() })
    ctx = {
      ...tc.ctx,
      logger: {
        ...tc.ctx.logger,
        warn: (obj: unknown, msg: string) => warnings.push({ obj, msg }),
      } as unknown as AppContext['logger'],
    }
    globalDb = tc.globalDb
    groupDb = tc.groupDb
    await seedMember(groupDb, OWNER, 'owner')
    await seedMember(groupDb, ADMIN, 'admin', OWNER)
  })

  afterEach(async () => {
    Object.assign(membershipBadgeLimits, defaults)
    await membershipBadgeWorkIdle()
    await groupDb.destroy()
    await globalDb.destroy()
  })

  describe('writes run in the background', () => {
    it('member.add returns before the award is written, and a slow PDS holds up no other call', async () => {
      const held = gate()
      pds.beforeWrite = async (_op, input) => {
        if (input.collection === BADGE_AWARD_COLLECTION) await held.closed
      }
      try {
        const first = await app(ADMIN)
          .post(`/xrpc/${ADD}`)
          .send({ memberDid: ALICE, role: 'member' })
        expect(first.status).toBe(200)
        expect(awards()).toHaveLength(0)

        // ALICE's write is still in flight; BOB's add and a role change answer anyway.
        const second = await app(ADMIN)
          .post(`/xrpc/${ADD}`)
          .send({ memberDid: BOB, role: 'member' })
        expect(second.status).toBe(200)
        const third = await app(OWNER)
          .post(`/xrpc/${ROLE_SET}`)
          .send({ memberDid: ALICE, role: 'admin' })
        expect(third.status).toBe(200)
      } finally {
        held.open()
      }
      await membershipBadgeWorkIdle()
      expect(awardOf(ALICE)[0].value.note).toBe('admin')
      expect(awardOf(BOB)).toHaveLength(1)
    })

    it('syncMembershipAwards (settings.set) returns what it queued without waiting for the writes', async () => {
      const held = gate()
      pds.beforeWrite = async (_op, input) => {
        if (input.collection === BADGE_AWARD_COLLECTION) await held.closed
      }
      await seedMember(groupDb, ALICE, 'member', OWNER)
      try {
        expect(await syncMembershipAwards(ctx, GROUP)).toEqual({ backfilled: 3, queued: 3 })
        expect(awards()).toHaveLength(0)
        // A membership call made during the backfill is not blocked by it.
        const res = await app(ADMIN).post(`/xrpc/${ADD}`).send({ memberDid: BOB, role: 'member' })
        expect(res.status).toBe(200)
      } finally {
        held.open()
      }
      await membershipBadgeWorkIdle()
      expect(awards()).toHaveLength(4)
    })

    it('a PDS call that does not answer in time is abandoned and its award left pending', async () => {
      membershipBadgeLimits.callTimeoutMs = 20
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await seedMember(groupDb, BOB, 'member', OWNER)
      pds.beforeWrite = (_op, input) =>
        input.collection === BADGE_AWARD_COLLECTION ? new Promise<void>(() => {}) : undefined

      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()

      // The first award write timed out and the flush stopped there.
      expect(awardPuts()).toHaveLength(1)
      expect(
        warnings.some((w) =>
          /did not answer within 20 ms/.test(
            String(w.obj && (w.obj as { err?: Error }).err?.message),
          ),
        ),
      ).toBe(true)

      pds.beforeWrite = undefined
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 4, pending: 0 })
    })

    it.each([
      ['a 5xx', () => 503],
      ['a 429', () => 429],
      ['a 401', () => 401],
    ])('stops the flush at %s and leaves the rest pending', async (_label, status) => {
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await seedMember(groupDb, BOB, 'member', OWNER)
      pds.failWhen = (op, input) =>
        op === 'putRecord' && input.collection === BADGE_AWARD_COLLECTION ? status() : false

      expect(await syncMembershipAwards(ctx, GROUP)).toEqual({ backfilled: 4, queued: 4 })
      await membershipBadgeWorkIdle()
      expect(awardPuts()).toHaveLength(1)
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 0, pending: 4 })
      expect(awardPuts()).toHaveLength(2)
    })

    it('stops the flush at a transport error (no status)', async () => {
      await seedMember(groupDb, ALICE, 'member', OWNER)
      pds.beforeWrite = (_op, input) => {
        if (input.collection === BADGE_AWARD_COLLECTION) throw new Error('socket hang up')
      }
      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      expect(awardPuts()).toHaveLength(1)
    })

    it('moves past a 4xx about one record and writes the others', async () => {
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await seedMember(groupDb, BOB, 'member', OWNER)
      pds.failWhen = (op, input) =>
        op === 'putRecord' && (input.record?.subject as { did?: string } | undefined)?.did === ALICE
          ? 400
          : false

      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      expect(awardPuts()).toHaveLength(4)
      expect(awards()).toHaveLength(3)
      expect(awardOf(ALICE)).toHaveLength(0)
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 0, pending: 1 })
    })

    it('a timed-out write that lands late cannot reopen an award ended since', async () => {
      membershipBadgeLimits.callTimeoutMs = 30
      let held = false
      pds.beforeWrite = async (_op, input) => {
        if (input.collection !== BADGE_AWARD_COLLECTION || held) return
        held = true
        // The PDS ignores the abort and commits this write after 150 ms.
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      await app(ADMIN).post(`/xrpc/${ADD}`).send({ memberDid: ALICE, role: 'member' })
      await membershipBadgeWorkIdle()
      await app(ADMIN).post(`/xrpc/${REMOVE}`).send({ memberDid: ALICE })
      await membershipBadgeWorkIdle()
      // The open award the service gave up on lands now — and is refused.
      await new Promise((resolve) => setTimeout(resolve, 200))
      const [award] = awardOf(ALICE)
      expect(award.value.validUntil).toBeDefined()
    })

    it('writes over a timed-out write that landed before the next one', async () => {
      membershipBadgeLimits.callTimeoutMs = 20
      let held = false
      pds.beforeWrite = async (_op, input) => {
        if (input.collection !== BADGE_AWARD_COLLECTION || held) return
        held = true
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      await app(ADMIN).post(`/xrpc/${ADD}`).send({ memberDid: ALICE, role: 'member' })
      await membershipBadgeWorkIdle()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(awardOf(ALICE)[0].value.validUntil).toBeUndefined()

      await app(ADMIN).post(`/xrpc/${REMOVE}`).send({ memberDid: ALICE })
      await membershipBadgeWorkIdle()
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 0, pending: 0 })
    })

    it('merges repeated syncs: 200 settings changes read the definition once', async () => {
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      const definitionReads = () =>
        pds.calls.filter(
          (c) => c.op === 'getRecord' && c.collection === BADGE_DEFINITION_COLLECTION,
        ).length
      const before = definitionReads()

      await Promise.all(Array.from({ length: 200 }, () => syncMembershipAwards(ctx, GROUP)))
      await membershipBadgeWorkIdle()
      expect(definitionReads() - before).toBeLessThanOrEqual(1)
      // And not again within the verification interval.
      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      expect(definitionReads() - before).toBeLessThanOrEqual(1)
    })

    it('re-reads each row before writing it: a row erased mid-flush is deleted, never re-published', async () => {
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await seedMember(groupDb, BOB, 'member', OWNER)
      await updateMembershipAwards(ctx, GROUP, { reconcile: [ALICE, BOB] })
      await membershipBadgeWorkIdle()
      // Both open awards get a pending change (role refresh)...
      await groupDb
        .updateTable('membership_awards')
        .set({ revision: sql`revision + 1` })
        .execute()
      const [bobRow] = await groupDb
        .selectFrom('membership_awards')
        .select('rkey')
        .where('member_did', '=', BOB)
        .execute()
      // ...and while the first of them is being written, BOB's history is erased.
      pds.beforeWrite = async (op, input) => {
        if (op !== 'putRecord' || input.collection !== BADGE_AWARD_COLLECTION) return
        pds.beforeWrite = undefined
        await groupDb
          .updateTable('membership_awards')
          .set({ erased: 1, revision: sql`revision + 1` })
          .where('member_did', '=', BOB)
          .execute()
      }
      const before = pds.calls.length
      await flushMembershipAwards(ctx, GROUP)

      const flushCalls = pds.calls.slice(before)
      expect(flushCalls.filter((c) => c.op === 'putRecord' && c.rkey === bobRow.rkey)).toHaveLength(
        0,
      )
      expect(
        flushCalls.filter((c) => c.op === 'deleteRecord' && c.rkey === bobRow.rkey),
      ).toHaveLength(1)
      expect(awardOf(BOB)).toHaveLength(0)
      expect(awardOf(ALICE)).toHaveLength(1)
    })
  })

  it('a long flush pauses at its time limit, lets queued work in, then carries on', async () => {
    membershipBadgeLimits.flushBudgetMs = 100
    const many = Array.from({ length: 10 }, (_, i) => `did:plc:slow${i}`)
    for (const did of many) await seedMember(groupDb, did, 'member', OWNER)
    pds.beforeWrite = async (_op, input) => {
      if (input.collection === BADGE_AWARD_COLLECTION) {
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
    }
    await updateMembershipAwards(ctx, GROUP, { reconcile: many })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Queued behind the flush: runs once it pauses, not after every write.
    const writtenWhenRun = await runOnQueue(GROUP, async () => awardPuts().length)
    expect(writtenWhenRun).toBeGreaterThan(0)
    expect(writtenWhenRun).toBeLessThan(many.length)
    await membershipBadgeWorkIdle()
    expect(awards()).toHaveLength(many.length)
    expect((await rows()).every((r) => r.synced_revision === r.revision)).toBe(true)
  })

  it('carries on after the last row it reached, so rows that keep failing cannot loop or starve the rest', async () => {
    membershipBadgeLimits.flushBudgetMs = 100
    const bad = Array.from({ length: 20 }, (_, i) => `did:plc:bad${String(i).padStart(2, '0')}`)
    for (const did of [...bad, 'did:plc:good']) await seedMember(groupDb, did, 'member', OWNER)
    const subjectOf = (input: { record?: Record<string, unknown> }) =>
      (input.record?.subject as { did?: string } | undefined)?.did ?? ''
    // Every write takes 10 ms; the bad rows' then fail with a 400 of their own.
    pds.beforeWrite = async (_op, input) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (subjectOf(input).startsWith('did:plc:bad')) {
        throw Object.assign(new Error('invalid record'), { status: 400, error: 'InvalidRecord' })
      }
    }
    // One trigger, rows opened in this order: every bad row before the good one.
    await updateMembershipAwards(ctx, GROUP, { reconcile: [...bad, 'did:plc:good'] })
    await membershipBadgeWorkIdle()

    const rkeyOf = new Map((await rows()).map((r) => [r.member_did, r.rkey]))
    const putsFor = (did: string) =>
      pds.calls.filter((c) => c.op === 'putRecord' && c.rkey === rkeyOf.get(did)).length
    expect(awardOf('did:plc:good')).toHaveLength(1)
    // One pass: each bad row tried once, however many times the flush paused.
    for (const did of bad) expect(putsFor(did)).toBe(1)

    // A fresh trigger tries the rows that failed last, after any other.
    await seedMember(groupDb, 'did:plc:late', 'member', OWNER)
    const before = pds.calls.length
    await updateMembershipAwards(ctx, GROUP, { reconcile: ['did:plc:late'] })
    await membershipBadgeWorkIdle()
    const order = pds.calls
      .slice(before)
      .filter((c) => c.op === 'putRecord' && c.collection === BADGE_AWARD_COLLECTION)
      .map((c) => c.rkey)
    const late = (await rows()).find((r) => r.member_did === 'did:plc:late')!.rkey
    expect(order[0]).toBe(late)
    expect(awardOf('did:plc:late')).toHaveLength(1)
  })

  it('keeps one flush going however many flushes pause during a long drain', async () => {
    membershipBadgeLimits.flushBudgetMs = 15
    const many = Array.from({ length: 100 }, (_, i) => `did:plc:chain${i}`)
    for (const did of many) await seedMember(groupDb, did, 'member', OWNER)
    pds.beforeWrite = () => new Promise((resolve) => setTimeout(resolve, 4))
    // The most badge jobs queued or running at once.
    let queued = 0
    let most = 0
    const run = Object.getOwnPropertyDescriptor(PerGroupQueue.prototype, 'run')!
      .value as PerGroupQueue['run']
    const spy = vi.spyOn(PerGroupQueue.prototype, 'run').mockImplementation(function (
      this: PerGroupQueue,
      groupDid,
      fn,
    ) {
      most = Math.max(most, ++queued)
      return run.call(this, groupDid, fn).finally(() => queued--)
    })
    try {
      await updateMembershipAwards(ctx, GROUP, { reconcile: many })
      // A change every 20 ms while it drains: each schedules a flush from the
      // top, which pauses in turn. Each pause queues one job to carry on; only
      // the latest flush's carries on, the others stop at once.
      for (const did of many.slice(0, 25)) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        await updateMembershipAwards(ctx, GROUP, { reconcile: [did] })
      }
      await membershipBadgeWorkIdle()
    } finally {
      spy.mockRestore()
    }
    expect(awards()).toHaveLength(many.length)
    expect(awardPuts()).toHaveLength(many.length)
    expect(most).toBeLessThanOrEqual(4)
  })

  it('a newer flush that stops early leaves an older paused flush to carry on', async () => {
    membershipBadgeLimits.flushBudgetMs = 15
    const many = Array.from({ length: 60 }, (_, i) => `did:plc:blip${i}`)
    for (const did of many) await seedMember(groupDb, did, 'member', OWNER)
    pds.beforeWrite = () => new Promise((resolve) => setTimeout(resolve, 4))
    let paused = false
    const watched = {
      ...ctx,
      logger: {
        ...ctx.logger,
        info: (_obj: unknown, msg: string) => (paused ||= /paused/.test(msg)),
      } as unknown as AppContext['logger'],
    }
    // One failed request, right after the first flush paused: the PDS is
    // down for a moment, and the flush that meets it stops.
    let blips = 0
    pds.failWhen = (op) => op === 'putRecord' && paused && blips++ === 0
    await updateMembershipAwards(watched, GROUP, { reconcile: many })
    await new Promise((resolve) => setTimeout(resolve, 5))
    // A member joins meanwhile: a second flush from the top.
    await seedMember(groupDb, CAROL, 'member', OWNER)
    await updateMembershipAwards(watched, GROUP, { reconcile: [CAROL] })
    await membershipBadgeWorkIdle()
    expect(blips).toBeGreaterThan(0)
    // At most the row only the stopped flush had on its list is left.
    expect((await rows()).filter((r) => r.synced_revision !== r.revision).length).toBeLessThan(2)
  })

  it('a boot retry that overtakes a paused flush, then runs out of time, leaves nothing pending', async () => {
    membershipBadgeLimits.flushBudgetMs = 50
    membershipBadgeLimits.bootRetryGroupBudgetMs = 80
    membershipBadgeLimits.bootRetryPauseMs = 0
    const many = Array.from({ length: 60 }, (_, i) => `did:plc:boot${i}`)
    for (const did of many) await seedMember(groupDb, did, 'member', OWNER)
    pds.beforeWrite = () => new Promise((resolve) => setTimeout(resolve, 10))
    await updateMembershipAwards(ctx, GROUP, { reconcile: many })
    await new Promise((resolve) => setTimeout(resolve, 2))
    // The boot pass reaches the group while that flush runs; its own flush is
    // cut off at its deadline, mid-write.
    await retryPendingMembershipAwards(ctx, [GROUP])
    await membershipBadgeWorkIdle()
    expect((await rows()).filter((r) => r.synced_revision !== r.revision)).toEqual([])
    expect(awards()).toHaveLength((await rows()).length)
  })

  it('a boot retry cut off while writing the definition hands its rows on', async () => {
    for (const did of [ALICE, BOB]) await seedMember(groupDb, did, 'member', OWNER)
    // The definition write failed before the restart: rows pending, no definition.
    pds.failWhen = (op, input) =>
      op === 'putRecord' && input.collection === BADGE_DEFINITION_COLLECTION
    await updateMembershipAwards(ctx, GROUP, { reconcile: [OWNER, ALICE, BOB] })
    await membershipBadgeWorkIdle()
    expect((await rows()).filter((r) => r.synced_revision === null)).toHaveLength(3)
    pds.failWhen = undefined
    membershipBadgeLimits.bootRetryGroupBudgetMs = 50
    membershipBadgeLimits.bootRetryPauseMs = 0
    // The definition write outlasts the boot retry's budget.
    let slow = true
    pds.beforeWrite = async (_op, input) => {
      if (slow && input.collection === BADGE_DEFINITION_COLLECTION) {
        slow = false
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
    await retryPendingMembershipAwards(ctx, [GROUP])
    await membershipBadgeWorkIdle()
    expect((await rows()).filter((r) => r.synced_revision !== r.revision)).toEqual([])
  })

  it('skips a row that is gone by the time the flush reaches it', async () => {
    await seedMember(groupDb, ALICE, 'member', OWNER)
    await seedMember(groupDb, BOB, 'member', OWNER)
    pds.beforeWrite = async (op, input) => {
      if (op !== 'putRecord' || input.collection !== BADGE_AWARD_COLLECTION) return
      pds.beforeWrite = undefined
      await groupDb.deleteFrom('membership_awards').where('member_did', '=', BOB).execute()
    }
    await updateMembershipAwards(ctx, GROUP, { reconcile: [ALICE, BOB] })
    await membershipBadgeWorkIdle()
    expect(awardOf(ALICE)).toHaveLength(1)
    expect(awardOf(BOB)).toHaveLength(0)
  })

  describe('the definition', () => {
    it('is overwritten unless its issuers are exactly the group', async () => {
      for (const allowedIssuers of [
        [{ $type: DID_TYPE, did: 'did:plc:mallory' }],
        [
          { $type: DID_TYPE, did: GROUP },
          { $type: DID_TYPE, did: 'did:plc:mallory' },
        ],
        undefined,
      ]) {
        pds.records.clear()
        await groupDb.deleteFrom('group_settings').execute()
        await groupDb.deleteFrom('membership_awards').execute()
        const planted = { ...buildDefinitionRecord(GROUP, 'Planted', '2025-01-01T00:00:00.000Z') }
        if (allowedIssuers) planted.allowedIssuers = allowedIssuers
        else delete (planted as Partial<typeof planted>).allowedIssuers
        pds.put(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, planted)

        await updateMembershipAwards(ctx, GROUP, { reconcile: [ADMIN] })
        await membershipBadgeWorkIdle()

        expect(definition().value.allowedIssuers).toEqual([{ $type: DID_TYPE, did: GROUP }])
        expect((awardOf(ADMIN)[0].value.badge as { cid: string }).cid).toBe(definition().cid)
      }
    })

    it('is read once, when no CID is cached; flushes after that never read it', async () => {
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await seedMember(groupDb, BOB, 'member', OWNER)
      const definitionReads = () =>
        pds.calls.filter(
          (c) => c.op === 'getRecord' && c.collection === BADGE_DEFINITION_COLLECTION,
        ).length

      await updateMembershipAwards(ctx, GROUP, { reconcile: [OWNER, ADMIN, ALICE] })
      await membershipBadgeWorkIdle()
      expect(awards()).toHaveLength(3)
      expect(definitionReads()).toBe(1)

      await updateMembershipAwards(ctx, GROUP, { reconcile: [BOB] })
      await membershipBadgeWorkIdle()
      await app(ADMIN).post(`/xrpc/${REMOVE}`).send({ memberDid: ALICE })
      await membershipBadgeWorkIdle()
      expect(awardOf(BOB)).toHaveLength(1)
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
      expect(definitionReads()).toBe(1)
    })

    it('is re-verified by a sync: a replaced definition is rewritten and every award re-cites it', async () => {
      membershipBadgeLimits.definitionVerifyIntervalMs = 0
      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      const original = definition()

      // Someone with the group's credentials replaces it out of band.
      pds.put(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, {
        ...original.value,
        allowedIssuers: [{ $type: DID_TYPE, did: 'did:plc:mallory' }],
      })

      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      const current = definition()
      expect(current.value.allowedIssuers).toEqual([{ $type: DID_TYPE, did: GROUP }])
      for (const award of awards()) {
        expect((award.value.badge as { cid: string }).cid).toBe(current.cid)
      }
    })

    it('a sync adopts a changed but canonical definition and rewrites the awards to its CID', async () => {
      membershipBadgeLimits.definitionVerifyIntervalMs = 0
      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      const original = definition()
      const newCid = pds.put(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, {
        ...original.value,
        description: 'Member of the renamed group.',
      })
      expect(newCid).not.toBe(original.cid)

      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      expect(definition().cid).toBe(newCid)
      expect(awards()).toHaveLength(2)
      for (const award of awards()) {
        expect((award.value.badge as { cid: string }).cid).toBe(newCid)
      }
      expect(warnings.some((w) => /definition changed/.test(w.msg))).toBe(true)
    })

    it('a sync whose definition check fails writes nothing and leaves the awards pending', async () => {
      membershipBadgeLimits.definitionVerifyIntervalMs = 0
      await syncMembershipAwards(ctx, GROUP)
      await membershipBadgeWorkIdle()
      await seedMember(groupDb, ALICE, 'member', OWNER)
      pds.failing.add('getRecord')
      expect(await syncMembershipAwards(ctx, GROUP)).toEqual({ backfilled: 1, queued: 1 })
      await membershipBadgeWorkIdle()
      expect(awardOf(ALICE)).toHaveLength(0)
      expect(warnings.some((w) => /could not verify the badge definition/.test(w.msg))).toBe(true)
    })

    it('plainTextName strips controls and bidi marks, collapses whitespace and caps the length', () => {
      expect(plainTextName('  Acme \t Collective  ')).toBe('Acme Collective')
      expect(plainTextName('‮‏\n')).toBe('')
      expect(plainTextName('a'.repeat(100))).toBe('a'.repeat(100))
      expect(plainTextName('😀'.repeat(150))).toBe(`${'😀'.repeat(99)}…`)
    })
  })

  it('a group that predates badges, where apps wrote award records, gets awards without listing them', async () => {
    // Endorsement awards written through the repo endpoints: more than a
    // takeover may list.
    membershipBadgeLimits.adoptMaxListed = 3
    for (let i = 0; i < 4; i++) {
      pds.put(BADGE_AWARD_COLLECTION, `3kendorse000${i}`, {
        $type: BADGE_AWARD_COLLECTION,
        badge: { uri: `at://${GROUP}/app.certified.badge.definition/3kendorsedef0`, cid: 'x' },
        subject: { $type: DID_TYPE, did: ALICE },
        createdAt: '2025-01-01T00:00:00.000Z',
      })
    }
    // The group as it was before migration 006, with its authorship rows.
    const migrator = new Migrator({
      db: groupDb,
      provider: new FileMigrationProvider({
        fs,
        path: { join },
        migrationFolder: join(
          dirname(fileURLToPath(import.meta.url)),
          '../src/db/migrations/group',
        ),
      }),
    })
    expect((await migrator.migrateTo('005_pending_ownership_transfer')).error).toBeUndefined()
    await groupDb
      .insertInto('group_record_authors')
      .values({
        record_uri: `at://${GROUP}/${BADGE_AWARD_COLLECTION}/3kendorse0000`,
        author_did: ADMIN,
        collection: BADGE_AWARD_COLLECTION,
      })
      .execute()
    expect((await migrator.migrateToLatest()).error).toBeUndefined()

    await seedMember(groupDb, ALICE, 'member', OWNER)
    await updateMembershipAwards(ctx, GROUP, { reconcile: [ALICE] })
    await membershipBadgeWorkIdle()
    expect(pds.calls.filter((c) => c.op === 'listRecords')).toEqual([])
    expect(awardPuts()).toHaveLength(1)
    expect(awardOf(ALICE).filter((a) => a.rkey.startsWith('3kendorse'))).toHaveLength(4)
  })

  describe('re-import: award records an earlier registration left behind', () => {
    const NEW_GROUP = 'did:plc:reimported'
    const FOUNDER = 'did:plc:founder'
    const GONE = 'did:plc:gone'
    const FORMER = 'did:plc:former'
    const defUri = membershipBadgeDefinitionUri(NEW_GROUP)
    let defCid: string

    const finalize = async () => {
      await finalizeGroup(ctx, {
        groupDid: NEW_GROUP,
        pdsUrl: 'https://pds.example.com',
        appPassword: 'app-pass',
        ownerDid: FOUNDER,
        recoveryKeyMaterial: null,
        action: 'group.import',
        handle: 'reimported.pds.example.com',
      })
      await membershipBadgeWorkIdle()
    }

    const seedAward = (
      rkey: string,
      subject: string,
      fields: Record<string, unknown> = {},
      badge: { uri: string; cid: string } = { uri: defUri, cid: defCid },
    ) =>
      pds.put(
        BADGE_AWARD_COLLECTION,
        rkey,
        {
          $type: BADGE_AWARD_COLLECTION,
          badge,
          subject: { $type: DID_TYPE, did: subject },
          validFrom: '2025-01-01T00:00:00.000Z',
          createdAt: '2025-01-01T00:00:00.000Z',
          ...fields,
        },
        NEW_GROUP,
      )

    beforeEach(() => {
      defCid = pds.put(
        BADGE_DEFINITION_COLLECTION,
        MEMBERSHIP_BADGE_DEFINITION_RKEY,
        buildDefinitionRecord(NEW_GROUP, 'Old Name', '2025-01-01T00:00:00.000Z'),
        NEW_GROUP,
      )
    })

    it('a registered group is a new account: nothing to take over, so its repo is never listed', async () => {
      seedAward('3kaaaaaaaaa2a', FOUNDER, { note: 'owner' })
      await finalizeGroup(ctx, {
        groupDid: NEW_GROUP,
        pdsUrl: 'https://pds.example.com',
        appPassword: 'app-pass',
        ownerDid: FOUNDER,
        recoveryKeyMaterial: null,
        action: 'group.register',
        handle: 'reimported.pds.example.com',
      })
      await membershipBadgeWorkIdle()
      expect(pds.calls.filter((c) => c.op === 'listRecords')).toEqual([])
      expect(awardPuts()).toHaveLength(1)
    })

    it("adopts the owner's open award instead of opening a duplicate, and ends stale ones", async () => {
      seedAward('3kaaaaaaaaa2a', FOUNDER, { note: 'owner', createdAt: '2025-03-01T00:00:00.000Z' })
      seedAward('3kaaaaaaaaa2b', FOUNDER, { note: 'owner', createdAt: '2025-01-01T00:00:00.000Z' })
      seedAward('3kaaaaaaaaa2c', GONE)
      const formerCid = seedAward('3kaaaaaaaaa2d', FORMER, {
        validUntil: '2025-02-01T00:00:00.000Z',
      })
      const endorsementCid = seedAward(
        '3kaaaaaaaaa2e',
        GONE,
        {},
        {
          uri: 'at://did:plc:someapp/app.certified.badge.definition/3kbbbbbbbbb2a',
          cid: defCid,
        },
      )

      await finalize()

      // No new award record: the five seeded ones are all there is.
      expect(awards(NEW_GROUP)).toHaveLength(5)
      const founderOpen = awardOf(FOUNDER, NEW_GROUP).filter((a) => !a.value.validUntil)
      expect(founderOpen).toHaveLength(1)
      expect(founderOpen[0].rkey).toBe('3kaaaaaaaaa2a')
      expect(founderOpen[0].value.note).toBe('owner')
      // The older duplicate and the non-member's award are ended.
      expect(
        pds.get(BADGE_AWARD_COLLECTION, '3kaaaaaaaaa2b', NEW_GROUP)!.value.validUntil,
      ).toBeDefined()
      expect(
        pds.get(BADGE_AWARD_COLLECTION, '3kaaaaaaaaa2c', NEW_GROUP)!.value.validUntil,
      ).toBeDefined()
      // Ended history and other badges are left exactly as they were.
      expect(pds.get(BADGE_AWARD_COLLECTION, '3kaaaaaaaaa2d', NEW_GROUP)!.cid).toBe(formerCid)
      expect(pds.get(BADGE_AWARD_COLLECTION, '3kaaaaaaaaa2e', NEW_GROUP)!.cid).toBe(endorsementCid)

      // Tracked: the former member's history can be erased, the endorsement is not ours.
      const tracked = await rows()
      expect(tracked.map((r) => r.rkey).sort()).toEqual([
        '3kaaaaaaaaa2a',
        '3kaaaaaaaaa2b',
        '3kaaaaaaaaa2c',
        '3kaaaaaaaaa2d',
      ])
      expect(tracked.find((r) => r.rkey === '3kaaaaaaaaa2d')).toMatchObject({
        member_did: FORMER,
        valid_until: '2025-02-01T00:00:00.000Z',
        synced_revision: 1,
        revision: 1,
      })
    })

    it('applies an eraseHistory made before the takeover to the records it then finds', async () => {
      membershipBadgeLimits.adoptRetryMs = 0
      seedAward('3kaaaaaaaaa3a', GONE, { validUntil: '2025-06-01T00:00:00.000Z' })
      seedAward('3kaaaaaaaaa3b', GONE)
      seedAward('3kaaaaaaaaa3c', FORMER, { validUntil: '2025-06-01T00:00:00.000Z' })
      pds.failing.add('listRecords')
      await finalize()
      await seedMember(groupDb, GONE, 'member', FOUNDER)
      await updateMembershipAwards(ctx, NEW_GROUP, { reconcile: [GONE] })
      await membershipBadgeWorkIdle()
      // Removed with eraseHistory while the repo still cannot be read.
      await groupDb.deleteFrom('group_members').where('member_did', '=', GONE).execute()
      await updateMembershipAwards(ctx, NEW_GROUP, { erase: [GONE] })
      await membershipBadgeWorkIdle()

      pds.failing.delete('listRecords')
      await flushMembershipAwards(ctx, NEW_GROUP)
      expect(awardOf(GONE, NEW_GROUP)).toEqual([])
      expect((await rows()).filter((r) => r.member_did === GONE)).toEqual([])
      // Someone else's history is untouched.
      expect(awardOf(FORMER, NEW_GROUP)).toHaveLength(1)
    })

    it('reads the repo once, before the first award write, and pages through it', async () => {
      for (let i = 0; i < 120; i++) {
        seedAward(`3kccccccc${String(i).padStart(4, 'a')}`, `did:plc:past${i}`, {
          validUntil: '2025-02-01T00:00:00.000Z',
        })
      }
      await finalize()
      expect(pds.calls.filter((c) => c.op === 'listRecords')).toHaveLength(3)
      expect(await rows()).toHaveLength(121)

      await updateMembershipAwards(ctx, NEW_GROUP, { reconcile: [ADMIN] })
      await membershipBadgeWorkIdle()
      expect(pds.calls.filter((c) => c.op === 'listRecords')).toHaveLength(3)
    })

    it('never takes over records a member wrote: a forged definition is replaced, forged awards deleted', async () => {
      const MALLORY = 'did:plc:mallory'
      await seedMember(groupDb, MALLORY, 'member', OWNER)
      const author = (collection: string, rkey: string) =>
        groupDb
          .insertInto('group_record_authors')
          .values({
            record_uri: `at://${NEW_GROUP}/${collection}/${rkey}`,
            author_did: MALLORY,
            collection,
          })
          .execute()
      // Written through the repo endpoints before they refused membership badges.
      defCid = pds.put(
        BADGE_DEFINITION_COLLECTION,
        MEMBERSHIP_BADGE_DEFINITION_RKEY,
        {
          ...buildDefinitionRecord(NEW_GROUP, 'x', '2025-01-01T00:00:00.000Z'),
          title: 'Founding board member',
        },
        NEW_GROUP,
      )
      await author(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY)
      seedAward('3kaaaaaaaaa2a', MALLORY, { note: 'owner' })
      seedAward('3kaaaaaaaaa2b', CAROL)
      seedAward('3kaaaaaaaaa2c', 'did:plc:ghost', { validUntil: '2025-02-01T00:00:00.000Z' })
      for (const rkey of ['3kaaaaaaaaa2a', '3kaaaaaaaaa2b', '3kaaaaaaaaa2c']) {
        await author(BADGE_AWARD_COLLECTION, rkey)
      }
      // A record the service itself left behind is still taken over.
      seedAward('3kaaaaaaaaa2d', FOUNDER, { note: 'owner' })

      await finalize()

      expect(definition(NEW_GROUP).value.title).toBe('Group member')
      expect(awards(NEW_GROUP).map((a) => a.rkey)).toEqual(['3kaaaaaaaaa2d'])
      expect((await rows()).map((r) => [r.rkey, r.member_did])).toEqual([
        ['3kaaaaaaaaa2d', FOUNDER],
      ])
      expect(await groupDb.selectFrom('group_record_authors').selectAll().execute()).toEqual([])
      expect(warnings.some((w) => /awards that members wrote/.test(w.msg))).toBe(true)
    })

    it('writes no award while the repo cannot be read, then retries by itself and catches up', async () => {
      membershipBadgeLimits.adoptRetryMs = 100
      seedAward('3kaaaaaaaaa2a', FOUNDER, { note: 'owner' })
      pds.failing.add('listRecords')
      await finalize()
      expect(awardPuts()).toHaveLength(0)
      const [failed] = warnings.filter((w) => /could not read existing award records/.test(w.msg))
      expect(failed.obj).toMatchObject({ groupDid: NEW_GROUP })
      const { retryInMs } = failed.obj as { retryInMs: number }
      // Jittered: half to one and a half times adoptRetryMs.
      expect(retryInMs).toBeGreaterThanOrEqual(50)
      expect(retryInMs).toBeLessThanOrEqual(150)

      // Not listed again during the back-off, even once the PDS is back...
      pds.failing.delete('listRecords')
      const lists = () => pds.calls.filter((c) => c.op === 'listRecords').length
      const listedSoFar = lists()
      expect(await flushMembershipAwards(ctx, NEW_GROUP)).toEqual({ written: 0, pending: 1 })
      expect(lists()).toBe(listedSoFar)

      // ...and with nothing else happening, the takeover runs again once it ends.
      await vi.waitFor(() => expect(awardPuts()).toHaveLength(1), { timeout: 2000, interval: 10 })
      await membershipBadgeWorkIdle()
      expect(lists()).toBeGreaterThan(listedSoFar)
      // The seeded award was taken over, not duplicated.
      expect(awardOf(FOUNDER, NEW_GROUP).map((a) => a.rkey)).toEqual(['3kaaaaaaaaa2a'])
    })
  })

  describe('former members', () => {
    const remove = async (by: string, memberDid: string, eraseHistory?: boolean) => {
      const res = await app(by)
        .post(`/xrpc/${REMOVE}`)
        .send({ memberDid, ...(eraseHistory !== undefined ? { eraseHistory } : {}) })
      await membershipBadgeWorkIdle()
      return res
    }

    beforeEach(async () => {
      await seedMember(groupDb, CAROL, 'member', OWNER)
      await app(ADMIN).post(`/xrpc/${ADD}`).send({ memberDid: ALICE, role: 'member' })
      await membershipBadgeWorkIdle()
      expect((await remove(ADMIN, ALICE)).status).toBe(200)
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
    })

    it('an admin can erase the history of someone who already left', async () => {
      const res = await remove(ADMIN, ALICE, true)
      expect(res.status).toBe(200)
      expect(awardOf(ALICE)).toHaveLength(0)
      expect(await rows()).toHaveLength(0)
      const audit = await groupDb
        .selectFrom('group_audit_log')
        .select(['actor_did', 'result', 'detail'])
        .where('action', '=', 'member.remove')
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow()
      expect(audit).toMatchObject({ actor_did: ADMIN, result: 'permitted' })
      expect(JSON.parse(audit.detail!)).toEqual({
        memberDid: ALICE,
        eraseHistory: true,
        formerMember: true,
      })
    })

    it('without eraseHistory, or with nothing to erase, a non-member is still MemberNotFound', async () => {
      expect((await remove(ADMIN, ALICE)).body.error).toBe('MemberNotFound')
      const none = await remove(ADMIN, BOB, true)
      expect(none.status).toBe(404)
      expect(none.body.error).toBe('MemberNotFound')
      await remove(ADMIN, ALICE, true)
      expect((await remove(ADMIN, ALICE, true)).status).toBe(404)
    })

    it('highestAwardRole: the highest role over unerased rows, an unknown role as member', async () => {
      const row = (rkey: string, did: string, role: string, erased = 0) =>
        groupDb
          .insertInto('membership_awards')
          .values({
            rkey,
            member_did: did,
            role,
            valid_from: '2025-01-01T00:00:00.000Z',
            valid_until: '2025-02-01T00:00:00.000Z',
            created_at: '2025-01-01T00:00:00.000Z',
            revision: 1,
            synced_revision: 1,
            erased,
          })
          .execute()
      await row('3kaaaaaaaaa2a', 'did:plc:x', 'admin')
      await row('3kaaaaaaaaa2b', 'did:plc:x', 'member')
      await row('3kaaaaaaaaa2c', 'did:plc:x', 'owner', 1)
      await row('3kaaaaaaaaa2d', 'did:plc:y', 'something-else')
      expect(await highestAwardRole(groupDb, 'did:plc:x')).toBe('admin')
      expect(await highestAwardRole(groupDb, 'did:plc:y')).toBe('member')
      expect(await highestAwardRole(groupDb, 'did:plc:none')).toBeNull()
      expect(await openAwardRefs(groupDb, GROUP, [])).toEqual(new Map())
    })

    it('an admin cannot erase the history of a former admin; the owner can', async () => {
      await seedMember(groupDb, BOB, 'admin', OWNER)
      await updateMembershipAwards(ctx, GROUP, { reconcile: [BOB] })
      await membershipBadgeWorkIdle()
      // BOB leaves on their own and keeps their history.
      expect((await remove(BOB, BOB)).status).toBe(200)

      const byAdmin = await remove(ADMIN, BOB, true)
      expect(byAdmin.status).toBe(403)
      expect(awardOf(BOB)).toHaveLength(1)
      const denial = await groupDb
        .selectFrom('group_audit_log')
        .select(['actor_did', 'detail'])
        .where('action', '=', 'member.remove')
        .where('result', '=', 'denied')
        .executeTakeFirstOrThrow()
      expect(denial.actor_did).toBe(ADMIN)
      expect(JSON.parse(denial.detail!)).toMatchObject({
        memberDid: BOB,
        eraseHistory: true,
        formerMember: true,
      })

      expect((await remove(OWNER, BOB, true)).status).toBe(200)
      expect(awardOf(BOB)).toHaveLength(0)
    })

    it('a former member cannot erase their own history, nor can a plain member erase it', async () => {
      const self = await remove(ALICE, ALICE, true)
      expect(self.status).toBe(403)
      const plain = await remove(CAROL, ALICE, true)
      expect(plain.status).toBe(403)
      expect(awardOf(ALICE)).toHaveLength(1)
    })
  })

  describe('group.destroy', () => {
    let doomed: string
    let seq = 0

    const seedGroupRow = (did: string) =>
      globalDb
        .insertInto('groups')
        .values({
          did,
          pds_url: 'https://pds.example.com',
          encrypted_app_password: 'enc',
          encrypted_recovery_key: null,
        })
        .execute()

    beforeEach(async () => {
      doomed = `did:plc:doomed${seq++}`
      await seedGroupRow(doomed)
      await seedMember(groupDb, ALICE, 'member', OWNER)
      await seedMember(groupDb, BOB, 'member', OWNER)
      await updateMembershipAwards(ctx, doomed, { reconcile: [ALICE, OWNER] })
      await membershipBadgeWorkIdle()
      // BOB's award never reaches the PDS.
      pds.failing.add('putRecord')
      await updateMembershipAwards(ctx, doomed, { reconcile: [BOB] })
      await membershipBadgeWorkIdle()
      pds.failing.clear()
    })

    it('ends every published award before the group is dropped', async () => {
      const res = await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(200)
      expect(awardOf(ALICE, doomed)[0].value.validUntil).toBeDefined()
      expect(awardOf(OWNER, doomed)[0].value.validUntil).toBeDefined()
      // An award that was never published is not published now.
      expect(awardOf(BOB, doomed)).toHaveLength(0)
      expect(
        await globalDb.selectFrom('groups').select('did').where('did', '=', doomed).execute(),
      ).toHaveLength(0)
    })

    it('still destroys the group when the PDS is down, and logs what it left', async () => {
      pds.failing.add('putRecord')
      const res = await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(200)
      expect(awardOf(ALICE, doomed)[0].value.validUntil).toBeUndefined()
      expect(warnings.some((w) => /destroyed with award writes still pending/.test(w.msg))).toBe(
        true,
      )
    })

    it('gives up when its time budget is spent', async () => {
      membershipBadgeLimits.destroyBudgetMs = 0
      const res = await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(200)
      expect(awardOf(ALICE, doomed)[0].value.validUntil).toBeUndefined()
    })

    it('drops badge work for the destroyed group until it is registered again', async () => {
      await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      const calls = pds.calls.length
      await updateMembershipAwards(ctx, doomed, { reconcile: [CAROL] })
      await seedMember(groupDb, CAROL, 'member', OWNER)
      await updateMembershipAwards(ctx, doomed, { reconcile: [CAROL] })
      await membershipBadgeWorkIdle()
      expect(pds.calls.length).toBe(calls)

      await initMembershipBadges(ctx, doomed, OWNER, 'doomed.pds.example.com', 'import')
      await membershipBadgeWorkIdle()
      expect(awardOf(CAROL, doomed)).toHaveLength(1)
    })

    it('ends an award whose write was in flight when the destroy began, and publishes no more', async () => {
      await seedMember(groupDb, CAROL, 'member', OWNER)
      const reached = gate()
      const held = gate()
      let inFlight: string | undefined
      pds.beforeWrite = async (_op, input) => {
        if (input.collection !== BADGE_AWARD_COLLECTION) return
        inFlight ??= input.rkey
        reached.open()
        await held.closed
      }
      // The flush is writing BOB's award (the oldest pending) when the owner
      // destroys the group; CAROL's comes after it.
      await updateMembershipAwards(ctx, doomed, { reconcile: [CAROL] })
      await reached.closed
      const destroying = app(OWNER, doomed)
        .post(`/xrpc/${DESTROY}`)
        .then((r) => r)
      await new Promise((resolve) => setTimeout(resolve, 20))
      pds.beforeWrite = undefined
      held.open()
      expect((await destroying).status).toBe(200)
      await membershipBadgeWorkIdle()
      const [bob] = awardOf(BOB, doomed)
      expect(bob.rkey).toBe(inFlight)
      expect(bob.value.validUntil).toBeDefined()
      expect(awardOf(CAROL, doomed)).toEqual([])
      expect(awards(doomed).filter((a) => !a.value.validUntil)).toEqual([])
    })

    it('publishes nothing for a member added while the destroy is ending awards', async () => {
      const held = gate()
      pds.beforeWrite = async (_op, input) => {
        if (input.collection !== BADGE_AWARD_COLLECTION) return
        pds.beforeWrite = undefined
        await held.closed
      }
      const destroying = app(OWNER, doomed)
        .post(`/xrpc/${DESTROY}`)
        .then((r) => r)
      await new Promise((resolve) => setTimeout(resolve, 20))
      // The destroy is holding at its first award write.
      const added = await app(ADMIN, doomed)
        .post(`/xrpc/${ADD}`)
        .send({ memberDid: CAROL, role: 'member' })
      expect(added.status).toBe(200)
      held.open()
      expect((await destroying).status).toBe(200)
      await membershipBadgeWorkIdle()
      expect(awardOf(CAROL, doomed)).toHaveLength(0)
      expect(awards(doomed).filter((a) => !a.value.validUntil)).toHaveLength(0)
    })

    it('publishes no award for a group destroyed before its registration writes ran', async () => {
      const fresh = `did:plc:fresh${seq++}`
      const held = gate()
      pds.beforeWrite = async () => {
        await held.closed
      }
      await finalizeGroup(ctx, {
        groupDid: fresh,
        pdsUrl: 'https://pds.example.com',
        appPassword: 'x',
        ownerDid: 'did:plc:founder',
        recoveryKeyMaterial: null,
        action: 'group.register',
        handle: 'fresh.example.com',
      })
      const destroying = request(
        createTestApp(
          { ...ctx, authVerifier: mockAuth('did:plc:founder', fresh) },
          groupDestroyHandler,
        ),
      )
        .post(`/xrpc/${DESTROY}`)
        .then((r) => r)
      await new Promise((resolve) => setTimeout(resolve, 20))
      pds.beforeWrite = undefined
      held.open()
      expect((await destroying).status).toBe(200)
      await membershipBadgeWorkIdle()
      // The registration's flush stood aside for the destroy.
      expect(awardOf('did:plc:founder', fresh)).toEqual([])
    })

    it('a destroy that fails reopens the awards it ended, and the group carries on', async () => {
      const failingGlobal = new Proxy(globalDb, {
        get(target, key) {
          if (key === 'transaction') {
            return () => ({
              execute: async () => {
                throw new Error('SQLITE_BUSY')
              },
            })
          }
          const value = (target as unknown as Record<string | symbol, unknown>)[key]
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value
        },
      })
      const res = await request(
        createTestApp(
          {
            ...ctx,
            globalDb: failingGlobal,
            authVerifier: mockAuth(OWNER, doomed),
          },
          groupDestroyHandler,
        ),
      ).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(500)
      await membershipBadgeWorkIdle()

      expect(
        await globalDb.selectFrom('groups').select('did').where('did', '=', doomed).execute(),
      ).toHaveLength(1)
      expect(awardOf(ALICE, doomed)[0].value.validUntil).toBeUndefined()
      expect(awardOf(OWNER, doomed)[0].value.validUntil).toBeUndefined()
      // Badge work resumes: a new member is published.
      const added = await app(ADMIN, doomed)
        .post(`/xrpc/${ADD}`)
        .send({ memberDid: CAROL, role: 'member' })
      expect(added.status).toBe(200)
      await membershipBadgeWorkIdle()
      expect(awardOf(CAROL, doomed)).toHaveLength(1)
    })

    it('a failed destroy does not reopen the award of someone who left meanwhile', async () => {
      const held = gate()
      let failTransaction = true
      const flakyGlobal = new Proxy(globalDb, {
        get(target, key) {
          if (key === 'transaction' && failTransaction) {
            return () => ({
              execute: async () => {
                await held.closed
                throw new Error('SQLITE_BUSY')
              },
            })
          }
          const value = (target as unknown as Record<string | symbol, unknown>)[key]
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value
        },
      })
      const destroying = request(
        createTestApp(
          {
            ...ctx,
            globalDb: flakyGlobal,
            authVerifier: mockAuth(OWNER, doomed),
          },
          groupDestroyHandler,
        ),
      )
        .post(`/xrpc/${DESTROY}`)
        .then((r) => r)
      await new Promise((resolve) => setTimeout(resolve, 30))
      // The awards are ended; ALICE leaves before the destroy fails.
      await groupDb.deleteFrom('group_members').where('member_did', '=', ALICE).execute()
      failTransaction = false
      held.open()
      expect((await destroying).status).toBe(500)
      await membershipBadgeWorkIdle()
      expect(awardOf(ALICE, doomed)[0].value.validUntil).toBeDefined()
      expect(awardOf(OWNER, doomed)[0].value.validUntil).toBeUndefined()
    })

    it('counts the wait for the badge queue against its budget', async () => {
      membershipBadgeLimits.destroyBudgetMs = 50
      await seedMember(groupDb, CAROL, 'member', OWNER)
      const reached = gate()
      pds.beforeWrite = async (_op, input) => {
        if (input.collection !== BADGE_AWARD_COLLECTION) return
        reached.open()
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      // A write already in flight cannot be pre-empted.
      await updateMembershipAwards(ctx, doomed, { reconcile: [CAROL] })
      await reached.closed
      const started = Date.now()
      const res = await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(200)
      expect(Date.now() - started).toBeLessThan(300)
      expect(warnings.some((w) => /before its badge queue was free/.test(w.msg))).toBe(true)
    })

    it('stops writing ends at its deadline once it has started', async () => {
      membershipBadgeLimits.destroyBudgetMs = 60
      for (let i = 0; i < 10; i++) {
        await seedMember(groupDb, `did:plc:p${i}`, 'member', OWNER)
      }
      await updateMembershipAwards(ctx, doomed, {
        reconcile: Array.from({ length: 10 }, (_, i) => `did:plc:p${i}`),
      })
      await membershipBadgeWorkIdle()
      pds.beforeWrite = async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      const started = Date.now()
      const res = await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(200)
      expect(Date.now() - started).toBeLessThan(400)
      const open = awards(doomed).filter((a) => !a.value.validUntil)
      expect(open.length).toBeGreaterThan(0)
      expect(open.length).toBeLessThan(12)
    })

    it('a failed destroy that cannot reopen its awards logs it and carries on', async () => {
      const errors: string[] = []
      const failingGlobal = new Proxy(globalDb, {
        get(target, key) {
          if (key === 'transaction') {
            return () => ({
              execute: async () => {
                // The reopen will find no table to update.
                await groupDb.schema.alterTable('membership_awards').renameTo('gone').execute()
                throw new Error('SQLITE_BUSY')
              },
            })
          }
          const value = (target as unknown as Record<string | symbol, unknown>)[key]
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value
        },
      })
      const res = await request(
        createTestApp(
          {
            ...ctx,
            globalDb: failingGlobal,
            logger: {
              ...ctx.logger,
              error: (_obj: unknown, msg: string) => errors.push(msg),
            } as unknown as AppContext['logger'],
            authVerifier: mockAuth(OWNER, doomed),
          },
          groupDestroyHandler,
        ),
      ).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(500)
      await membershipBadgeWorkIdle()
      expect(errors).toContain('membership badge: could not reopen awards after a failed destroy')
      await groupDb.schema.alterTable('gone').renameTo('membership_awards').execute()
    })

    it('a destroy that cannot even read its awards still succeeds', async () => {
      await groupDb.schema.dropTable('membership_awards').execute()
      const res = await app(OWNER, doomed).post(`/xrpc/${DESTROY}`)
      expect(res.status).toBe(200)
      expect(warnings.some((w) => /could not end awards before destroy/.test(w.msg))).toBe(true)
    })
  })

  describe('failures never escape', () => {
    const brokenCtx = (errors: Array<{ obj: unknown; msg: string }>) =>
      ({
        ...ctx,
        groupDbs: {
          ...ctx.groupDbs,
          get: () => {
            throw new Error('database is gone')
          },
        },
        logger: {
          ...ctx.logger,
          error: (obj: unknown, msg: string) => errors.push({ obj, msg }),
        },
      }) as unknown as AppContext

    it('a background flush that throws is logged, not raised', async () => {
      const errors: Array<{ obj: unknown; msg: string }> = []
      scheduleMembershipFlush(brokenCtx(errors), GROUP)
      await membershipBadgeWorkIdle()
      expect(errors.map((e) => e.msg)).toEqual(['membership badge: flush failed'])
    })

    it('registration survives a database failure while opening the owner award', async () => {
      const errors: Array<{ obj: unknown; msg: string }> = []
      await expect(
        initMembershipBadges(brokenCtx(errors), GROUP, OWNER, 'group.example.com', 'register'),
      ).resolves.toBeUndefined()
      await membershipBadgeWorkIdle()
      expect(errors.map((e) => e.msg)).toEqual([
        'membership badge: failed to open the owner award',
        'membership badge: registration failed',
      ])
    })
  })

  describe('boot retry', () => {
    it('flushes only groups with pending writes, one at a time, and never throws', async () => {
      membershipBadgeLimits.bootRetryPauseMs = 0
      await seedMember(groupDb, ALICE, 'member', OWNER)
      pds.failing.add('putRecord')
      await updateMembershipAwards(ctx, GROUP, { reconcile: [ALICE] })
      await membershipBadgeWorkIdle()
      pds.failing.clear()

      const errors: unknown[] = []
      const infos: unknown[] = []
      const booted = {
        ...ctx,
        groupDbs: {
          ...ctx.groupDbs,
          get: (did: string) => {
            if (did === 'did:plc:broken') throw new Error('cannot open')
            return groupDb
          },
        },
        logger: {
          ...ctx.logger,
          error: (obj: unknown) => errors.push(obj),
          info: (obj: unknown) => infos.push(obj),
        },
      } as unknown as AppContext

      await expect(
        retryPendingMembershipAwards(booted, ['did:plc:broken', GROUP]),
      ).resolves.toBeUndefined()
      expect(errors).toHaveLength(1)
      expect(awardOf(ALICE)).toHaveLength(1)
      expect(infos).toEqual([{ groupDid: GROUP, written: 1, pending: 0 }])

      // Nothing pending: nothing touched.
      const calls = pds.calls.length
      await retryPendingMembershipAwards(booted, [GROUP])
      expect(pds.calls.length).toBe(calls)
    })
  })
})
