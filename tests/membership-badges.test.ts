/**
 * Membership badges (TECH-959): the service publishes membership as
 * app.certified.badge.definition / .award records in the group's own repo.
 *
 * The group's PDS is the in-memory FakePds, so each test reads back exactly
 * what the service wrote. Record shapes are validated against the hypercerts
 * badge lexicons vendored under tests/fixtures/hypercerts-lexicon/ (copied
 * verbatim from hypercerts-org/hypercerts-lexicon at
 * 5acc2bca94e588e391e340005fc53dd274091b7b, lexicons/app/certified/).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql, type Kysely } from 'kysely'
import { Lexicons, type LexiconDoc } from '@atproto/lexicon'
import { schemas } from '@atproto/api'
import { isValidTid } from '@atproto/syntax'
import { createTestContext, createTestApp, mockAuth, seedMember } from './helpers/mock-server.js'
import { FakePds } from './helpers/fake-pds.js'
import memberAddHandler from '../src/api/member/add.js'
import memberRemoveHandler from '../src/api/member/remove.js'
import memberListHandler from '../src/api/member/list.js'
import roleSetHandler from '../src/api/role/set.js'
import acceptHandler from '../src/api/ownershipTransfer/accept.js'
import adminSetOwnerHandler from '../src/api/admin/setOwner.js'
import { finalizeGroup } from '../src/api/group/finalize.js'
import {
  BADGE_AWARD_COLLECTION,
  BADGE_DEFINITION_COLLECTION,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  buildAwardRecord,
  buildDefinitionRecord,
  ensureMembershipBadgeDefinition,
  flushMembershipAwards,
  getMembershipVisibility,
  membershipBadgeDefinitionUri,
  membershipBadgeWorkIdle,
  setMembershipVisibility,
  syncMembershipAwards,
  updateMembershipAwards,
} from '../src/badges/membership.js'
import type { AppContext } from '../src/context.js'
import type { GroupDatabase } from '../src/db/schema.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(__dirname, 'fixtures/hypercerts-lexicon/app/certified')

const GROUP = 'did:plc:testgroup'
const OWNER = 'did:plc:owner1'
const ADMIN = 'did:plc:admin1'
const ALICE = 'did:plc:alice'
const BOB = 'did:plc:bob'
const DEF_URI = `at://${GROUP}/${BADGE_DEFINITION_COLLECTION}/${MEMBERSHIP_BADGE_DEFINITION_RKEY}`

const ADD = 'app.certified.group.member.add'
const REMOVE = 'app.certified.group.member.remove'
const LIST = 'app.certified.group.member.list'
const ROLE_SET = 'app.certified.group.role.set'

function loadLexicons(): Lexicons {
  const fixture = (path: string) =>
    JSON.parse(readFileSync(join(FIXTURES, path), 'utf8')) as LexiconDoc
  const strongRef = (schemas as readonly LexiconDoc[]).find(
    (doc) => doc.id === 'com.atproto.repo.strongRef',
  )!
  return new Lexicons([
    strongRef,
    fixture('defs.json'),
    fixture('signature/defs.json'),
    fixture('badge/definition.json'),
    fixture('badge/award.json'),
    fixture('badge/response.json'),
  ])
}
const lex = loadLexicons()

/** Assert a record is valid for its collection's lexicon and its rkey is a TID (key: tid). */
function assertValidRecord(collection: string, rkey: string, value: unknown) {
  lex.assertValidRecord(collection, value)
  expect(isValidTid(rkey)).toBe(true)
}

