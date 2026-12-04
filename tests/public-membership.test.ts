import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import type { Kysely } from 'kysely'
import {
  createTestContext,
  createTestApp,
  mockAuth,
  seedMember,
  TEST_ADMIN_PASSWORD,
} from './helpers/mock-server.js'
import { fakeRepo } from './helpers/fake-repo.js'
import memberAdd from '../src/api/member/add.js'
import memberRemove from '../src/api/member/remove.js'
import memberList from '../src/api/member/list.js'
import memberUpdate from '../src/api/member/update.js'
import settingsGet from '../src/api/settings/get.js'
import settingsSet from '../src/api/settings/set.js'
import adminSyncMemberships from '../src/api/admin/syncMemberships.js'
import createRecord from '../src/api/repo/createRecord.js'
import putRecord from '../src/api/repo/putRecord.js'
import deleteRecord from '../src/api/repo/deleteRecord.js'
import { finalizeGroup } from '../src/api/group/finalize.js'
import { publishes } from '../src/membership/publish.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const GROUP = 'did:plc:testgroup'
const OWNER = 'did:plc:owner'
const ADMIN = 'did:plc:admin'
const MEMBER = 'did:plc:member'
const ALICE = 'did:plc:alice'
const BOB = 'did:plc:bob'
const DEFINITION = 'app.certified.badge.definition'
const AWARD = 'app.certified.badge.award'

