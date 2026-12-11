import { describe, it, expect, beforeEach } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import type { Kysely } from 'kysely'
import { XRPCError } from '@atproto/xrpc'
import {
  createTestContext,
  createTestApp,
  seedMember,
  seedAuthorship,
} from './helpers/mock-server.js'
import applyWrites from '../src/api/repo/applyWrites.js'
import type { AppContext } from '../src/context.js'
import type { GroupDatabase } from '../src/db/schema.js'
import { app as cgsClient } from '../packages/certified-group-service/src/index.js'

const GROUP = 'did:plc:testgroup'
const CALLER = 'did:plc:testuser' // the default mock auth caller
const OTHER = 'did:plc:other'
const POST = 'app.bsky.feed.post'
const CID = 'bafyreibdrw2ps37hvyuahejlzuhe3zqcy4hpf7ark2fuyffglaqpr3ekxu'
const REV = '3kabcdefghi22'
const record = { $type: POST, text: 'hi', createdAt: '2026-01-01T00:00:00Z' }
const uri = (rkey: string, collection = POST) => `at://${GROUP}/${collection}/${rkey}`

const create = (rkey?: string, collection = POST) => ({
  $type: 'app.certified.group.repo.applyWrites#create',
  collection,
  ...(rkey ? { rkey } : {}),
  value: record,
})
const update = (rkey: string, collection = POST) => ({
  $type: 'app.certified.group.repo.applyWrites#update',
  collection,
  rkey,
  value: record,
})
const del = (rkey: string) => ({
  $type: 'app.certified.group.repo.applyWrites#delete',
  collection: POST,
  rkey,
})

/** The same write, labelled as callers of the com.atproto.repo.applyWrites alias label it. */
const asAlias = <W extends { $type: string }>(write: W): W => ({
  ...write,
  $type: write.$type.replace(
    'app.certified.group.repo.applyWrites#',
    'com.atproto.repo.applyWrites#',
  ),
})

type PdsWrite = { $type: string; collection: string; rkey?: string }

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

