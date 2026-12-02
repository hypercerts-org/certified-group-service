/**
 * Membership badge records are the group service's own. The generic repo
 * endpoints (createRecord / putRecord / deleteRecord) must refuse — for every
 * caller, admins and API keys included — any write that would forge, overwrite
 * or delete one, with 403 ReservedRecord, while other badge records (an app's
 * endorsement awards) keep working.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import type { Kysely } from 'kysely'
import { createTestContext, createTestApp, mockAuth, seedMember } from './helpers/mock-server.js'
import { FakePds } from './helpers/fake-pds.js'
import createRecordHandler from '../src/api/repo/createRecord.js'
import putRecordHandler from '../src/api/repo/putRecord.js'
import deleteRecordHandler from '../src/api/repo/deleteRecord.js'
import memberAddHandler from '../src/api/member/add.js'
import {
  BADGE_AWARD_COLLECTION,
  BADGE_DEFINITION_COLLECTION,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
  buildDefinitionRecord,
  membershipBadgeDefinitionUri,
  membershipBadgeWorkIdle,
} from '../src/badges/membership.js'
import type { AppContext } from '../src/context.js'
import type { GroupDatabase } from '../src/db/schema.js'

const GROUP = 'did:plc:testgroup'
const OWNER = 'did:plc:owner1'
const ADMIN = 'did:plc:admin1'
const MEMBER = 'did:plc:member1'
const ALICE = 'did:plc:alice'
const DEF_URI = membershipBadgeDefinitionUri(GROUP)
const OTHER_DEF_URI = `at://did:plc:someapp/${BADGE_DEFINITION_COLLECTION}/3lbcdefghij22`

const CREATE = 'app.certified.group.repo.createRecord'
const PUT = 'app.certified.group.repo.putRecord'
const DELETE = 'app.certified.group.repo.deleteRecord'

const award = (badgeUri: string, subject = ALICE) => ({
  $type: BADGE_AWARD_COLLECTION,
  badge: { uri: badgeUri, cid: 'bafyreigdmqpykrgxyaxtlafqpqhzrb7qy2rh75nldvfd4tucqmqqme5yje' },
  subject: { $type: 'app.certified.defs#did', did: subject },
  createdAt: '2026-12-01T00:00:00.000Z',
})

describe('membership badge records are reserved', () => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>
  let pds: FakePds

  const app = (did: string, verifier: AppContext['authVerifier'] = mockAuth(did)) =>
    request(
      createTestApp({ ...ctx, authVerifier: verifier }, (server, appCtx) => {
        createRecordHandler(server, appCtx)
        putRecordHandler(server, appCtx)
        deleteRecordHandler(server, appCtx)
        memberAddHandler(server, appCtx)
      }),
    )

  /** An API-key principal for `callerDid` holding `scopes`. */
  const keyAuth = (callerDid: string, scopes: string[]) =>
    ({
      ...mockAuth(callerDid),
      xrpcAuth() {
        return async () => ({
          credentials: {
            callerDid,
            groupDid: GROUP,
            legacyAud: false,
            authKind: 'apiKey' as const,
            scopes,
            apiKeyRef: 'key-1',
          },
        })
      },
    }) as unknown as AppContext['authVerifier']

  const denials = () =>
    groupDb
      .selectFrom('group_audit_log')
      .select(['actor_did', 'action', 'detail'])
      .where('result', '=', 'denied')
      .execute()

  /** Publish ALICE's real award through member.add and return its rkey. */
  const publishAliceAward = async () => {
    const res = await app(ADMIN).post('/xrpc/app.certified.group.member.add').send({
      memberDid: ALICE,
      role: 'member',
    })
    expect(res.status).toBe(200)
    await membershipBadgeWorkIdle()
    const [published] = pds.list(BADGE_AWARD_COLLECTION)
    return published
  }

  beforeEach(async () => {
    pds = new FakePds()
    const tc = await createTestContext({ pdsAgents: pds.pool() })
    ctx = tc.ctx
    groupDb = tc.groupDb
    await seedMember(groupDb, OWNER, 'owner')
    await seedMember(groupDb, ADMIN, 'admin', OWNER)
    await seedMember(groupDb, MEMBER, 'member', OWNER)
  })

  it("probe 1: a member cannot forge an award citing the group's membership definition", async () => {
    const res = await app(MEMBER)
      .post(`/xrpc/${CREATE}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(DEF_URI, MEMBER) })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('ReservedRecord')
    expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(0)
    const [denial] = await denials()
    expect(denial).toMatchObject({ actor_did: MEMBER, action: 'createRecord' })
    expect(JSON.parse(denial.detail!)).toMatchObject({ collection: BADGE_AWARD_COLLECTION })
  })

  it('probe 1b: naming the group by handle in the badge URI is refused too', async () => {
    const byHandle = `at://group.example.com/${BADGE_DEFINITION_COLLECTION}/${MEMBERSHIP_BADGE_DEFINITION_RKEY}`
    const res = await app(ADMIN)
      .post(`/xrpc/${CREATE}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(byHandle) })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('ReservedRecord')
  })

  it('probe 2: nobody can plant a membership definition', async () => {
    const planted = buildDefinitionRecord(GROUP, 'Fake', '2026-12-01T00:00:00.000Z')
    // At another key, by a member.
    const elsewhere = await app(MEMBER)
      .post(`/xrpc/${CREATE}`)
      .send({ repo: GROUP, collection: BADGE_DEFINITION_COLLECTION, record: planted })
    expect(elsewhere.status).toBe(403)
    expect(elsewhere.body.error).toBe('ReservedRecord')
    // At the definition's own key, by the owner, even with another badgeType.
    const atKey = await app(OWNER)
      .post(`/xrpc/${PUT}`)
      .send({
        repo: GROUP,
        collection: BADGE_DEFINITION_COLLECTION,
        rkey: MEMBERSHIP_BADGE_DEFINITION_RKEY,
        record: { ...planted, badgeType: 'endorsement' },
      })
    expect(atKey.status).toBe(403)
    expect(atKey.body.error).toBe('ReservedRecord')
    expect(pds.list(BADGE_DEFINITION_COLLECTION)).toHaveLength(0)
  })

  it("probe 3: an admin cannot overwrite a member's real award", async () => {
    const real = await publishAliceAward()
    const res = await app(ADMIN)
      .post(`/xrpc/${PUT}`)
      .send({
        repo: GROUP,
        collection: BADGE_AWARD_COLLECTION,
        rkey: real.rkey,
        record: award(OTHER_DEF_URI),
      })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('ReservedRecord')
    expect(pds.get(BADGE_AWARD_COLLECTION, real.rkey)?.cid).toBe(real.cid)
  })

  it("probe 4: an admin cannot delete a member's real award, nor the definition", async () => {
    const real = await publishAliceAward()
    const awardRes = await app(ADMIN)
      .post(`/xrpc/${DELETE}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, rkey: real.rkey })
    expect(awardRes.status).toBe(403)
    expect(awardRes.body.error).toBe('ReservedRecord')
    expect(pds.get(BADGE_AWARD_COLLECTION, real.rkey)).toBeDefined()

    const defRes = await app(OWNER).post(`/xrpc/${DELETE}`).send({
      repo: GROUP,
      collection: BADGE_DEFINITION_COLLECTION,
      rkey: MEMBERSHIP_BADGE_DEFINITION_RKEY,
    })
    expect(defRes.status).toBe(403)
    expect(defRes.body.error).toBe('ReservedRecord')
    expect(pds.get(BADGE_DEFINITION_COLLECTION, MEMBERSHIP_BADGE_DEFINITION_RKEY)).toBeDefined()
    expect(pds.writes('deleteRecord')).toHaveLength(0)
  })

  it("probe 5: an app's endorsement award still goes through, and can be edited and deleted", async () => {
    const created = await app(MEMBER)
      .post(`/xrpc/${CREATE}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(OTHER_DEF_URI) })
    expect(created.status).toBe(200)
    const rkey = (created.body.uri as string).split('/').pop()!

    const edited = await app(MEMBER)
      .post(`/xrpc/${PUT}`)
      .send({
        repo: GROUP,
        collection: BADGE_AWARD_COLLECTION,
        rkey,
        record: { ...award(OTHER_DEF_URI), note: 'great work' },
      })
    expect(edited.status).toBe(200)

    const deleted = await app(ADMIN)
      .post(`/xrpc/${DELETE}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, rkey })
    expect(deleted.status).toBe(200)
    expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(0)
  })

  describe('the badge URI is parsed, not pattern-matched', () => {
    const DEF = `${BADGE_DEFINITION_COLLECTION}/${MEMBERSHIP_BADGE_DEFINITION_RKEY}`
    // Each of these is read as the group's definition by an AtUri parser, but
    // none is a valid at-uri: refused outright.
    it.each([
      `AT://${GROUP}/${DEF}`,
      `${GROUP}/${DEF}`,
      `at://${GROUP}//${DEF}`,
      `at://${GROUP}/${BADGE_DEFINITION_COLLECTION}//${MEMBERSHIP_BADGE_DEFINITION_RKEY}`,
      `at://${GROUP}/${DEF}#fragment`,
      `at://${GROUP}/${DEF}?query=1`,
      `at://${GROUP}/${DEF}/extra`,
      'not a uri at all',
    ])('refuses an award citing %s as InvalidRequest', async (uri) => {
      const res = await app(MEMBER)
        .post(`/xrpc/${CREATE}`)
        .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(uri, MEMBER) })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('InvalidRequest')
      expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(0)
      const [denial] = await denials()
      expect(JSON.parse(denial.detail!)).toMatchObject({
        reason: 'badge.uri is not a valid at-uri',
      })
    })

    it.each([
      `at://${GROUP}/${DEF}`,
      `at://group.example.com/${DEF}`,
      `at://any.handle.example/${DEF}`,
    ])('refuses an award citing the definition as %s with ReservedRecord', async (uri) => {
      const res = await app(MEMBER)
        .post(`/xrpc/${CREATE}`)
        .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(uri, MEMBER) })
      expect(res.status).toBe(403)
      expect(res.body.error).toBe('ReservedRecord')
    })

    it('allows an award whose badge names no URI: it cites no definition', async () => {
      const res = await app(MEMBER)
        .post(`/xrpc/${CREATE}`)
        .send({
          repo: GROUP,
          collection: BADGE_AWARD_COLLECTION,
          record: { ...award(DEF_URI), badge: { cid: 'x' } },
        })
      expect(res.status).toBe(200)
    })

    it("allows an award citing another group's membership definition by its DID", async () => {
      const res = await app(MEMBER)
        .post(`/xrpc/${CREATE}`)
        .send({
          repo: GROUP,
          collection: BADGE_AWARD_COLLECTION,
          record: award(`at://did:plc:othergroup/${DEF}`),
        })
      expect(res.status).toBe(200)
    })

    it("allows an award citing a non-membership definition in the group's own repo", async () => {
      const def = await app(MEMBER)
        .post(`/xrpc/${CREATE}`)
        .send({
          repo: GROUP,
          collection: BADGE_DEFINITION_COLLECTION,
          record: { ...buildDefinitionRecord(GROUP, 'x', 'y'), badgeType: 'endorsement' },
        })
      expect(def.status).toBe(200)
      expect(def.body.uri).toMatch(new RegExp(`^at://${GROUP}/${BADGE_DEFINITION_COLLECTION}/`))
      const res = await app(MEMBER)
        .post(`/xrpc/${CREATE}`)
        .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(def.body.uri) })
      expect(res.status).toBe(200)
    })
  })

  it('a member-written award the service does not track can be deleted by an admin', async () => {
    // Planted through the repo endpoints before they refused membership awards.
    pds.put(BADGE_AWARD_COLLECTION, '3kaaaaaaaaa2a', award(DEF_URI, MEMBER))
    const res = await app(ADMIN)
      .post(`/xrpc/${DELETE}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, rkey: '3kaaaaaaaaa2a' })
    expect(res.status).toBe(200)
    expect(pds.list(BADGE_AWARD_COLLECTION)).toHaveLength(0)
  })

  it('refuses createRecord at the definition key or at a tracked award key', async () => {
    const real = await publishAliceAward()
    const atDefinitionKey = await app(OWNER)
      .post(`/xrpc/${CREATE}`)
      .send({
        repo: GROUP,
        collection: BADGE_DEFINITION_COLLECTION,
        rkey: MEMBERSHIP_BADGE_DEFINITION_RKEY,
        record: { ...buildDefinitionRecord(GROUP, 'x', 'y'), badgeType: 'endorsement' },
      })
    expect(atDefinitionKey.status).toBe(403)
    expect(atDefinitionKey.body.error).toBe('ReservedRecord')
    const atAwardKey = await app(OWNER)
      .post(`/xrpc/${CREATE}`)
      .send({
        repo: GROUP,
        collection: BADGE_AWARD_COLLECTION,
        rkey: real.rkey,
        record: award(OTHER_DEF_URI),
      })
    expect(atAwardKey.status).toBe(403)
    expect(atAwardKey.body.error).toBe('ReservedRecord')
  })

  it('a non-membership definition can still be created by an app', async () => {
    const res = await app(MEMBER)
      .post(`/xrpc/${CREATE}`)
      .send({
        repo: GROUP,
        collection: BADGE_DEFINITION_COLLECTION,
        record: { ...buildDefinitionRecord(GROUP, 'x', 'y'), badgeType: 'endorsement' },
      })
    expect(res.status).toBe(200)
  })

  it('an API key with matching repo: scopes is refused the same way, attributed to the key', async () => {
    const real = await publishAliceAward()
    const scopes = [
      `repo:${BADGE_AWARD_COLLECTION}?action=create`,
      `repo:${BADGE_AWARD_COLLECTION}?action=update`,
      `repo:${BADGE_AWARD_COLLECTION}?action=delete`,
    ]
    const forged = await app(OWNER, keyAuth(OWNER, scopes))
      .post(`/xrpc/${CREATE}?repo=${GROUP}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, record: award(DEF_URI) })
    expect(forged.status).toBe(403)
    expect(forged.body.error).toBe('ReservedRecord')

    const deleted = await app(OWNER, keyAuth(OWNER, scopes))
      .post(`/xrpc/${DELETE}?repo=${GROUP}`)
      .send({ repo: GROUP, collection: BADGE_AWARD_COLLECTION, rkey: real.rkey })
    expect(deleted.status).toBe(403)

    const keyed = (await denials()).map((d) => JSON.parse(d.detail!) as { apiKeyRef?: string })
    expect(keyed.every((d) => d.apiKeyRef === 'key-1')).toBe(true)
    expect(keyed).toHaveLength(2)
  })
})
