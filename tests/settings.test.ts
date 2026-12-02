import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import type { Kysely } from 'kysely'
import {
  createTestContext,
  createTestApp,
  mockAuth,
  mockAuthNewPath,
  seedMember,
} from './helpers/mock-server.js'
import { FakePds } from './helpers/fake-pds.js'
import settingsGetHandler from '../src/api/settings/get.js'
import settingsSetHandler from '../src/api/settings/set.js'
import memberAddHandler from '../src/api/member/add.js'
import { scopeNeededFor } from '../src/auth/scopes.js'
import {
  BADGE_AWARD_COLLECTION,
  flushMembershipAwards,
  membershipBadgeWorkIdle,
} from '../src/badges/membership.js'
import type { AppContext } from '../src/context.js'
import type { GroupDatabase } from '../src/db/schema.js'

const GET = 'app.certified.group.settings.get'
const SET = 'app.certified.group.settings.set'
const GROUP = 'did:plc:testgroup'
const SERVICE_DID = 'did:web:test.example.com'
const OWNER = 'did:plc:owner1'
const ADMIN = 'did:plc:admin1'
const MEMBER = 'did:plc:member1'
const OUTSIDER = 'did:plc:outsider1'

const registerAll = (server: Parameters<Parameters<typeof createTestApp>[1]>[0], c: AppContext) => {
  settingsGetHandler(server, c)
  settingsSetHandler(server, c)
  memberAddHandler(server, c)
}

