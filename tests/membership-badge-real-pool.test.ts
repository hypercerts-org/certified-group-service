/**
 * The takeover through the real PdsAgentPool, whose agents refuse any response
 * over MAX_PDS_RESPONSE_BYTES. The PDS is a fake `fetch`, so the size cap, the
 * XRPC client and its error wrapping are the real ones.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Kysely } from 'kysely'
import { createTestContext, seedMember } from './helpers/mock-server.js'
import { PdsAgentPool } from '../src/pds/agent.js'
import { encrypt } from '../src/pds/credentials.js'
import {
  BADGE_AWARD_COLLECTION,
  membershipBadgeDefinitionUri,
  membershipBadgeLimits,
  membershipBadgeWorkIdle,
  updateMembershipAwards,
} from '../src/badges/membership.js'
import type { AppContext } from '../src/context.js'
import type { GlobalDatabase, GroupDatabase } from '../src/db/schema.js'

const GROUP = 'did:plc:testgroup'
const OWNER = 'did:plc:owner1'
const KEY = Buffer.alloc(32, 7)
const CID = 'bafyreigdmqpykrgxyaxtlafqpqhzrb7qy2rh75nldvfd4tucqmqqme5yje'
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const JWT = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: GROUP, exp: 9999999999, scope: 'com.atproto.appPass' })}.sig`
const defaults = { ...membershipBadgeLimits }

/** An award in the group's repo citing some other definition (an endorsement, say). */
const endorsement = (i: number, bytes: number) => ({
  uri: `at://${GROUP}/${BADGE_AWARD_COLLECTION}/3kendorse${String(i).padStart(4, 'a')}`,
  cid: CID,
  value: {
    $type: BADGE_AWARD_COLLECTION,
    badge: { uri: `at://${GROUP}/app.certified.badge.definition/3kotherdefaa`, cid: CID },
    subject: { $type: 'app.certified.defs#did', did: `did:plc:x${i}` },
    createdAt: '2025-01-01T00:00:00.000Z',
    extra: 'e'.repeat(bytes),
  },
})

/** A fake PDS serving `records` from the award collection, paged by `limit`. */
function fakePds(records: object[]) {
  const listLimits: number[] = []
  const written: string[] = []
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init)
    const url = new URL(req.url)
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    switch (url.pathname.replace('/xrpc/', '')) {
      case 'com.atproto.server.createSession':
        return json({ accessJwt: JWT, refreshJwt: JWT, handle: 'group.test', did: GROUP })
      case 'com.atproto.repo.listRecords': {
        const limit = Number(url.searchParams.get('limit'))
        const from = Number(url.searchParams.get('cursor') ?? 0)
        listLimits.push(limit)
        const more = from + limit < records.length
        return json({
          records: records.slice(from, from + limit),
          ...(more ? { cursor: String(from + limit) } : {}),
        })
      }
      case 'com.atproto.repo.getRecord':
        return json({ error: 'RecordNotFound', message: 'not found' }, 400)
      case 'com.atproto.repo.putRecord': {
        const body = JSON.parse(await req.text()) as { collection: string; rkey: string }
        written.push(body.collection)
        return json({ uri: `at://${GROUP}/${body.collection}/${body.rkey}`, cid: CID })
      }
      default:
        return json({ error: 'MethodNotImplemented', message: 'no' }, 501)
    }
  }
  return { fetch, listLimits, written }
}

describe('takeover through the real agent pool', () => {
  let ctx: AppContext
  let globalDb: Kysely<GlobalDatabase>
  let groupDb: Kysely<GroupDatabase>
  let warnings: Array<{ obj: Record<string, unknown>; msg: string }>

  beforeEach(async () => {
    warnings = []
    const tc = await createTestContext()
    globalDb = tc.globalDb
    groupDb = tc.groupDb
    await globalDb
      .insertInto('groups')
      .values({
        did: GROUP,
        pds_url: 'https://pds.example.com',
        encrypted_app_password: encrypt('app-pass', KEY),
        encrypted_recovery_key: null,
      })
      .execute()
    ctx = {
      ...tc.ctx,
      pdsAgents: new PdsAgentPool(globalDb, KEY),
      logger: {
        ...tc.ctx.logger,
        warn: (obj: Record<string, unknown>, msg: string) => warnings.push({ obj, msg }),
      } as unknown as AppContext['logger'],
    }
    await seedMember(groupDb, OWNER, 'owner')
  })

  afterEach(async () => {
    Object.assign(membershipBadgeLimits, defaults)
    vi.unstubAllGlobals()
    await membershipBadgeWorkIdle()
    await groupDb.destroy()
    await globalDb.destroy()
  })

  it('asks for smaller pages when one is over the response cap, and finishes', async () => {
    // 150 awards of ~45 KB: a page of 100 is over 4 MiB, a page of 50 is not.
    const pds = fakePds(Array.from({ length: 150 }, (_, i) => endorsement(i, 45_000)))
    vi.stubGlobal('fetch', pds.fetch)
    await updateMembershipAwards(ctx, GROUP, { reconcile: [OWNER] })
    await membershipBadgeWorkIdle()
    expect(pds.listLimits).toEqual([100, 50, 50, 50])
    expect(pds.written).toContain(BADGE_AWARD_COLLECTION)
    const [row] = await groupDb.selectFrom('membership_awards').selectAll().execute()
    expect(row.synced_revision).toBe(row.revision)
  })

  it('gives up, and backs off, when a single record is over the cap', async () => {
    const huge = endorsement(0, 4_300_000)
    huge.value.badge.uri = membershipBadgeDefinitionUri(GROUP)
    const pds = fakePds([huge])
    vi.stubGlobal('fetch', pds.fetch)
    await updateMembershipAwards(ctx, GROUP, { reconcile: [OWNER] })
    await membershipBadgeWorkIdle()
    expect(pds.listLimits).toEqual([100, 50, 25, 12, 6, 3, 1])
    expect(pds.written).not.toContain(BADGE_AWARD_COLLECTION)
    expect(
      warnings.some((w) => w.obj.reason === 'a single award record exceeds the response cap'),
    ).toBe(true)

    // Backed off: the next membership change does not list again.
    await updateMembershipAwards(ctx, GROUP, { reconcile: [OWNER] })
    await membershipBadgeWorkIdle()
    expect(pds.listLimits).toHaveLength(7)
  })
})
