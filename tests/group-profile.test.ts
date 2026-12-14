import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import type { Kysely } from 'kysely'
import {
  createTestContext,
  createTestApp,
  seedMember,
  seedAuthorship,
} from './helpers/mock-server.js'
import createRecord from '../src/api/repo/createRecord.js'
import putRecord from '../src/api/repo/putRecord.js'
import deleteRecord from '../src/api/repo/deleteRecord.js'
import applyWrites from '../src/api/repo/applyWrites.js'
import { isGroupProfile } from '../src/rbac/permissions.js'
import type { AppContext } from '../src/context.js'
import type { GroupDatabase } from '../src/db/schema.js'

const GROUP = 'did:plc:testgroup'
const CALLER = 'did:plc:testuser' // the default mock auth caller
const PROFILES = [
  'app.bsky.actor.profile',
  'app.certified.actor.profile',
  'app.certified.actor.organization',
]
const record = (collection: string) => ({ $type: collection, displayName: 'Group' })
const uriOf = (collection: string, rkey = 'self') => `at://${GROUP}/${collection}/${rkey}`

/** An AuthVerifier mock that authenticates every call as an API key with these scopes. */
function apiKeyAuth(scopes: string[]) {
  return {
    resolveRepoToGroup: async () => GROUP,
    xrpcAuth: () => async () => ({
      credentials: {
        callerDid: CALLER,
        groupDid: GROUP,
        legacyAud: false,
        authKind: 'apiKey' as const,
        scopes,
        apiKeyRef: 'ref1',
      },
    }),
  } as unknown as AppContext['authVerifier']
}

describe('isGroupProfile', () => {
  it.each(PROFILES)('matches %s', (collection) => {
    expect(isGroupProfile(collection)).toBe(true)
  })

  it('does not match other collections', () => {
    expect(isGroupProfile('app.bsky.feed.post')).toBe(false)
  })
})

describe.each(PROFILES)('the group profile record %s', (collection) => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>
  let app: Express
  let forwarded: boolean

  beforeEach(async () => {
    forwarded = false
    const test = await createTestContext()
    ctx = test.ctx
    groupDb = test.groupDb
    await seedMember(groupDb, CALLER, 'member')
    // A PDS that answers with the URI of the key it was asked to write.
    const written = async (input: { rkey?: string }) => {
      forwarded = true
      return { data: { uri: uriOf(collection, input.rkey), cid: 'bafytest' } }
    }
    ctx.pdsAgents = {
      withAgent: async (_did: string, fn: (a: unknown) => unknown) =>
        fn({
          com: {
            atproto: {
              repo: {
                createRecord: written,
                putRecord: written,
                deleteRecord: async () => {
                  forwarded = true
                  return { data: {} }
                },
                applyWrites: async (input: { writes: { $type: string; rkey?: string }[] }) => {
                  forwarded = true
                  const results = input.writes.map((w) =>
                    w.$type.endsWith('#delete')
                      ? { $type: 'com.atproto.repo.applyWrites#deleteResult' }
                      : {
                          $type: `${w.$type}Result`,
                          uri: uriOf(collection, w.rkey),
                          cid: 'bafytest',
                        },
                  )
                  return { data: { results } }
                },
              },
            },
          },
        }),
    } as never
    app = createTestApp(ctx, (s, c) => {
      createRecord(s, c)
      putRecord(s, c)
      deleteRecord(s, c)
      applyWrites(s, c)
    })
  })

  const call = (method: string, body: object) =>
    request(app)
      .post(`/xrpc/app.certified.group.repo.${method}`)
      .send({ repo: GROUP, ...body })

  const batch = (action: 'create' | 'update' | 'delete') => ({
    writes: [
      {
        $type: `app.certified.group.repo.applyWrites#${action}`,
        collection,
        rkey: 'self',
        ...(action === 'delete' ? {} : { value: record(collection) }),
      },
    ],
  })

  const requests = () => ({
    createRecord: { collection, rkey: 'self', record: record(collection) },
    putRecord: { collection, rkey: 'self', record: record(collection) },
    deleteRecord: { collection, rkey: 'self' },
    'applyWrites#create': batch('create'),
    'applyWrites#update': batch('update'),
    'applyWrites#delete': batch('delete'),
  })
  const methodOf = (key: string) => key.split('#')[0]

  it.each([
    'createRecord',
    'putRecord',
    'deleteRecord',
    'applyWrites#create',
    'applyWrites#update',
    'applyWrites#delete',
  ] as const)('refuses a member on %s and sends nothing', async (method) => {
    const res = await call(methodOf(method), requests()[method])
    expect(res.status).toBe(403)
    expect(forwarded).toBe(false)
  })

  it('audits a refused create with its rkey', async () => {
    await call('createRecord', requests().createRecord)
    const denied = await groupDb
      .selectFrom('group_audit_log')
      .select(['action', 'detail'])
      .where('result', '=', 'denied')
      .execute()
    expect(denied).toHaveLength(1)
    expect(denied[0].action).toBe('createRecord:profile')
    expect(JSON.parse(denied[0].detail as string)).toMatchObject({ collection, rkey: 'self' })
  })

  it('refuses a member even when they are recorded as its author', async () => {
    // A member could create these before the rule covered them.
    await seedAuthorship(groupDb, uriOf(collection), CALLER, collection)
    expect((await call('putRecord', requests().putRecord)).status).toBe(403)
    expect((await call('deleteRecord', requests().deleteRecord)).status).toBe(403)
  })

  it('lets an admin create, change and delete it on every method, and records no author', async () => {
    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    for (const method of [
      'createRecord',
      'putRecord',
      'deleteRecord',
      'applyWrites#create',
      'applyWrites#update',
      'applyWrites#delete',
    ] as const) {
      expect((await call(methodOf(method), requests()[method])).status).toBe(200)
    }
    const authors = await groupDb.selectFrom('group_record_authors').selectAll().execute()
    expect(authors).toEqual([])
  })

  it('audits the profile operation by action', async () => {
    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    await call('createRecord', requests().createRecord)
    await call('deleteRecord', requests().deleteRecord)
    const actions = await groupDb
      .selectFrom('group_audit_log')
      .select('action')
      .where('result', '=', 'permitted')
      .execute()
    expect(actions.map((a) => a.action)).toEqual(['createRecord:profile', 'deleteRecord:profile'])
  })

  it.each([
    ['createRecord', 'create'],
    ['deleteRecord', 'delete'],
  ] as const)('on %s, an admin API key needs exactly the %s scope', async (method, action) => {
    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    const withScope = (scope: string) => {
      ctx.authVerifier = apiKeyAuth([`repo:${collection}?action=${scope}`])
      app = createTestApp(ctx, (s, c) => {
        createRecord(s, c)
        deleteRecord(s, c)
      })
    }
    withScope('update')
    expect((await call(method, requests()[method])).status).toBe(403)
    withScope(action)
    expect((await call(method, requests()[method])).status).toBe(200)
  })

  it.each([
    ['another key', { rkey: '3kabc' }],
    ['no key (server-assigned)', {}],
  ])('refuses a member creating a record at %s in the collection', async (_label, key) => {
    const res = await call('createRecord', { collection, ...key, record: record(collection) })
    expect(res.status).toBe(403)
    expect(forwarded).toBe(false)
  })

  it('lets an admin write at another key, still without an author entry', async () => {
    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    const res = await call('createRecord', {
      collection,
      rkey: '3kabc',
      record: record(collection),
    })
    expect(res.status).toBe(200)
    expect(await groupDb.selectFrom('group_record_authors').selectAll().execute()).toEqual([])
  })
})