describe('group settings', () => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>
  let pds: FakePds

  const as = (did: string, verifier = mockAuth(did)) =>
    request(createTestApp({ ...ctx, authVerifier: verifier }, registerAll))

  /** An AuthVerifier whose xrpcAuth() yields an apiKey principal for `callerDid`. */
  const asKey = (callerDid: string, scopes: string[]) =>
    as(callerDid, {
      resolveRepoToGroup: async () => GROUP,
      xrpcAuth() {
        return async () => ({
          credentials: {
            callerDid,
            groupDid: GROUP,
            legacyAud: false,
            authKind: 'apiKey' as const,
            scopes,
            apiKeyRef: 'ref1',
          },
        })
      },
    })
  const scopeFor = (op: Parameters<typeof scopeNeededFor>[0]) => scopeNeededFor(op, SERVICE_DID)!

  const auditEntries = (action: string) =>
    groupDb
      .selectFrom('group_audit_log')
      .select(['actor_did', 'result', 'detail'])
      .where('action', '=', action)
      .orderBy('id')
      .execute()

  beforeEach(async () => {
    pds = new FakePds()
    const tc = await createTestContext({ pdsAgents: pds.pool() })
    ctx = tc.ctx
    groupDb = tc.groupDb
    await seedMember(groupDb, OWNER, 'owner')
    await seedMember(groupDb, ADMIN, 'admin', OWNER)
    await seedMember(groupDb, MEMBER, 'member', OWNER)
  })

  afterEach(async () => {
    await groupDb.destroy()
  })

  describe('settings.get', () => {
    it('any member reads the default: public', async () => {
      const res = await as(MEMBER).get(`/xrpc/${GET}`)
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ groupDid: GROUP, membershipVisibility: 'public' })
    })

    it('reads back a changed value', async () => {
      await as(ADMIN).post(`/xrpc/${SET}`).send({ membershipVisibility: 'memberChoice' })
      const res = await as(MEMBER).get(`/xrpc/${GET}`)
      expect(res.body.membershipVisibility).toBe('memberChoice')
    })

    it('a non-member is refused (403) and the denial is audited', async () => {
      const res = await as(OUTSIDER).get(`/xrpc/${GET}`)
      expect(res.status).toBe(403)
      const [entry] = await auditEntries('settings.get')
      expect(entry).toMatchObject({ actor_did: OUTSIDER, result: 'denied' })
    })

    it('works on the supported path (aud = service DID, repo in the querystring)', async () => {
      const res = await as(MEMBER, mockAuthNewPath(MEMBER)).get(`/xrpc/${GET}?repo=${GROUP}`)
      expect(res.status).toBe(200)
      expect(res.body.groupDid).toBe(GROUP)
    })

    it('rejects a request that names no group', async () => {
      const res = await as(MEMBER, mockAuthNewPath(MEMBER)).get(`/xrpc/${GET}`)
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('InvalidRequest')
    })

    it('an API key needs the settings.get scope', async () => {
      const ok = await asKey(MEMBER, [scopeFor('settings.get')]).get(`/xrpc/${GET}?repo=${GROUP}`)
      expect(ok.status).toBe(200)
      const denied = await asKey(MEMBER, [scopeFor('member.list')]).get(
        `/xrpc/${GET}?repo=${GROUP}`,
      )
      expect(denied.status).toBe(403)
    })
  })

  describe('settings.set', () => {
    it('an admin switches to none: stored, audited, nothing written', async () => {
      const res = await as(ADMIN).post(`/xrpc/${SET}`).send({ membershipVisibility: 'none' })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ groupDid: GROUP, membershipVisibility: 'none' })
      expect(pds.writes()).toHaveLength(0)

      const [entry] = await auditEntries('settings.set')
      expect(entry).toMatchObject({ actor_did: ADMIN, result: 'permitted' })
      expect(JSON.parse(entry.detail!)).toEqual({
        membershipVisibility: 'none',
        previousMembershipVisibility: 'public',
      })
    })

    it('switching back from none backfills awards for current members', async () => {
      await as(ADMIN).post(`/xrpc/${SET}`).send({ membershipVisibility: 'none' })
      await as(ADMIN).post(`/xrpc/${'app.certified.group.member.add'}`).send({
        memberDid: 'did:plc:newbie',
        role: 'member',
      })
      expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(0)

      const res = await as(OWNER).post(`/xrpc/${SET}`).send({ membershipVisibility: 'public' })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        groupDid: GROUP,
        membershipVisibility: 'public',
        membershipAwards: { backfilled: 4, queued: 4 },
      })
      await membershipBadgeWorkIdle()
      expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(4)
    })

    it('setting the current value again reconciles: retries pending writes, backfills nothing new', async () => {
      pds.failing.add('putRecord')
      const first = await as(ADMIN).post(`/xrpc/${SET}`).send({ membershipVisibility: 'public' })
      expect(first.body.membershipAwards).toEqual({ backfilled: 3, queued: 3 })
      await membershipBadgeWorkIdle()
      expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(0)

      pds.failing.delete('putRecord')
      const retry = await as(ADMIN).post(`/xrpc/${SET}`).send({ membershipVisibility: 'public' })
      expect(retry.body.membershipAwards).toEqual({ backfilled: 0, queued: 3 })
      await membershipBadgeWorkIdle()
      expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(3)
      expect(await flushMembershipAwards(ctx, GROUP)).toEqual({ written: 0, pending: 0 })
    })

    it('memberChoice backfills like public', async () => {
      const res = await as(ADMIN)
        .post(`/xrpc/${SET}`)
        .send({ membershipVisibility: 'memberChoice' })
      expect(res.body.membershipAwards.backfilled).toBe(3)
    })

    it('a plain member cannot change settings (403, audited)', async () => {
      const res = await as(MEMBER).post(`/xrpc/${SET}`).send({ membershipVisibility: 'none' })
      expect(res.status).toBe(403)
      const [entry] = await auditEntries('settings.set')
      expect(entry).toMatchObject({ actor_did: MEMBER, result: 'denied' })
      const get = await as(MEMBER).get(`/xrpc/${GET}`)
      expect(get.body.membershipVisibility).toBe('public')
    })

    it('rejects an unknown value with InvalidMembershipVisibility', async () => {
      const res = await as(ADMIN).post(`/xrpc/${SET}`).send({ membershipVisibility: 'secret' })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('InvalidMembershipVisibility')
    })

    it('rejects a missing value', async () => {
      const res = await as(ADMIN).post(`/xrpc/${SET}`).send({})
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('InvalidRequest')
    })

    it('works on the supported path (aud = service DID, repo in the body)', async () => {
      const res = await as(ADMIN, mockAuthNewPath(ADMIN))
        .post(`/xrpc/${SET}`)
        .send({ repo: GROUP, membershipVisibility: 'none' })
      expect(res.status).toBe(200)
      expect(res.body.groupDid).toBe(GROUP)
    })

    it("an API key needs the settings.set scope and its issuer's admin role", async () => {
      const ok = await asKey(ADMIN, [scopeFor('settings.set')])
        .post(`/xrpc/${SET}?repo=${GROUP}`)
        .send({ membershipVisibility: 'none' })
      expect(ok.status).toBe(200)
      const [entry] = await auditEntries('settings.set')
      expect(JSON.parse(entry.detail!)).toMatchObject({ apiKeyRef: 'ref1' })

      const noScope = await asKey(ADMIN, [scopeFor('settings.get')])
        .post(`/xrpc/${SET}?repo=${GROUP}`)
        .send({ membershipVisibility: 'public' })
      expect(noScope.status).toBe(403)

      const memberKey = await asKey(MEMBER, ['rpc:*'])
        .post(`/xrpc/${SET}?repo=${GROUP}`)
        .send({ membershipVisibility: 'public' })
      expect(memberKey.status).toBe(403)
    })
  })
})