describe('membership badges', () => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>
  let pds: FakePds

  const app = (did: string, overrides: Partial<AppContext> = {}) =>
    createTestApp({ ...ctx, authVerifier: mockAuth(did), ...overrides }, (server, appCtx) => {
      memberAddHandler(server, appCtx)
      memberRemoveHandler(server, appCtx)
      memberListHandler(server, appCtx)
      roleSetHandler(server, appCtx)
      acceptHandler(server, appCtx)
      adminSetOwnerHandler(server, appCtx)
    })

  /** Await a request, then the background badge writes it scheduled. */
  const settled = async <T>(req: PromiseLike<T>): Promise<T> => {
    const res = await req
    await membershipBadgeWorkIdle()
    return res
  }
  const add = (by: string, memberDid: string, role = 'member') =>
    settled(request(app(by)).post(`/xrpc/${ADD}`).send({ memberDid, role }))
  const remove = (by: string, memberDid: string, eraseHistory?: boolean) =>
    settled(
      request(app(by))
        .post(`/xrpc/${REMOVE}`)
        .send({ memberDid, ...(eraseHistory !== undefined ? { eraseHistory } : {}) }),
    )
  const setRole = (by: string, memberDid: string, role: string) =>
    settled(request(app(by)).post(`/xrpc/${ROLE_SET}`).send({ memberDid, role }))
  const sync = () => settled(syncMembershipAwards(ctx, GROUP))

  const awards = () => pds.list(BADGE_AWARD_COLLECTION)
  const awardOf = (did: string) =>
    awards().filter((a) => (a.value.subject as { did: string }).did === did)
  const rowsOf = (did: string) =>
    groupDb
      .selectFrom('membership_awards')
      .selectAll()
      .where('member_did', '=', did)
      .orderBy('created_at')
      .execute()

  beforeEach(async () => {
    pds = new FakePds()
    const tc = await createTestContext({ pdsAgents: pds.pool() })
    ctx = tc.ctx
    groupDb = tc.groupDb
    await seedMember(groupDb, OWNER, 'owner')
    await seedMember(groupDb, ADMIN, 'admin', OWNER)
  })

  afterEach(async () => {
    await groupDb.destroy()
  })

  describe('record shapes', () => {
    it('the definition and award builders produce lexicon-valid records', () => {
      const definition = buildDefinitionRecord(GROUP, 'Example Group', '2026-12-01T00:00:00.000Z')
      assertValidRecord(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, definition)

      const ref = { uri: DEF_URI, cid: pds.put(BADGE_DEFINITION_COLLECTION, 'x', definition) }
      const open = buildAwardRecord(ref, {
        member_did: ALICE,
        role: 'admin',
        valid_from: '2026-12-01T00:00:00.000Z',
        valid_until: null,
        created_at: '2026-12-01T00:00:01.000Z',
      })
      lex.assertValidRecord(BADGE_AWARD_COLLECTION, open)
      // The validator is live: a subject without its union $type is rejected.
      expect(() =>
        lex.assertValidRecord(BADGE_AWARD_COLLECTION, { ...open, subject: { did: ALICE } }),
      ).toThrow()
      expect(open).toEqual({
        $type: 'app.certified.badge.award',
        badge: ref,
        subject: { $type: 'app.certified.defs#did', did: ALICE },
        note: 'admin',
        validFrom: '2026-12-01T00:00:00.000Z',
        createdAt: '2026-12-01T00:00:01.000Z',
      })

      const ended = buildAwardRecord(ref, {
        member_did: ALICE,
        role: 'member',
        valid_from: '2026-12-01T00:00:00.000Z',
        valid_until: '2026-12-02T00:00:00.000Z',
        created_at: '2026-12-01T00:00:01.000Z',
      })
      lex.assertValidRecord(BADGE_AWARD_COLLECTION, ended)
      expect(ended).not.toHaveProperty('note')
      expect(ended.validUntil).toBe('2026-12-02T00:00:00.000Z')
    })

    it('the fixed definition rkey is a valid TID and its URI is derivable from the group DID', () => {
      expect(isValidTid(MEMBERSHIP_BADGE_DEFINITION_RKEY)).toBe(true)
      expect(membershipBadgeDefinitionUri(GROUP)).toBe(DEF_URI)
    })
  })

  describe('member.add', () => {
    it('writes the badge definition and an award for the new member', async () => {
      const res = await add(ADMIN, ALICE)
      expect(res.status).toBe(200)

      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY)!
      expect(def).toBeDefined()
      assertValidRecord(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, def.value)
      expect(def.value).toMatchObject({
        badgeType: 'membership',
        title: 'Group member',
        // No profile on the fake PDS, so the description falls back to the
        // handle in the group's DID document (mockIdResolver).
        description: 'Member of imported.pds.example.com.',
        allowedIssuers: [{ $type: 'app.certified.defs#did', did: GROUP }],
      })

      const [award] = awardOf(ALICE)
      expect(awards()).toHaveLength(1)
      assertValidRecord(BADGE_AWARD_COLLECTION, award.rkey, award.value)
      expect(award.value).toEqual({
        $type: 'app.certified.badge.award',
        badge: { uri: DEF_URI, cid: def.cid },
        subject: { $type: 'app.certified.defs#did', did: ALICE },
        validFrom: res.body.addedAt,
        createdAt: expect.any(String),
      })

      const [row] = await rowsOf(ALICE)
      expect(row).toMatchObject({ rkey: award.rkey, cid: award.cid, role: 'member' })
      expect(row.synced_revision).toBe(row.revision)
    })

    it("notes an admin's role on the award", async () => {
      expect((await add(OWNER, ALICE, 'admin')).status).toBe(200)
      expect(awardOf(ALICE)[0].value.note).toBe('admin')
    })

    it('writes the definition once and reuses it for later awards', async () => {
      await add(ADMIN, ALICE)
      await add(ADMIN, BOB)
      expect(awards()).toHaveLength(2)
      const defWrites = pds
        .writes('putRecord')
        .filter((c) => c.collection === BADGE_DEFINITION_COLLECTION)
      expect(defWrites).toHaveLength(1)
    })

    it('concurrent adds write the definition once', async () => {
      const [a, b] = await Promise.all([add(ADMIN, ALICE), add(ADMIN, BOB)])
      expect([a.status, b.status]).toEqual([200, 200])
      const defWrites = pds
        .writes('putRecord')
        .filter((c) => c.collection === BADGE_DEFINITION_COLLECTION)
      expect(defWrites).toHaveLength(1)
      expect(awards()).toHaveLength(2)
    })

    it('a failed award write does not fail member.add and is retried by the next change', async () => {
      pds.failing.add('putRecord')
      const res = await add(ADMIN, ALICE)
      expect(res.status).toBe(200)
      expect(awards()).toHaveLength(0)
      const [pending] = await rowsOf(ALICE)
      expect(pending.synced_revision).toBeNull()
      expect(pending.cid).toBeNull()

      pds.failing.delete('putRecord')
      await add(ADMIN, BOB)
      // Both the earlier pending award and the new one are now published.
      expect(awardOf(ALICE)).toHaveLength(1)
      expect(awardOf(BOB)).toHaveLength(1)
      // The retry wrote the rkey assigned before the first attempt.
      expect(awardOf(ALICE)[0].rkey).toBe(pending.rkey)
    })

    it('leaves awards pending when the definition cannot be read, then recovers', async () => {
      pds.failing.add('getRecord')
      expect((await add(ADMIN, ALICE)).status).toBe(200)
      expect(pds.writes()).toHaveLength(0)

      pds.failing.delete('getRecord')
      await flushMembershipAwards(ctx, GROUP)
      expect(awardOf(ALICE)).toHaveLength(1)
    })

    it('writes nothing when membership visibility is none', async () => {
      await setMembershipVisibility(groupDb, 'none')
      expect((await add(ADMIN, ALICE)).status).toBe(200)
      expect(pds.writes()).toHaveLength(0)
      expect(await rowsOf(ALICE)).toHaveLength(0)
    })

    it('writes an award under memberChoice, the same as public', async () => {
      await setMembershipVisibility(groupDb, 'memberChoice')
      await add(ADMIN, ALICE)
      expect(awardOf(ALICE)).toHaveLength(1)
    })
  })

  describe('member.remove', () => {
    it('ends the award: same record, validUntil set, everything else kept', async () => {
      await add(OWNER, ALICE, 'admin')
      const [before] = awardOf(ALICE)

      expect((await remove(OWNER, ALICE)).status).toBe(200)

      const [after] = awardOf(ALICE)
      expect(awards()).toHaveLength(1)
      expect(after.rkey).toBe(before.rkey)
      assertValidRecord(BADGE_AWARD_COLLECTION, after.rkey, after.value)
      const { validUntil, ...rest } = after.value
      expect(rest).toEqual(before.value)
      expect(typeof validUntil).toBe('string')
      expect(Date.parse(validUntil as string)).toBeGreaterThanOrEqual(
        Date.parse(before.value.validFrom as string),
      )
    })

    it('a member leaving on their own ends their award', async () => {
      await add(ADMIN, ALICE)
      expect((await remove(ALICE, ALICE)).status).toBe(200)
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
    })

    it('re-adding a member opens a new award for the new period', async () => {
      await add(ADMIN, ALICE)
      await remove(ADMIN, ALICE)
      await add(ADMIN, ALICE)

      const both = awardOf(ALICE)
      expect(both).toHaveLength(2)
      expect(new Set(both.map((a) => a.rkey)).size).toBe(2)
      expect(both.filter((a) => a.value.validUntil === undefined)).toHaveLength(1)
    })

    it('eraseHistory deletes every award of the member, past periods included', async () => {
      await add(ADMIN, ALICE)
      await remove(ADMIN, ALICE)
      await add(ADMIN, ALICE)
      expect(awardOf(ALICE)).toHaveLength(2)

      expect((await remove(ADMIN, ALICE, true)).status).toBe(200)

      expect(awardOf(ALICE)).toHaveLength(0)
      expect(await rowsOf(ALICE)).toHaveLength(0)
      expect(pds.writes('deleteRecord')).toHaveLength(2)

      const entry = await groupDb
        .selectFrom('group_audit_log')
        .select('detail')
        .where('action', '=', 'member.remove')
        .where('result', '=', 'permitted')
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow()
      expect(JSON.parse(entry.detail!)).toEqual({ memberDid: ALICE, eraseHistory: true })
    })

    it('eraseHistory: false ends the award like the default', async () => {
      await add(ADMIN, ALICE)
      expect((await remove(ADMIN, ALICE, false)).status).toBe(200)
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
    })

    it('a plain member leaving cannot erase their history (admin or owner only)', async () => {
      await add(ADMIN, ALICE)
      const res = await remove(ALICE, ALICE, true)
      expect(res.status).toBe(403)

      // Nothing changed: still a member, award still open.
      const member = await groupDb
        .selectFrom('group_members')
        .select('role')
        .where('member_did', '=', ALICE)
        .executeTakeFirst()
      expect(member?.role).toBe('member')
      expect(awardOf(ALICE)[0].value.validUntil).toBeUndefined()

      const denial = await groupDb
        .selectFrom('group_audit_log')
        .select('detail')
        .where('action', '=', 'member.remove')
        .where('result', '=', 'denied')
        .executeTakeFirstOrThrow()
      expect(JSON.parse(denial.detail!)).toMatchObject({
        memberDid: ALICE,
        eraseHistory: true,
        reason: 'eraseHistory requires the admin or owner role',
      })
    })

    it('the eraseHistory denial on self-removal is attributed to the API key', async () => {
      await add(ADMIN, ALICE)
      const keyVerifier = {
        ...mockAuth(ALICE),
        xrpcAuth() {
          return async () => ({
            credentials: {
              callerDid: ALICE,
              groupDid: GROUP,
              legacyAud: false,
              authKind: 'apiKey',
              scopes: ['rpc:*?aud=did:web:test.example.com%23certified_group_service'],
              apiKeyRef: 'key-alice',
            },
          })
        },
      } as unknown as AppContext['authVerifier']
      const res = await request(app(ALICE, { authVerifier: keyVerifier }))
        .post(`/xrpc/${REMOVE}?repo=${GROUP}`)
        .send({ memberDid: ALICE, eraseHistory: true })
      expect(res.status).toBe(403)
      const denial = await groupDb
        .selectFrom('group_audit_log')
        .select('detail')
        .where('action', '=', 'member.remove')
        .where('result', '=', 'denied')
        .executeTakeFirstOrThrow()
      expect(JSON.parse(denial.detail!)).toMatchObject({ apiKeyRef: 'key-alice' })
    })

    it('an admin leaving may erase their own history', async () => {
      await settled(updateMembershipAwards(ctx, GROUP, { reconcile: [ADMIN] }))
      expect(awardOf(ADMIN)).toHaveLength(1)

      expect((await remove(ADMIN, ADMIN, true)).status).toBe(200)
      expect(awardOf(ADMIN)).toHaveLength(0)
    })

    it('a failed delete is retried by the next flush', async () => {
      await add(ADMIN, ALICE)
      pds.failing.add('deleteRecord')
      expect((await remove(ADMIN, ALICE, true)).status).toBe(200)
      expect(awardOf(ALICE)).toHaveLength(1)
      expect((await rowsOf(ALICE))[0].erased).toBe(1)

      pds.failing.delete('deleteRecord')
      const result = await flushMembershipAwards(ctx, GROUP)
      expect(result).toEqual({ written: 1, pending: 0 })
      expect(awardOf(ALICE)).toHaveLength(0)
      expect(await rowsOf(ALICE)).toHaveLength(0)
    })

    it('erasing an award that was never published still issues the (idempotent) delete', async () => {
      pds.failing.add('putRecord')
      await add(ADMIN, ALICE)
      pds.failing.delete('putRecord')

      expect((await remove(ADMIN, ALICE, true)).status).toBe(200)
      expect(awardOf(ALICE)).toHaveLength(0)
      expect(await rowsOf(ALICE)).toHaveLength(0)
      expect(pds.writes('deleteRecord')).toHaveLength(1)
    })
  })

  describe('role.set', () => {
    it('rewrites the note with the new role, on the same record', async () => {
      await add(OWNER, ALICE)
      const [before] = awardOf(ALICE)
      expect(before.value.note).toBeUndefined()

      expect((await setRole(OWNER, ALICE, 'admin')).status).toBe(200)
      const [promoted] = awardOf(ALICE)
      expect(promoted.rkey).toBe(before.rkey)
      expect(promoted.value.note).toBe('admin')
      assertValidRecord(BADGE_AWARD_COLLECTION, promoted.rkey, promoted.value)

      expect((await setRole(OWNER, ALICE, 'member')).status).toBe(200)
      expect(awardOf(ALICE)[0].value.note).toBeUndefined()
    })
  })

  describe('visibility none', () => {
    it('still ends an award that was already published when the member is removed', async () => {
      await add(ADMIN, ALICE)
      await setMembershipVisibility(groupDb, 'none')
      expect((await remove(ADMIN, ALICE)).status).toBe(200)
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
    })

    it('keeps an already-published award current: role changes are still written', async () => {
      await add(OWNER, ALICE)
      const [before] = awardOf(ALICE)
      await setMembershipVisibility(groupDb, 'none')
      expect((await setRole(OWNER, ALICE, 'admin')).status).toBe(200)
      const [after] = awardOf(ALICE)
      expect(after.rkey).toBe(before.rkey)
      expect(after.value.note).toBe('admin')
    })

    it('opens no award for a member added under none', async () => {
      await setMembershipVisibility(groupDb, 'none')
      await add(ADMIN, ALICE)
      await setRole(OWNER, ALICE, 'admin')
      expect(awards()).toHaveLength(0)
      expect(await rowsOf(ALICE)).toHaveLength(0)
    })

    it('leaves an award that never reached the PDS unpublished, open or ended', async () => {
      pds.failing.add('putRecord')
      await add(ADMIN, ALICE)
      await add(ADMIN, BOB)
      pds.failing.delete('putRecord')
      await setMembershipVisibility(groupDb, 'none')

      await remove(ADMIN, BOB)
      const result = await flushMembershipAwards(ctx, GROUP)
      expect(result).toEqual({ written: 0, pending: 2 })
      expect(awards()).toHaveLength(0)
    })

    it('erasing works whatever the visibility', async () => {
      await add(ADMIN, ALICE)
      await setMembershipVisibility(groupDb, 'none')
      expect((await remove(ADMIN, ALICE, true)).status).toBe(200)
      expect(awardOf(ALICE)).toHaveLength(0)
    })
  })

  describe('syncMembershipAwards (backfill)', () => {
    it('opens awards for every member lacking one, and is idempotent', async () => {
      await setMembershipVisibility(groupDb, 'none')
      await add(ADMIN, ALICE)
      await add(OWNER, BOB, 'admin')
      expect(awards()).toHaveLength(0)

      await setMembershipVisibility(groupDb, 'public')
      // owner, admin, alice, bob
      expect(await sync()).toEqual({ backfilled: 4, queued: 4 })
      expect(awards()).toHaveLength(4)
      expect(awardOf(OWNER)[0].value.note).toBe('owner')
      expect(awardOf(BOB)[0].value.note).toBe('admin')
      for (const award of awards()) {
        assertValidRecord(BADGE_AWARD_COLLECTION, award.rkey, award.value)
      }

      expect(await sync()).toEqual({ backfilled: 0, queued: 0 })
      expect(pds.writes('putRecord')).toHaveLength(5) // definition + 4 awards
    })

    it('backdates a backfilled award to when the member joined', async () => {
      await groupDb
        .updateTable('group_members')
        .set({ added_at: '2025-03-04 05:06:07' })
        .where('member_did', '=', ADMIN)
        .execute()
      await sync()
      expect(awardOf(ADMIN)[0].value.validFrom).toBe('2025-03-04T05:06:07.000Z')
    })

    it('refreshes a role that drifted and ends an award whose member is gone', async () => {
      await add(ADMIN, ALICE)
      await add(ADMIN, BOB)
      // Simulate changes that bypassed the award bookkeeping.
      await groupDb
        .updateTable('group_members')
        .set({ role: 'admin' })
        .where('member_did', '=', ALICE)
        .execute()
      await groupDb.deleteFrom('group_members').where('member_did', '=', BOB).execute()

      const result = await sync()
      expect(result.backfilled).toBe(2) // owner + admin, seeded without awards
      expect(awardOf(ALICE)[0].value.note).toBe('admin')
      expect(awardOf(BOB)[0].value.validUntil).toBeDefined()
    })

    it('reports what it queued; writes that fail stay pending', async () => {
      pds.failing.add('putRecord')
      expect(await sync()).toEqual({ backfilled: 2, queued: 2 })
      expect(awards()).toHaveLength(0)
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 0, pending: 2 })
    })

    it('opens nothing under none', async () => {
      await setMembershipVisibility(groupDb, 'none')
      expect(await sync()).toEqual({ backfilled: 0, queued: 0 })
    })
  })

  describe('member.list', () => {
    it("includes each member's published award as a strong ref", async () => {
      await add(ADMIN, ALICE)
      pds.failing.add('putRecord')
      await add(ADMIN, BOB)

      const res = await request(app(ADMIN)).get(`/xrpc/${LIST}`)
      expect(res.status).toBe(200)
      const byDid = new Map(
        (res.body.members as Array<{ did: string; membershipAward?: unknown }>).map((m) => [
          m.did,
          m,
        ]),
      )
      const [award] = awardOf(ALICE)
      expect(byDid.get(ALICE)?.membershipAward).toEqual({
        uri: `at://${GROUP}/${BADGE_AWARD_COLLECTION}/${award.rkey}`,
        cid: award.cid,
      })
      // Not published yet (write failed), and no award at all for the seeded
      // owner/admin: the field is absent.
      expect(byDid.get(BOB)).not.toHaveProperty('membershipAward')
      expect(byDid.get(OWNER)).not.toHaveProperty('membershipAward')
    })
  })

  describe('registration (finalizeGroup)', () => {
    const NEW_GROUP = 'did:plc:newgroup'

    const finalize = (overrides: Partial<AppContext> = {}) =>
      settled(
        finalizeGroup(
          { ...ctx, ...overrides },
          {
            groupDid: NEW_GROUP,
            pdsUrl: 'https://pds.example.com',
            appPassword: 'app-pass',
            ownerDid: 'did:plc:founder',
            recoveryKeyMaterial: null,
            action: 'group.import',
            handle: 'newgroup.pds.example.com',
          },
        ),
      )

    it("writes the definition, described by the group's handle, and the owner's award", async () => {
      await finalize()

      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, NEW_GROUP)!
      assertValidRecord(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, def.value)
      expect(def.value.description).toBe('Member of newgroup.pds.example.com.')
      expect(def.value.allowedIssuers).toEqual([
        { $type: 'app.certified.defs#did', did: NEW_GROUP },
      ])

      const [award] = pds.list(BADGE_AWARD_COLLECTION, NEW_GROUP)
      assertValidRecord(BADGE_AWARD_COLLECTION, award.rkey, award.value)
      expect(award.value).toMatchObject({
        badge: { uri: membershipBadgeDefinitionUri(NEW_GROUP), cid: def.cid },
        subject: { $type: 'app.certified.defs#did', did: 'did:plc:founder' },
        note: 'owner',
      })
    })

    it("prefers the group's profile display name", async () => {
      pds.put(
        'app.certified.actor.profile',
        'self',
        { displayName: '  Acme Collective ' },
        NEW_GROUP,
      )
      await finalize()
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, NEW_GROUP)!
      expect(def.value.description).toBe('Member of Acme Collective.')
    })

    it('falls back to the Bluesky profile display name', async () => {
      pds.put('app.bsky.actor.profile', 'self', { displayName: 'Acme on Bluesky' }, NEW_GROUP)
      pds.put('app.certified.actor.profile', 'self', { displayName: '' }, NEW_GROUP)
      await finalize()
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, NEW_GROUP)!
      expect(def.value.description).toBe('Member of Acme on Bluesky.')
    })

    it('adopts a membership definition already in the repo (re-import) instead of rewriting it', async () => {
      const existing = buildDefinitionRecord(NEW_GROUP, 'Old Name', '2025-01-01T00:00:00.000Z')
      const cid = pds.put(
        BADGE_DEFINITION_COLLECTION,
        MEMBERSHIP_BADGE_DEFINITION_RKEY,
        existing,
        NEW_GROUP,
      )
      await finalize()

      expect(
        pds.writes('putRecord').filter((c) => c.collection === BADGE_DEFINITION_COLLECTION),
      ).toHaveLength(0)
      const [award] = pds.list(BADGE_AWARD_COLLECTION, NEW_GROUP)
      expect((award.value.badge as { cid: string }).cid).toBe(cid)
    })

    it('replaces a record at the definition key that is not a membership definition', async () => {
      pds.put(
        BADGE_DEFINITION_COLLECTION,
        MEMBERSHIP_BADGE_DEFINITION_RKEY,
        { badgeType: 'endorsement' },
        NEW_GROUP,
      )
      await finalize()
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, NEW_GROUP)!
      expect(def.value.badgeType).toBe('membership')
    })

    it('does not fail registration when the PDS is down, and catches up later', async () => {
      pds.failing.add('getRecord')
      pds.failing.add('putRecord')
      await expect(finalize()).resolves.toBeUndefined()
      expect(pds.writes()).toHaveLength(0)

      pds.failing.clear()
      await flushMembershipAwards(ctx, NEW_GROUP)
      expect(pds.list(BADGE_AWARD_COLLECTION, NEW_GROUP)).toHaveLength(1)
      // Written lazily, without the handle hint: resolved from the DID document.
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, NEW_GROUP)!
      expect(def.value.description).toBe('Member of imported.pds.example.com.')
    })

    it('skips a profile that cannot be read and uses the next source', async () => {
      pds.put('app.bsky.actor.profile', 'self', { displayName: 'Readable Profile' }, NEW_GROUP)
      pds.failWhen = (op, input) =>
        op === 'getRecord' && input.collection === 'app.certified.actor.profile'
      await finalize()
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY, NEW_GROUP)!
      expect(def.value.description).toBe('Member of Readable Profile.')
    })

    it('names the group by its DID when nothing else resolves', async () => {
      const idResolver = {
        did: {
          resolveAtprotoData: async () => {
            throw new Error('no DID document')
          },
        },
      } as unknown as AppContext['idResolver']
      await ensureMembershipBadgeDefinition({ ...ctx, idResolver }, GROUP)
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY)!
      expect(def.value.description).toBe(`Member of ${GROUP}.`)
    })

    it('names the group by its DID when the DID document has no handle', async () => {
      const idResolver = {
        did: { resolveAtprotoData: async (did: string) => ({ did, handle: undefined }) },
      } as unknown as AppContext['idResolver']
      await ensureMembershipBadgeDefinition({ ...ctx, idResolver }, GROUP)
      const def = pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY)!
      expect(def.value.description).toBe(`Member of ${GROUP}.`)
    })
  })

  describe('ownership changes', () => {
    it('ownershipTransfer.accept rewrites both awards with the new roles', async () => {
      await sync()
      await ctx.pendingTransfers.propose(groupDb, OWNER, ADMIN)

      const res = await settled(
        request(app(ADMIN))
          .post('/xrpc/app.certified.group.ownershipTransfer.accept')
          .send({ repo: GROUP }),
      )
      expect(res.status).toBe(200)
      expect(awardOf(ADMIN)[0].value.note).toBe('owner')
      expect(awardOf(OWNER)[0].value.note).toBe('admin')
    })

    it('admin.setOwner rewrites the previous owner and opens an award for a new owner', async () => {
      await sync()
      const res = await settled(
        request(app(ADMIN))
          .post('/xrpc/app.certified.group.admin.setOwner')
          .auth('admin', 'test-admin-pass')
          .send({ repo: GROUP, newOwner: BOB }),
      )
      expect(res.status).toBe(200)
      expect(awardOf(BOB)[0].value.note).toBe('owner')
      expect(awardOf(OWNER)[0].value.note).toBe('admin')
    })

    it('admin.setOwner for a group with no owner refreshes only the new owner', async () => {
      await groupDb.deleteFrom('group_members').where('member_did', '=', OWNER).execute()
      const res = await settled(
        request(app(ADMIN))
          .post('/xrpc/app.certified.group.admin.setOwner')
          .auth('admin', 'test-admin-pass')
          .send({ repo: GROUP, newOwner: ADMIN }),
      )
      expect(res.status).toBe(200)
      expect(awardOf(ADMIN)[0].value.note).toBe('owner')
      expect(awardOf(OWNER)).toHaveLength(0)
    })
  })

  describe('robustness', () => {
    it('flushing with nothing pending touches nothing', async () => {
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 0, pending: 0 })
      expect(pds.calls).toHaveLength(0)
    })

    it('updateMembershipAwards never throws, even when the database fails', async () => {
      const errors: unknown[] = []
      const broken = {
        ...ctx,
        groupDbs: {
          ...ctx.groupDbs,
          get: () => {
            throw new Error('database is gone')
          },
        },
        logger: { ...ctx.logger, error: (obj: unknown) => errors.push(obj) },
      } as unknown as AppContext
      await expect(
        updateMembershipAwards(broken, GROUP, { reconcile: [ALICE] }),
      ).resolves.toBeUndefined()
      expect(errors).toHaveLength(1)
    })

    it('a row changed while its write is in flight stays pending and is rewritten', async () => {
      await seedMember(groupDb, ALICE, 'member')
      await settled(updateMembershipAwards(ctx, GROUP, { reconcile: [ALICE] }))
      expect(awardOf(ALICE)).toHaveLength(1)

      // A pending change to ALICE's award (revision 2)...
      await groupDb
        .updateTable('membership_awards')
        .set({ role: 'admin', revision: sql`revision + 1` })
        .where('member_did', '=', ALICE)
        .execute()
      // ...and, while it is being written, her membership ends (revision 3).
      pds.beforeWrite = async (op, input) => {
        if (op !== 'putRecord' || input.collection !== BADGE_AWARD_COLLECTION) return
        pds.beforeWrite = undefined
        await groupDb
          .updateTable('membership_awards')
          .set({ valid_until: new Date().toISOString(), revision: sql`revision + 1` })
          .where('member_did', '=', ALICE)
          .execute()
      }

      // Written at revision 2; the change made meanwhile is still pending.
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 1, pending: 1 })
      const [row] = await rowsOf(ALICE)
      expect(row.synced_revision).toBe(2)
      expect(row.revision).toBe(3)
      expect(awardOf(ALICE)[0].value).toMatchObject({ note: 'admin' })
      expect(awardOf(ALICE)[0].value.validUntil).toBeUndefined()

      // The next flush picks the newer revision up.
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 1, pending: 0 })
      expect(awardOf(ALICE)[0].value.validUntil).toBeDefined()
      const [synced] = await rowsOf(ALICE)
      expect(synced.synced_revision).toBe(3)
    })

    it('reads an unknown stored visibility as the default', async () => {
      await groupDb
        .insertInto('group_settings')
        .values({ id: 1, membership_visibility: 'bogus' })
        .execute()
      expect(await getMembershipVisibility(groupDb)).toBe('public')
    })
  })
})