describe('public membership', () => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>
  let globalDb: Kysely<GlobalDatabase>
  let repo: ReturnType<typeof fakeRepo>

  const as = (did: string) => {
    const app = createTestApp({ ...ctx, authVerifier: mockAuth(did) }, (server, appCtx) => {
      memberAdd(server, appCtx)
      memberRemove(server, appCtx)
      memberList(server, appCtx)
      memberUpdate(server, appCtx)
      settingsGet(server, appCtx)
      settingsSet(server, appCtx)
      adminSyncMemberships(server, appCtx)
      createRecord(server, appCtx)
      putRecord(server, appCtx)
      deleteRecord(server, appCtx)
    })
    const post = (nsid: string, body: object) =>
      request(app)
        .post(`/xrpc/${nsid}`)
        .send({ repo: GROUP, ...body })
    return {
      add: (body: object) => post('app.certified.group.member.add', { role: 'member', ...body }),
      update: (body: object) => post('app.certified.group.member.update', body),
      remove: (body: object) => post('app.certified.group.member.remove', body),
      setVisibility: (memberVisibility: string) =>
        post('app.certified.group.settings.set', { memberVisibility }),
      getSettings: () => request(app).get(`/xrpc/app.certified.group.settings.get?repo=${GROUP}`),
      list: () => request(app).get(`/xrpc/app.certified.group.member.list?repo=${GROUP}`),
      post,
      admin: (body: object) =>
        request(app)
          .post('/xrpc/app.certified.group.admin.syncMemberships')
          .set(
            'Authorization',
            `Basic ${Buffer.from(`admin:${TEST_ADMIN_PASSWORD}`).toString('base64')}`,
          )
          .send(body),
    }
  }

  type Award = {
    uri: string
    subject: { did: string }
    note?: string
    validFrom?: string
    validUntil?: string
    createdAt?: string
    [key: string]: unknown
  }
  const awards = (): Award[] =>
    repo.inCollection(AWARD).map(([uri, value]) => ({ uri, ...value }) as Award)
  const awardFor = (did: string) => awards().find((a) => a.subject.did === did)
  const awardRows = () => groupDb.selectFrom('membership_awards').selectAll().execute()
  const onRoster = async (did: string) =>
    (await groupDb
      .selectFrom('group_members')
      .select('member_did')
      .where('member_did', '=', did)
      .executeTakeFirst()) !== undefined

  beforeEach(async () => {
    repo = fakeRepo()
    const test = await createTestContext({ pdsAgents: repo.pdsAgents as any })
    ctx = test.ctx
    groupDb = test.groupDb
    globalDb = test.globalDb
    await seedMember(groupDb, OWNER, 'owner')
    await seedMember(groupDb, ADMIN, 'admin')
  })

  afterEach(async () => {
    await groupDb.destroy()
  })

  describe('visibility rule', () => {
    it('publishes every member when public, chosen ones when perMember, none when private', () => {
      expect(publishes('public', false)).toBe(true)
      expect(publishes('perMember', true)).toBe(true)
      expect(publishes('perMember', false)).toBe(false)
      expect(publishes('private', true)).toBe(false)
    })
  })

  describe('member.add', () => {
    it('publishes a self-issued membership definition and an award for the new member', async () => {
      const res = await as(ADMIN).add({ memberDid: ALICE, note: 'Programme lead' })

      expect(res.status).toBe(200)
      expect(res.body.public).toBe(true)
      expect(res.body.note).toBe('Programme lead')

      const definitions = repo.inCollection(DEFINITION)
      expect(definitions).toHaveLength(1)
      const [definitionUri, definition] = definitions[0]
      expect(definition).toMatchObject({
        badgeType: 'membership',
        allowedIssuers: [{ did: GROUP }],
      })

      const award = awardFor(ALICE)!
      expect(res.body.awardUri).toBe(award.uri)
      expect(award).toMatchObject({
        $type: AWARD,
        badge: { uri: definitionUri, cid: `cid-${definitionUri}` },
        subject: { $type: 'app.certified.defs#did', did: ALICE },
        note: 'Programme lead',
      })
      expect(award.validFrom).toBeDefined()
      expect(award.validUntil).toBeUndefined()
    })

    it('reuses the definition for later members', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      await as(ADMIN).add({ memberDid: BOB })

      expect(repo.inCollection(DEFINITION)).toHaveLength(1)
      expect(awards()).toHaveLength(2)
      expect(awardFor(BOB)!.note).toBeUndefined()
    })

    it('in perMember mode publishes only when public is not false', async () => {
      await as(OWNER).setVisibility('perMember')
      const before = awards().length

      const hidden = await as(ADMIN).add({ memberDid: ALICE, public: false })
      const shown = await as(ADMIN).add({ memberDid: BOB })

      expect(hidden.body.public).toBe(false)
      expect(hidden.body.awardUri).toBeUndefined()
      expect(shown.body.awardUri).toBeDefined()
      expect(awards()).toHaveLength(before + 1)
    })

    it('publishes nothing in private mode', async () => {
      await as(OWNER).setVisibility('private')

      const res = await as(ADMIN).add({ memberDid: ALICE })

      expect(res.status).toBe(200)
      expect(res.body.awardUri).toBeUndefined()
      expect(awards()).toHaveLength(0)
    })

    it('takes the member off the roster again when the award cannot be written', async () => {
      repo.failOn('applyWrites')

      const res = await as(ADMIN).add({ memberDid: ALICE })

      expect(res.status).toBe(502)
      expect(await onRoster(ALICE)).toBe(false)
      expect(await awardRows()).toHaveLength(0)

      const retry = await as(ADMIN).add({ memberDid: ALICE })
      expect(retry.status).toBe(200)
      expect(awards()).toHaveLength(1)
    })

    it('cleans up an award that landed even though the write failed', async () => {
      repo.failOn('applyWrites', { land: true })

      const res = await as(ADMIN).add({ memberDid: ALICE })

      expect(res.status).toBe(502)
      expect(awards()).toHaveLength(0)
    })

    it('still refuses a duplicate member without publishing twice', async () => {
      await as(ADMIN).add({ memberDid: ALICE })

      const res = await as(ADMIN).add({ memberDid: ALICE })

      expect(res.status).toBe(409)
      expect(await onRoster(ALICE)).toBe(true)
      expect(awards()).toHaveLength(1)
    })
  })

  describe('member.update', () => {
    beforeEach(async () => {
      await as(ADMIN).add({ memberDid: ALICE, note: 'Volunteer' })
    })

    it('rewrites the award in place when the role title changes', async () => {
      const before = awardFor(ALICE)!

      const res = await as(ADMIN).update({ memberDid: ALICE, note: 'Programme lead' })

      expect(res.status).toBe(200)
      expect(res.body.note).toBe('Programme lead')
      const after = awardFor(ALICE)!
      expect(after.uri).toBe(before.uri)
      expect(after.note).toBe('Programme lead')
      expect(after.createdAt).toBe(before.createdAt)
    })

    it('clears the role title with an empty string', async () => {
      await as(ADMIN).update({ memberDid: ALICE, note: '' })

      expect(awardFor(ALICE)!.note).toBeUndefined()
    })

    it('withdraws and republishes the award with the publish choice in perMember mode', async () => {
      await as(OWNER).setVisibility('perMember')

      await as(ADMIN).update({ memberDid: ALICE, public: false })
      expect(awardFor(ALICE)).toBeUndefined()

      const res = await as(ADMIN).update({ memberDid: ALICE, public: true })
      expect(res.body.awardUri).toBe(awardFor(ALICE)!.uri)
    })

    it('keeps publishing in public mode whatever the member choice', async () => {
      const res = await as(ADMIN).update({ memberDid: ALICE, public: false })

      expect(res.body.public).toBe(false)
      expect(res.body.awardUri).toBeDefined()
    })

    it('lets the owner update themselves', async () => {
      const res = await as(OWNER).update({ memberDid: OWNER, note: 'Founder' })

      expect(res.status).toBe(200)
      expect(awardFor(OWNER)!.note).toBe('Founder')
    })

    it('refuses an admin updating another admin, and plain members', async () => {
      await seedMember(groupDb, 'did:plc:admin2', 'admin')
      await seedMember(groupDb, MEMBER, 'member')

      expect((await as(ADMIN).update({ memberDid: 'did:plc:admin2', note: 'x' })).status).toBe(403)
      expect((await as(MEMBER).update({ memberDid: MEMBER, note: 'x' })).status).toBe(403)
    })

    it('returns 404 for someone not on the roster', async () => {
      expect((await as(ADMIN).update({ memberDid: BOB, note: 'x' })).status).toBe(404)
    })

    it('keeps the change and retries publishing when the call is repeated', async () => {
      repo.failOn('applyWrites')
      const failed = await as(ADMIN).update({ memberDid: ALICE, note: 'Treasurer' })
      expect(failed.status).toBe(502)
      expect(awardFor(ALICE)!.note).toBe('Volunteer')

      const retried = await as(ADMIN).update({ memberDid: ALICE })
      expect(retried.status).toBe(200)
      expect(awardFor(ALICE)!.note).toBe('Treasurer')
    })
  })

  describe('member.remove', () => {
    beforeEach(async () => {
      await as(ADMIN).add({ memberDid: ALICE })
    })

    it('ends the award and keeps it as a record of the past membership', async () => {
      const res = await as(ADMIN).remove({ memberDid: ALICE })

      expect(res.status).toBe(200)
      expect(await onRoster(ALICE)).toBe(false)
      const award = awardFor(ALICE)!
      expect(award.validUntil).toBeDefined()
      const [row] = (await awardRows()).filter((r) => r.member_did === ALICE)
      expect(row.ended_at).not.toBeNull()
    })

    it('writes a new award when the member is added again, and erases every period on request', async () => {
      await as(ADMIN).remove({ memberDid: ALICE })
      await as(ADMIN).add({ memberDid: ALICE })
      expect(awards().filter((a) => a.subject.did === ALICE)).toHaveLength(2)

      const res = await as(ADMIN).remove({ memberDid: ALICE, eraseHistory: true })

      expect(res.status).toBe(200)
      expect(awards().filter((a) => a.subject.did === ALICE)).toHaveLength(0)
      expect((await awardRows()).filter((r) => r.member_did === ALICE)).toHaveLength(0)
    })

    it('lets a member leave and erase their own membership', async () => {
      const res = await as(ALICE).remove({ memberDid: ALICE, eraseHistory: true })

      expect(res.status).toBe(200)
      expect(awardFor(ALICE)).toBeUndefined()
    })

    it('keeps the member when the award cannot be ended', async () => {
      repo.failOn('applyWrites')

      const res = await as(ADMIN).remove({ memberDid: ALICE })

      expect(res.status).toBe(502)
      expect(await onRoster(ALICE)).toBe(true)
      expect(awardFor(ALICE)!.validUntil).toBeUndefined()
    })

    it('removes a member who has no award', async () => {
      await as(OWNER).setVisibility('private')

      const res = await as(ADMIN).remove({ memberDid: ALICE })

      expect(res.status).toBe(200)
      expect(await onRoster(ALICE)).toBe(false)
    })
  })

  describe('settings', () => {
    it('defaults to public and is readable by any member', async () => {
      await seedMember(groupDb, MEMBER, 'member')

      const res = await as(MEMBER).getSettings()

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ memberVisibility: 'public' })
    })

    it('withdraws every award when the group goes private and republishes when it goes public', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      await as(ADMIN).add({ memberDid: BOB })

      const priv = await as(ADMIN).setVisibility('private')
      expect(priv.body).toEqual({ memberVisibility: 'private' })
      expect(awards()).toHaveLength(0)
      expect(await awardRows()).toHaveLength(0)

      await as(ADMIN).setVisibility('public')
      // Owner, admin, Alice and Bob.
      expect(awards()).toHaveLength(4)
      expect(repo.inCollection(DEFINITION)).toHaveLength(1)
    })

    it('in perMember mode keeps only the members chosen to be public', async () => {
      await as(ADMIN).add({ memberDid: ALICE, public: false })
      await as(ADMIN).add({ memberDid: BOB })

      await as(ADMIN).setVisibility('perMember')

      expect(awardFor(ALICE)).toBeUndefined()
      expect(awardFor(BOB)).toBeDefined()
    })

    it('refuses plain members and unknown values', async () => {
      await seedMember(groupDb, MEMBER, 'member')

      expect((await as(MEMBER).setVisibility('private')).status).toBe(403)
      const bad = await as(ADMIN).setVisibility('everyone')
      expect(bad.status).toBe(400)
      expect(bad.body.error).toBe('InvalidVisibility')
    })

    it('publishes in batches', async () => {
      await as(OWNER).setVisibility('private')
      for (let i = 0; i < 120; i++) await seedMember(groupDb, `did:plc:m${i}`, 'member')

      await as(OWNER).setVisibility('public')

      expect(awards()).toHaveLength(122)
      expect(repo.calls.filter((c) => c.method === 'applyWrites').length).toBeGreaterThanOrEqual(2)
    })
  })

  describe('member.list', () => {
    it('shows each member’s publish choice, role title and award', async () => {
      await as(OWNER).setVisibility('perMember')
      await as(ADMIN).add({ memberDid: ALICE, note: 'Gardener' })
      await as(ADMIN).add({ memberDid: BOB, public: false })

      const res = await as(ADMIN).list()

      const byDid = Object.fromEntries(res.body.members.map((m: any) => [m.did, m]))
      expect(byDid[ALICE]).toMatchObject({ public: true, note: 'Gardener' })
      expect(byDid[ALICE].awardUri).toBe(awardFor(ALICE)!.uri)
      expect(byDid[BOB].public).toBe(false)
      expect(byDid[BOB].awardUri).toBeUndefined()
    })
  })

  describe('the group service alone writes membership records', () => {
    let definitionUri: string
    let awardUri: string

    beforeEach(async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      definitionUri = repo.inCollection(DEFINITION)[0][0]
      awardUri = awardFor(ALICE)!.uri
    })

    const rkeyOf = (uri: string) => uri.split('/').pop()!

    it('refuses a new membership definition', async () => {
      const res = await as(ADMIN).post('com.atproto.repo.createRecord', {
        collection: DEFINITION,
        record: { badgeType: 'membership', title: 'Member', createdAt: new Date().toISOString() },
      })
      expect(res.status).toBe(403)
      const audit = await groupDb
        .selectFrom('group_audit_log')
        .selectAll()
        .where('result', '=', 'denied')
        .execute()
      expect(audit.at(-1)?.collection).toBe(DEFINITION)
    })

    it('refuses an award of the group’s membership badge', async () => {
      const res = await as(ALICE).post('com.atproto.repo.createRecord', {
        collection: AWARD,
        record: {
          badge: { uri: definitionUri, cid: 'x' },
          subject: { $type: 'app.certified.defs#did', did: BOB },
          createdAt: new Date().toISOString(),
        },
      })
      expect(res.status).toBe(403)
    })

    it('refuses editing or deleting the published records, even for admins', async () => {
      const put = await as(OWNER).post('com.atproto.repo.putRecord', {
        collection: AWARD,
        rkey: rkeyOf(awardUri),
        record: { badge: { uri: 'at://x/y/z', cid: 'x' }, subject: BOB },
      })
      const delAward = await as(OWNER).post('com.atproto.repo.deleteRecord', {
        collection: AWARD,
        rkey: rkeyOf(awardUri),
      })
      const delDefinition = await as(OWNER).post('com.atproto.repo.deleteRecord', {
        collection: DEFINITION,
        rkey: rkeyOf(definitionUri),
      })
      expect([put.status, delAward.status, delDefinition.status]).toEqual([403, 403, 403])
      expect(awardFor(ALICE)).toBeDefined()
    })

    it('still allows other badges', async () => {
      const definition = await as(ADMIN).post('com.atproto.repo.createRecord', {
        collection: DEFINITION,
        record: { badgeType: 'recognition', title: 'Star', createdAt: new Date().toISOString() },
      })
      const award = await as(ADMIN).post('com.atproto.repo.createRecord', {
        collection: AWARD,
        record: {
          badge: { uri: 'at://did:plc:testgroup/app.certified.badge.definition/other', cid: 'x' },
          subject: { $type: 'app.certified.defs#did', did: BOB },
          createdAt: new Date().toISOString(),
        },
      })
      expect([definition.status, award.status]).toEqual([200, 200])
    })
  })

  describe('admin.syncMemberships', () => {
    it('publishes awards for members who joined before public membership', async () => {
      await seedMember(groupDb, ALICE, 'member')

      const res = await as(OWNER).admin({ repo: GROUP })

      expect(res.status).toBe(200)
      expect(res.body.groups).toEqual([{ did: GROUP, ok: true }])
      expect(
        awards()
          .map((a) => a.subject.did)
          .sort(),
      ).toEqual([ADMIN, ALICE, OWNER].sort())
    })

    it('pages through groups and reports the ones that fail', async () => {
      for (const did of ['did:plc:g1', 'did:plc:g2', 'did:plc:g3']) {
        await globalDb
          .insertInto('groups')
          .values({ did, pds_url: 'https://pds.example.com', encrypted_app_password: 'x' })
          .execute()
      }
      // The test groups share one database, so the first sync does the work.
      repo.failOn('createRecord', { groupDid: 'did:plc:g1' })

      const first = await as(OWNER).admin({ limit: 2 })
      expect(first.body.groups.map((g: any) => [g.did, g.ok])).toEqual([
        ['did:plc:g1', false],
        ['did:plc:g2', true],
      ])
      expect(first.body.groups[0].error).toBeDefined()

      const second = await as(OWNER).admin({ limit: 2, cursor: first.body.cursor })
      expect(second.body.groups.map((g: any) => g.did)).toEqual(['did:plc:g3'])
      expect(second.body.cursor).toBeUndefined()
    })

    it('ends an open award whose member is no longer on the roster', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      await groupDb.deleteFrom('group_members').where('member_did', '=', ALICE).execute()

      await as(OWNER).admin({ repo: GROUP })

      expect(awardFor(ALICE)!.validUntil).toBeDefined()
    })

    it('rejects unknown groups and missing credentials', async () => {
      const unknown = await as(OWNER).admin({ repo: 'did:plc:nope' })
      expect(unknown.status).toBe(404)
      expect(unknown.body.error).toBe('UnknownGroup')

      const app = createTestApp(ctx, (server, appCtx) => adminSyncMemberships(server, appCtx))
      const anon = await request(app)
        .post('/xrpc/app.certified.group.admin.syncMemberships')
        .send({})
      expect(anon.status).toBe(401)
    })
  })

  // Someone with the group account's own credentials (its owner has its
  // password from registration) can write to its repo on the PDS directly,
  // past the service and its guard. The service must cope with what it finds.
  describe('records changed outside the service', () => {
    const removeFromPds = (uri: string) => repo.records.delete(uri)
    const definitionUri = () => repo.inCollection(DEFINITION)[0][0]

    it('restores a deleted award, unchanged, when the group lists everyone', async () => {
      await as(ADMIN).add({ memberDid: ALICE, note: 'Programme lead' })
      const before = awardFor(ALICE)!
      removeFromPds(before.uri)

      const res = await as(ADMIN).update({ memberDid: ALICE })

      expect(res.status).toBe(200)
      // Same URI and content: the same CID, which the acceptance names.
      expect(awardFor(ALICE)).toEqual(before)
      expect(awards()).toHaveLength(1)
      expect(res.body.awardUri).toBe(before.uri)
    })

    describe('where the group decides per member, a deleted award is that decision', () => {
      beforeEach(async () => {
        await as(ADMIN).setVisibility('perMember')
        await as(ADMIN).add({ memberDid: ALICE })
        await as(ADMIN).add({ memberDid: BOB })
      })

      it('stops listing the member, without writing the award back', async () => {
        const deleted = awardFor(ALICE)!.uri
        removeFromPds(deleted)

        const res = await as(ADMIN).update({ memberDid: ALICE })

        expect(res.status).toBe(200)
        expect(res.body.public).toBe(false)
        expect(res.body.awardUri).toBeUndefined()
        expect(awardFor(ALICE)).toBeUndefined()
        expect(awardFor(BOB)).toBeDefined()
        const entry = await groupDb
          .selectFrom('group_audit_log')
          .selectAll()
          .where('action', '=', 'member.update')
          .where('actor_did', '=', GROUP)
          .executeTakeFirst()
        expect(JSON.parse(entry!.detail!)).toMatchObject({
          memberDid: ALICE,
          public: false,
          rkey: deleted.split('/').pop(),
        })
      })

      it('lets a later request list the member again, with a new award', async () => {
        const deleted = awardFor(ALICE)!.uri
        removeFromPds(deleted)

        const res = await as(ADMIN).update({ memberDid: ALICE, public: true })

        expect(res.status).toBe(200)
        expect(res.body.public).toBe(true)
        expect(awardFor(ALICE)).toBeDefined()
        expect(awardFor(ALICE)!.uri).not.toBe(deleted)
      })

      it('finds the deletion when the whole group is synced', async () => {
        removeFromPds(awardFor(ALICE)!.uri)

        await as(ADMIN).admin({ repo: GROUP })

        const members = (await as(ADMIN).list()).body.members as Array<{
          did: string
          public: boolean
        }>
        expect(members.find((m) => m.did === ALICE)?.public).toBe(false)
        expect(members.find((m) => m.did === BOB)?.public).toBe(true)
        expect(awardFor(ALICE)).toBeUndefined()
      })

      it('lists the member again when the group goes on to list everyone', async () => {
        removeFromPds(awardFor(ALICE)!.uri)

        await as(ADMIN).setVisibility('public')

        expect(awardFor(ALICE)).toBeDefined()
        expect(awardFor(BOB)).toBeDefined()
      })
    })

    it('removes a member whose award was deleted', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      removeFromPds(awardFor(ALICE)!.uri)

      const res = await as(ADMIN).remove({ memberDid: ALICE })

      expect(res.status).toBe(200)
      expect(await onRoster(ALICE)).toBe(false)
      expect(await awardRows()).toEqual([])
      expect(awards()).toEqual([])
    })

    it('removes a member erasing history when some of their awards were deleted', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      await as(ADMIN).remove({ memberDid: ALICE })
      await as(ADMIN).add({ memberDid: ALICE })
      const [ended] = awards().filter((a) => a.validUntil)
      removeFromPds(ended.uri)

      const res = await as(ADMIN).remove({ memberDid: ALICE, eraseHistory: true })

      expect(res.status).toBe(200)
      expect(await onRoster(ALICE)).toBe(false)
      expect(awards()).toEqual([])
      expect(await awardRows()).toEqual([])
    })

    it('withdraws everyone when the group goes private, though one award was deleted', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      await as(ADMIN).add({ memberDid: BOB })
      removeFromPds(awardFor(ALICE)!.uri)

      const res = await as(ADMIN).setVisibility('private')

      expect(res.status).toBe(200)
      expect(awards()).toEqual([])
      expect(await awardRows()).toEqual([])
    })

    it('stops listing a member whose deleted award is no longer wanted', async () => {
      await as(ADMIN).setVisibility('perMember')
      await as(ADMIN).add({ memberDid: ALICE })
      removeFromPds(awardFor(ALICE)!.uri)

      const res = await as(ADMIN).update({ memberDid: ALICE, public: false })

      expect(res.status).toBe(200)
      expect(res.body.awardUri).toBeUndefined()
      expect(awardFor(ALICE)).toBeUndefined()
      expect((await awardRows()).filter((row) => row.member_did === ALICE)).toEqual([])
    })

    it('puts back an award someone edited', async () => {
      await as(ADMIN).add({ memberDid: ALICE, note: 'Programme lead' })
      const before = awardFor(ALICE)!
      repo.records.set(before.uri, {
        ...repo.records.get(before.uri),
        subject: { $type: 'app.certified.defs#did', did: BOB },
        note: 'Founder',
      })

      const res = await as(ADMIN).admin({ repo: GROUP })

      expect(res.status).toBe(200)
      expect(res.body.groups).toEqual([{ did: GROUP, ok: true }])
      expect(awardFor(ALICE)).toEqual(before)
      expect(awardFor(BOB)).toBeUndefined()
    })

    it('finds deleted awards across the whole group when syncing', async () => {
      for (const did of [ALICE, BOB, MEMBER]) await as(ADMIN).add({ memberDid: did })
      const before = awards()
      for (const award of before) removeFromPds(award.uri)

      const res = await as(ADMIN).admin({ repo: GROUP })

      expect(res.body.groups).toEqual([{ did: GROUP, ok: true }])
      // The three are back as they were (the seeded owner and admin get theirs too).
      for (const award of before) expect(awardFor(award.subject.did)).toEqual(award)
      expect(awards()).toHaveLength(5)
      // One listing of the group's awards, not a read per award.
      expect(
        repo.calls.filter(
          (c) =>
            c.method === 'getRecord' &&
            c.input &&
            (c.input as { collection: string }).collection === AWARD,
        ),
      ).toEqual([])
    })

    it('restores a deleted membership definition, unchanged, so every award still refers to it', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      const uri = definitionUri()
      const definition = repo.records.get(uri)
      removeFromPds(uri)

      const res = await as(ADMIN).admin({ repo: GROUP })

      expect(res.body.groups).toEqual([{ did: GROUP, ok: true }])
      expect(repo.inCollection(DEFINITION)).toEqual([[uri, definition]])
    })

    it('puts back an edited membership definition', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      const uri = definitionUri()
      const definition = repo.records.get(uri)
      repo.records.set(uri, { ...definition, allowedIssuers: [{ did: 'did:plc:mallory' }] })

      await as(ADMIN).add({ memberDid: BOB })

      expect(repo.records.get(uri)).toEqual(definition)
    })

    it('fails without writing when the PDS cannot say whether an award exists', async () => {
      await as(ADMIN).add({ memberDid: ALICE })
      const before = new Map(repo.records)
      repo.failOn('getRecord')

      const res = await as(ADMIN).remove({ memberDid: ALICE })

      expect(res.status).toBe(502)
      expect(await onRoster(ALICE)).toBe(true)
      expect(repo.records).toEqual(before)
    })
  })

  describe('group creation', () => {
    it('publishes the owner’s membership, and still creates the group if that fails', async () => {
      const fresh = await createTestContext({ pdsAgents: repo.pdsAgents as any })
      await finalizeGroup(fresh.ctx, {
        groupDid: GROUP,
        pdsUrl: 'https://pds.example.com',
        appPassword: 'pw',
        ownerDid: 'did:plc:founder',
        recoveryKeyMaterial: null,
        action: 'group.register',
        handle: 'g.example.com',
      })
      expect(awardFor('did:plc:founder')).toBeDefined()

      const failing = await createTestContext({ pdsAgents: repo.pdsAgents as any })
      repo.failOn('applyWrites')
      await finalizeGroup(failing.ctx, {
        groupDid: 'did:plc:other',
        pdsUrl: 'https://pds.example.com',
        appPassword: 'pw',
        ownerDid: 'did:plc:founder2',
        recoveryKeyMaterial: null,
        action: 'group.register',
        handle: 'h.example.com',
      })
      const owner = await failing.groupDb
        .selectFrom('group_members')
        .select('role')
        .where('member_did', '=', 'did:plc:founder2')
        .executeTakeFirst()
      expect(owner?.role).toBe('owner')
    })
  })
})
