import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import type { Kysely } from 'kysely'
import { ComAtprotoRepoGetRecord } from '@atproto/api'
import { XRPCError } from '@atproto/xrpc'
import {
  createTestContext,
  createTestApp,
  mockAuth,
  seedMember,
  seedAuthorship,
} from './helpers/mock-server.js'
import deleteRecord from '../src/api/repo/deleteRecord.js'
import type { AppContext } from '../src/context.js'
import type { GroupDatabase } from '../src/db/schema.js'

// A delete of a record that is already gone succeeds at the PDS without doing
// anything. CGS must not turn that into a 403 for members (TECH-1035).

const GROUP = 'did:plc:testgroup'
const CALLER = 'did:plc:testuser'
const COLLECTION = 'app.bsky.feed.post'
const URI = `at://${GROUP}/${COLLECTION}/abc`

const notFound = () =>
  new ComAtprotoRepoGetRecord.RecordNotFoundError(
    new XRPCError(400, 'RecordNotFound', 'Could not locate record'),
  )

/** A PDS whose getRecord answers with `getRecord` and which counts deletes. */
function pds(getRecord: () => Promise<unknown>) {
  const calls = { getRecord: 0, deleteRecord: 0 }
  const agent = {
    com: {
      atproto: {
        repo: {
          getRecord: async () => {
            calls.getRecord++
            return getRecord()
          },
          deleteRecord: async () => {
            calls.deleteRecord++
            return { data: {} }
          },
        },
      },
    },
  }
  const pdsAgents = {
    withAgent: async (_did: string, fn: (a: unknown) => Promise<unknown>) => fn(agent),
  } as unknown as AppContext['pdsAgents']
  return { pdsAgents, calls }
}

const gone = () => pds(() => Promise.reject(notFound()))
const present = () => pds(async () => ({ data: { uri: URI, cid: 'bafytest', value: {} } }))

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

describe('deleteRecord of an already-deleted record', () => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>

  beforeEach(async () => {
    const test = await createTestContext()
    ctx = test.ctx
    groupDb = test.groupDb
    await seedMember(groupDb, CALLER, 'member')
  })

  afterEach(async () => {
    await groupDb.destroy()
  })

  function appWith(overrides: Partial<AppContext>): Express {
    return createTestApp({ ...ctx, ...overrides }, (server, appCtx) => deleteRecord(server, appCtx))
  }

  const send = (app: Express) =>
    request(app)
      .post('/xrpc/com.atproto.repo.deleteRecord')
      .send({ repo: GROUP, collection: COLLECTION, rkey: 'abc' })

  it('succeeds for a member, without asking the PDS to delete', async () => {
    const { pdsAgents, calls } = gone()
    const res = await send(appWith({ pdsAgents }))

    expect(res.status).toBe(200)
    expect(calls).toEqual({ getRecord: 1, deleteRecord: 0 })
    const logs = await groupDb.selectFrom('group_audit_log').selectAll().execute()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ action: 'deleteOwnRecord', result: 'permitted' })
    expect(JSON.parse(logs[0].detail!)).toMatchObject({ alreadyDeleted: true })
  })

  it("leaves someone else's author row alone, since nothing was deleted", async () => {
    await seedAuthorship(groupDb, URI, 'did:plc:other', COLLECTION)
    const { pdsAgents } = gone()
    const res = await send(appWith({ pdsAgents }))

    expect(res.status).toBe(200)
    const authors = await groupDb.selectFrom('group_record_authors').selectAll().execute()
    expect(authors).toHaveLength(1)
  })

  it("still refuses a member deleting someone else's record that exists", async () => {
    await seedAuthorship(groupDb, URI, 'did:plc:other', COLLECTION)
    const { pdsAgents, calls } = present()
    const res = await send(appWith({ pdsAgents }))

    expect(res.status).toBe(403)
    expect(calls.deleteRecord).toBe(0)
    const logs = await groupDb.selectFrom('group_audit_log').selectAll().execute()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ action: 'deleteAnyRecord', result: 'denied' })
  })

  it('still refuses a member deleting an existing record with no author row', async () => {
    const { pdsAgents, calls } = present()
    const res = await send(appWith({ pdsAgents }))

    expect(res.status).toBe(403)
    expect(calls.deleteRecord).toBe(0)
  })

  it('does not look the record up when the caller wrote it', async () => {
    await seedAuthorship(groupDb, URI, CALLER, COLLECTION)
    const { pdsAgents, calls } = present()
    const res = await send(appWith({ pdsAgents }))

    expect(res.status).toBe(200)
    expect(calls).toEqual({ getRecord: 0, deleteRecord: 1 })
  })

  it('returns 502 when the PDS lookup fails, rather than guessing', async () => {
    const { pdsAgents, calls } = pds(() =>
      Promise.reject(new XRPCError(500, 'InternalServerError', 'boom')),
    )
    const res = await send(appWith({ pdsAgents }))

    expect(res.status).toBe(502)
    expect(calls.deleteRecord).toBe(0)
  })

  it('refuses a non-member without asking the PDS', async () => {
    const { pdsAgents, calls } = gone()
    const res = await send(appWith({ pdsAgents, authVerifier: mockAuth('did:plc:stranger') }))

    expect(res.status).toBe(403)
    expect(calls).toEqual({ getRecord: 0, deleteRecord: 0 })
  })

  it('sends an admin straight to the PDS, without a lookup', async () => {
    await seedMember(groupDb, 'did:plc:admin1', 'admin')
    const { pdsAgents, calls } = gone()
    const res = await send(appWith({ pdsAgents, authVerifier: mockAuth('did:plc:admin1') }))

    expect(res.status).toBe(200)
    expect(calls).toEqual({ getRecord: 0, deleteRecord: 1 })
    const logs = await groupDb.selectFrom('group_audit_log').selectAll().execute()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ action: 'deleteAnyRecord', result: 'permitted' })
  })

  it('still refuses a member deleting a group profile record that is gone', async () => {
    const { pdsAgents, calls } = gone()
    const res = await request(appWith({ pdsAgents }))
      .post('/xrpc/com.atproto.repo.deleteRecord')
      .send({ repo: GROUP, collection: 'app.certified.actor.profile', rkey: 'self' })

    expect(res.status).toBe(403)
    expect(calls).toEqual({ getRecord: 0, deleteRecord: 0 })
  })

  it('still requires an API key to hold the delete scope', async () => {
    const { pdsAgents, calls } = gone()
    const denied = await send(
      appWith({ pdsAgents, authVerifier: apiKeyAuth([`repo:${COLLECTION}?action=create`]) }),
    )
    expect(denied.status).toBe(403)
    expect(calls.getRecord).toBe(0)

    const allowed = await send(
      appWith({ pdsAgents, authVerifier: apiKeyAuth([`repo:${COLLECTION}?action=delete`]) }),
    )
    expect(allowed.status).toBe(200)
  })
})
