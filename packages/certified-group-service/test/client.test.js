// Loads the built package by its name, as a consumer would. No network access.
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { Client, XrpcResponseValidationError } from '@atproto/lex'
import * as cgs from '@hypercerts-org/certified-group-service'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cgsLexiconsRoot = path.resolve(packageRoot, '../../lexicons/app')

/**
 * @param {unknown} body
 * @param {(request: Request) => void} [onRequest]
 * @returns {typeof globalThis.fetch}
 */
const stubFetch = (body, onRequest) => async (input, init) => {
  onRequest?.(new Request(input, init))
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}

/**
 * Follows an NSID through lex's namespace tree: app.certified.group.repo.putRecord.
 * @param {object} root
 * @param {string} nsid
 * @returns {any}
 */
const lookup = (root, nsid) =>
  nsid.split('.').reduce((node, part) => /** @type {any} */ (node)?.[part], root)

/** @returns {Promise<any[]>} every CGS-owned Lexicon document under lexicons/app/ */
const readLexiconDocs = async () => {
  const entries = await readdir(cgsLexiconsRoot, { recursive: true, withFileTypes: true })
  return Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map(async (entry) =>
        JSON.parse(await readFile(path.join(entry.parentPath, entry.name), 'utf8')),
      ),
  )
}

test('every CGS-owned Lexicon under lexicons/app/ is at its NSID path', async () => {
  const docs = await readLexiconDocs()
  assert.ok(docs.length > 0)

  for (const doc of docs) {
    assert.equal(
      lookup(cgs, doc.id)?.main?.nsid,
      doc.id,
      `${doc.id} should be exported at its NSID`,
    )
  }

  // Companion Lexicons are exported: com.atproto.server.getServiceAuth for minting
  // service-auth JWTs, com.atproto.repo.defs for the commitMeta that applyWrites
  // references. The deprecated com.atproto.repo.* proxy procedures stay excluded.
  assert.equal(
    lookup(cgs, 'com.atproto.server.getServiceAuth')?.main?.nsid,
    'com.atproto.server.getServiceAuth',
  )
  assert.ok(lookup(cgs, 'com.atproto.repo.defs')?.commitMeta)
  assert.deepEqual(Object.keys(cgs.com.atproto.repo), ['defs'])
})

test('group-scoped procedures that take `repo` in the body also declare it as a querystring param', async () => {
  // An API key is checked before the request body is read, so it can only name the
  // group on the querystring. A procedure without the declared param gives generated
  // clients no typed, validated way to send it. admin.setOwner is exempt: it uses
  // operator Basic auth, which never reads the querystring.
  const exempt = new Set(['app.certified.group.admin.setOwner'])
  const missing = (await readLexiconDocs())
    .filter(({ id, defs: { main } }) => main.type === 'procedure' && !exempt.has(id))
    .filter(
      ({ defs: { main } }) =>
        main.input?.schema?.properties?.repo && !main.parameters?.properties?.repo,
    )
    .map(({ id }) => id)
  assert.deepEqual(missing, [])
})

test('com.atproto.server.getServiceAuth mints a service-auth token for a CGS method', async () => {
  /** @type {Request | undefined} */
  let seen
  const pds = new Client({
    service: 'https://pds.example',
    fetch: stubFetch({ token: 'eyJ.service.jwt' }, (req) => {
      seen = req
    }),
  })
  const { token } = await pds.call(cgs.com.atproto.server.getServiceAuth, {
    aud: 'did:web:groups.example#certified_group_service',
    lxm: cgs.app.certified.groups.membership.list.main.nsid,
  })
  assert.equal(token, 'eyJ.service.jwt')
  assert.equal(seen?.method, 'GET')
  const url = new URL(seen?.url ?? '')
  assert.equal(url.pathname, '/xrpc/com.atproto.server.getServiceAuth')
  assert.equal(url.searchParams.get('aud'), 'did:web:groups.example#certified_group_service')
  assert.equal(url.searchParams.get('lxm'), 'app.certified.groups.membership.list')
})

test('membership.list validates responses against the Lexicon', async () => {
  const group = {
    groupDid: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
    role: 'admin',
    joinedAt: '2026-11-01T00:00:00.000Z',
  }
  const valid = new Client({
    service: 'https://groups.example',
    fetch: stubFetch({ groups: [group], cursor: 'next' }),
  })
  const result = await valid.call(cgs.app.certified.groups.membership.list, { limit: 50 })
  assert.deepEqual(result, { groups: [group], cursor: 'next' })

  const invalid = new Client({
    service: 'https://groups.example',
    fetch: stubFetch({ groups: [{ ...group, groupDid: 42 }] }),
  })
  await assert.rejects(
    invalid.call(cgs.app.certified.groups.membership.list, { limit: 50 }),
    XrpcResponseValidationError,
  )
})

test('repo.putRecord sends swapRecord and returns typed uri and cid', async () => {
  /** @type {Request | undefined} */
  let seen
  const response = {
    uri: 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/app.certified.actor.profile/self',
    cid: 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm',
  }
  const client = new Client({
    service: 'https://groups.example',
    fetch: stubFetch(response, (req) => {
      seen = req
    }),
  })
  const out = await client.call(cgs.app.certified.group.repo.putRecord, {
    repo: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
    collection: 'app.certified.actor.profile',
    rkey: 'self',
    record: { $type: 'app.certified.actor.profile', displayName: 'Example Org' },
    swapRecord: null,
  })
  assert.deepEqual(out, response)
  assert.equal(seen?.method, 'POST')
  assert.equal(seen?.url, 'https://groups.example/xrpc/app.certified.group.repo.putRecord')
})

test('repo.uploadBlob sends raw bytes with repo query param and validates blob output', async () => {
  /** @type {Request | undefined} */
  let seen
  const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
  const client = new Client({
    service: 'https://groups.example',
    fetch: stubFetch(
      {
        blob: {
          $type: 'blob',
          ref: { $link: cid },
          mimeType: 'image/png',
          size: 4,
        },
      },
      (req) => {
        seen = req
      },
    ),
  })
  const { blob } = await client.call(
    cgs.app.certified.group.repo.uploadBlob,
    new Uint8Array([1, 2, 3, 4]),
    {
      params: { repo: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa' },
      encoding: 'image/png',
    },
  )
  assert.equal(blob.mimeType, 'image/png')
  assert.ok('$type' in blob && blob.$type === 'blob')
  assert.equal(blob.size, 4)
  assert.equal(
    seen?.url,
    'https://groups.example/xrpc/app.certified.group.repo.uploadBlob?repo=did%3Aplc%3Aaaaaaaaaaaaaaaaaaaaaaaaa',
  )
})
