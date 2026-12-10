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
  it.each(PROFILES)('matches %s with rkey self only', (collection) => {
    expect(isGroupProfile(collection, 'self')).toBe(true)
    expect(isGroupProfile(collection, '3kabc')).toBe(false)
    expect(isGroupProfile(collection, undefined)).toBe(false)
  })

  it('does not match other collections', () => {
    expect(isGroupProfile('app.bsky.feed.post', 'self')).toBe(false)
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
    const written = async () => {
      forwarded = true
      return { data: { uri: uriOf(collection), cid: 'bafytest' } }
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
                applyWrites: async () => {
                  forwarded = true
                  return { data: { results: [] } }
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

  const requests = () => ({
    createRecord: { collection, rkey: 'self', record: record(collection) },
    putRecord: { collection, rkey: 'self', record: record(collection) },
    deleteRecord: { collection, rkey: 'self' },
    applyWrites: {
      writes: [
        {
          $type: 'app.certified.group.repo.applyWrites#create',
          collection,
          rkey: 'self',
          value: record(collection),
        },
      ],
    },
  })

  it.each(['createRecord', 'putRecord', 'deleteRecord', 'applyWrites'] as const)(
    'refuses a member on %s and sends nothing',
    async (method) => {
      const res = await call(method, requests()[method])
      expect(res.status).toBe(403)
      expect(forwarded).toBe(false)
    },
  )

  it('refuses a member even when they are recorded as its author', async () => {
    // A member could create these before the rule covered them.
    await seedAuthorship(groupDb, uriOf(collection), CALLER, collection)
    expect((await call('putRecord', requests().putRecord)).status).toBe(403)
    expect((await call('deleteRecord', requests().deleteRecord)).status).toBe(403)
  })

  it('lets an admin create, change and delete it, and records no author', async () => {
    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    for (const method of ['createRecord', 'putRecord', 'deleteRecord'] as const) {
      expect((await call(method, requests()[method])).status).toBe(200)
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

  it('needs the matching repo: action scope on an admin API key', async () => {
    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    ctx.authVerifier = apiKeyAuth([`repo:${collection}?action=update`])
    app = createTestApp(ctx, (s, c) => {
      createRecord(s, c)
      deleteRecord(s, c)
    })
    expect((await call('createRecord', requests().createRecord)).status).toBe(403)
    expect((await call('deleteRecord', requests().deleteRecord)).status).toBe(403)
  })

  it('treats a record at another key in the same collection as an ordinary record', async () => {
    const res = await call('createRecord', {
      collection,
      rkey: '3kabc',
      record: record(collection),
    })
    expect(res.status).toBe(200)
  })
})