describe('applyWrites', () => {
  let ctx: AppContext
  let groupDb: Kysely<GroupDatabase>
  let app: Express
  let forwarded: { repo: string; writes: PdsWrite[]; swapCommit?: string } | undefined
  let pdsError: Error | undefined
  let omitResults: boolean

  beforeEach(async () => {
    forwarded = undefined
    pdsError = undefined
    omitResults = false
    const test = await createTestContext()
    ctx = test.ctx
    groupDb = test.groupDb
    await seedMember(groupDb, CALLER, 'member')
    // A PDS that records the batch and answers with one result per write.
    ctx.pdsAgents = {
      withAgent: async (_did: string, fn: (a: unknown) => unknown) =>
        fn({
          com: {
            atproto: {
              repo: {
                applyWrites: async (input: NonNullable<typeof forwarded>) => {
                  forwarded = input
                  if (pdsError) throw pdsError
                  if (omitResults) return { data: { commit: { cid: CID, rev: REV } } }
                  return {
                    data: {
                      commit: { cid: CID, rev: REV },
                      results: input.writes.map((w, i) =>
                        w.$type.endsWith('#delete')
                          ? { $type: 'com.atproto.repo.applyWrites#deleteResult' }
                          : {
                              $type: `com.atproto.repo.applyWrites#${w.$type.split('#')[1]}Result`,
                              uri: uri(w.rkey ?? `auto${i}`, w.collection),
                              cid: CID,
                            },
                      ),
                    },
                  }
                },
              },
            },
          },
        }),
    } as never
    app = createTestApp(ctx, (s, c) => applyWrites(s, c))
  })

  const post = (body: object, nsid = 'app.certified.group.repo.applyWrites') =>
    request(app)
      .post(`/xrpc/${nsid}`)
      .send({ repo: GROUP, ...body })

  const authors = () =>
    groupDb
      .selectFrom('group_record_authors')
      .select(['record_uri', 'author_did'])
      .orderBy('record_uri')
      .execute()

  it('forwards the batch to the PDS and records authorship and audit for each write', async () => {
    const res = await post({ writes: [create('a'), create()], swapCommit: CID })

    expect(res.status).toBe(200)
    expect(res.body.results).toHaveLength(2)
    expect(forwarded).toEqual({
      repo: GROUP,
      swapCommit: CID,
      writes: [
        {
          $type: 'com.atproto.repo.applyWrites#create',
          collection: POST,
          rkey: 'a',
          value: record,
        },
        { $type: 'com.atproto.repo.applyWrites#create', collection: POST, value: record },
      ],
    })
    // The second create's key was assigned by the PDS; its URI comes from the result.
    expect(await authors()).toEqual([
      { record_uri: uri('a'), author_did: CALLER },
      { record_uri: uri('auto1'), author_did: CALLER },
    ])
    const audit = await groupDb.selectFrom('group_audit_log').selectAll().execute()
    expect(audit.filter((e) => e.result === 'permitted')).toHaveLength(2)
  })

  it('lets the generated client accept a commit labelled com.atproto.repo.defs#commitMeta', () => {
    const body = {
      commit: { $type: 'com.atproto.repo.defs#commitMeta', cid: CID, rev: REV },
      results: [],
    }
    const parsed = cgsClient.certified.group.repo.applyWrites.main.output.schema.safeParse(body)
    expect(parsed.success).toBe(true)
  })

  it('answers in its own lexicon, so the generated client accepts the response', async () => {
    await seedAuthorship(groupDb, uri('mine'), CALLER, POST)
    const res = await post({ writes: [create('a'), update('mine'), del('mine')] })

    expect(res.status).toBe(200)
    // The client package checks every response against this schema. The PDS
    // labels results com.atproto.repo.applyWrites#…, which it would reject.
    const parsed = cgsClient.certified.group.repo.applyWrites.main.output.schema.safeParse(res.body)
    expect(parsed.success).toBe(true)
    expect(res.body.results.map((r: { $type: string }) => r.$type)).toEqual([
      'app.certified.group.repo.applyWrites#createResult',
      'app.certified.group.repo.applyWrites#updateResult',
      'app.certified.group.repo.applyWrites#deleteResult',
    ])
  })

  it('accepts the com.atproto.repo.applyWrites alias and answers in com.atproto names', async () => {
    const res = await post({ writes: [asAlias(create('a'))] }, 'com.atproto.repo.applyWrites')
    expect(res.status).toBe(200)
    expect(forwarded?.writes).toHaveLength(1)
    expect(res.body.results[0].$type).toBe('com.atproto.repo.applyWrites#createResult')
  })

  it('lets a member update and delete records they wrote', async () => {
    await seedAuthorship(groupDb, uri('mine'), CALLER, POST)
    await seedAuthorship(groupDb, uri('gone'), CALLER, POST)

    const res = await post({ writes: [update('mine'), del('gone')] })

    expect(res.status).toBe(200)
    expect(await authors()).toEqual([{ record_uri: uri('mine'), author_did: CALLER }])
  })

  it('refuses the whole batch when one write is not allowed, and sends nothing', async () => {
    await seedAuthorship(groupDb, uri('theirs'), OTHER, POST)

    const res = await post({ writes: [create('a'), update('theirs')] })

    expect(res.status).toBe(403)
    expect(forwarded).toBeUndefined()
    expect(await authors()).toEqual([{ record_uri: uri('theirs'), author_did: OTHER }])
    const denied = await groupDb
      .selectFrom('group_audit_log')
      .selectAll()
      .where('result', '=', 'denied')
      .execute()
    expect(denied).toHaveLength(1)
    expect(denied[0].action).toBe('putAnyRecord')
  })

  it.each([
    ['update', update('untracked')],
    ['delete', del('untracked')],
  ])('requires admin to %s a record with no recorded author', async (_label, write) => {
    expect((await post({ writes: [write] })).status).toBe(403)

    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    expect((await post({ writes: [write] })).status).toBe(200)
  })

  it('requires admin to update the group profile and records no authorship for it', async () => {
    const profile = update('self', 'app.bsky.actor.profile')
    expect((await post({ writes: [profile] })).status).toBe(403)

    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    expect((await post({ writes: [profile] })).status).toBe(200)
    expect(await authors()).toEqual([])
  })

  it('checks API key scopes per write: one uncovered collection refuses the batch', async () => {
    ctx.authVerifier = apiKeyAuth([`repo:${POST}?action=create`])
    app = createTestApp(ctx, (s, c) => applyWrites(s, c))

    expect((await post({ writes: [create('a')] })).status).toBe(200)
    forwarded = undefined
    const res = await post({ writes: [create('b'), create('c', 'app.bsky.feed.like')] })
    expect(res.status).toBe(403)
    expect(forwarded).toBeUndefined()
  })

  it('refuses a member who creates then deletes the same key in one batch', async () => {
    // Authorization uses the authorship table as it was before the batch, so the
    // delete targets a record with no recorded author and needs admin.
    const res = await post({ writes: [create('x'), del('x')] })
    expect(res.status).toBe(403)
    expect(forwarded).toBeUndefined()
  })

  it('applies authorship changes in write order when a key is touched twice', async () => {
    await seedAuthorship(groupDb, uri('x'), CALLER, POST)
    expect((await post({ writes: [del('x'), create('x')] })).status).toBe(200)
    expect(await authors()).toEqual([{ record_uri: uri('x'), author_did: CALLER }])

    await groupDb.updateTable('group_members').set({ role: 'admin' }).execute()
    expect((await post({ writes: [create('y'), del('y')] })).status).toBe(200)
    expect(await authors()).toEqual([{ record_uri: uri('x'), author_did: CALLER }])
  })

  it('still succeeds when the PDS omits results, tracking only writes with a known key', async () => {
    omitResults = true
    const res = await post({ writes: [create('a'), create()] })
    expect(res.status).toBe(200)
    expect(await authors()).toEqual([{ record_uri: uri('a'), author_did: CALLER }])
  })

  it('refuses an API key with only create scope from updating, even its own record', async () => {
    await seedAuthorship(groupDb, uri('mine'), CALLER, POST)
    ctx.authVerifier = apiKeyAuth([`repo:${POST}?action=create`])
    app = createTestApp(ctx, (s, c) => applyWrites(s, c))

    expect((await post({ writes: [update('mine')] })).status).toBe(403)
    expect(forwarded).toBeUndefined()
  })

  it('forwards a PDS 4xx (such as InvalidSwap) and records nothing', async () => {
    pdsError = new XRPCError(400, 'InvalidSwap', 'Commit was at a different CID')

    const res = await post({ writes: [create('a')], swapCommit: CID })

    expect(res.status).toBe(400)
    expect(await authors()).toEqual([])
  })

  it.each([
    ['an empty batch', []],
    ['more than 200 writes', Array.from({ length: 201 }, (_, i) => asAlias(create(`k${i}`)))],
    ['an unknown write type', [{ ...asAlias(create('a')), $type: 'x#upsert' }]],
    ['an update without rkey', [{ ...asAlias(update('a')), rkey: undefined }]],
    ['a $type from another lexicon', [{ ...asAlias(create('a')), $type: 'foo.bar#create' }]],
    ['a write labelled for the app.certified method', [create('a')]],
    ['a write that is not an object', ['create']],
    ['a write without collection', [{ ...asAlias(create('a')), collection: undefined }]],
    ['a create without value', [{ ...asAlias(create('a')), value: undefined }]],
  ])('rejects %s on the alias with 400 before reaching the PDS', async (_label, writes) => {
    const res = await post({ writes }, 'com.atproto.repo.applyWrites')
    expect(res.status).toBe(400)
    expect(forwarded).toBeUndefined()
  })

  it.each([
    ['a non-string repo', { repo: 42 }],
    ['a null repo', { repo: null }],
    ['a non-boolean validate', { validate: 'yes' }],
    ['a non-CID swapCommit', { swapCommit: 42 }],
  ])('rejects %s on the alias with 400 before reaching the PDS', async (_label, fields) => {
    const res = await post(
      { writes: [asAlias(create('a'))], ...fields },
      'com.atproto.repo.applyWrites',
    )
    expect(res.status).toBe(400)
    expect(forwarded).toBeUndefined()
  })

  it('rejects a com.atproto-labelled write on the app.certified method', async () => {
    const res = await post({ writes: [asAlias(create('a'))] })
    expect(res.status).toBe(400)
    expect(forwarded).toBeUndefined()
  })
})
