import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import express from 'express'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  createTestApp,
  createTestContext,
  mockAuthNewPath,
  seedMember,
} from '../tests/helpers/mock-server.ts'
import { registerXrpcMethods } from '../src/api/index.ts'

const spec = JSON.parse(readFileSync('dist/openapi.json', 'utf8'))
const bindings = resolve('../packages/certified-group-service')

test('public methods match the reference, with direct aliases represented once', () => {
  const guide = readFileSync('../docs/api-reference.md', 'utf8')
  const documented = [...guide.matchAll(/^### `(GET|POST) \/xrpc\/([\w.]+)`/gm)]
    .filter(([, , id]) => id !== 'app.certified.group.admin.setOwner')
    .map(
      ([, verb, id]) =>
        `${verb} ${id.replace(/^com\.atproto\.repo\./, 'app.certified.group.repo.')}`,
    )
  const generated = Object.entries(spec.paths).map(
    ([path, item]) => `${item.get ? 'GET' : 'POST'} ${path.slice('/xrpc/'.length)}`,
  )
  assert.deepEqual(generated.sort(), documented.sort())
  const method = (name) => spec.paths[`/xrpc/app.certified.group.${name}`]
  assert.deepEqual(method('ownershipTransfer.accept').post.security, [{ serviceToken: [] }])
  assert.deepEqual(method('member.list').get.security, [{ serviceToken: [] }, { apiKey: [] }])
  assert.equal(method('repo.uploadBlob').post.requestBody.content['*/*'].schema.format, 'binary')
  assert.equal(method('destroy').post.requestBody, undefined)
})

test('compile every example and run a query, write, batch and upload against local CGS', async (t) => {
  // Compile as consumers of the built package, with only the documented session supplied.
  const dir = mkdtempSync(join(bindings, '.examples-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const group = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  const caller = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
  const { ctx, groupDb, globalDb } = await createTestContext({
    authVerifier: mockAuthNewPath(caller, group),
  })
  t.after(async () => {
    await groupDb.destroy()
    await globalDb.destroy()
  })
  await seedMember(groupDb, caller, 'member')
  const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
  const record = { uri: `at://${group}/org.hypercerts.claim.activity/3k2abc`, cid }
  const received = []
  ctx.pdsAgents.withAgent = async (repo, fn) => {
    assert.equal(repo, group)
    return fn({
      com: {
        atproto: {
          repo: {
            createRecord: async (input) => {
              received.push(input.record.title)
              return { data: record }
            },
            applyWrites: async (input) => {
              received.push(input.writes[0].$type)
              return {
                data: {
                  results: [{ $type: 'com.atproto.repo.applyWrites#createResult', ...record }],
                },
              }
            },
            uploadBlob: async (bytes, { encoding }) => {
              received.push(bytes.toString())
              return {
                data: {
                  blob: {
                    $type: 'blob',
                    ref: { $link: cid },
                    mimeType: encoding,
                    size: bytes.length,
                  },
                },
              }
            },
          },
        },
      },
    })
  }
  const requests = []
  const app = express()
  app.get('/xrpc/com.atproto.server.getServiceAuth', (req, res) => {
    if (req.query.aud !== `did:web:${req.headers.host}#certified_group_service`) {
      return res.sendStatus(401)
    }
    requests.push(req.query.lxm)
    res.json({ token: 'test-token' })
  })
  app.use((req, res, next) => {
    if (req.headers.authorization !== 'Bearer test-token') return res.sendStatus(401)
    next()
  })
  app.use(
    createTestApp(ctx, (xrpc, context) => {
      const register = t.mock.method(xrpc, 'method')
      registerXrpcMethods(xrpc, context)
      const routes = register.mock.calls.map((call) => call.arguments[0])
      const publicIds = Object.keys(spec.paths).map((path) => path.slice('/xrpc/'.length))
      const aliases = publicIds
        .filter((id) => id.startsWith('app.certified.group.repo.'))
        .map((id) => id.replace('app.certified.group.', 'com.atproto.'))
      assert.deepEqual(
        routes.sort(),
        [...publicIds, ...aliases, 'app.certified.group.admin.setOwner'].sort(),
      )
    }),
  )
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const local = `http://127.0.0.1:${server.address().port}`
  for (const path of Object.values(spec.paths)) {
    const op = path.get ?? path.post
    const code = op['x-codeSamples'].find((s) => s.lang === 'typescript').source
    assert.ok(code.includes(JSON.stringify(spec.servers[0].url)))
    const source = code.replace(JSON.stringify(spec.servers[0].url), JSON.stringify(local))
    writeFileSync(join(dir, `${op['x-lexicon-id']}.ts`), `const session = "${local}";\n${source}`)
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        module: 'NodeNext',
        target: 'ES2022',
        skipLibCheck: true,
        types: ['node'],
      },
      include: ['*.ts'],
    }),
  )
  execFileSync(join(bindings, 'node_modules/.bin/tsc'), ['-p', dir], { stdio: 'inherit' })
  const ids = ['member.list', 'repo.createRecord', 'repo.applyWrites', 'repo.uploadBlob'].map(
    (name) => `app.certified.group.${name}`,
  )
  for (const id of ids) await import(join(dir, `${id}.js`))
  // Ordinary members cannot read the audit log. The group has no global
  // registration, so the bodyless destroy request should reach GroupNotFound.
  await assert.rejects(import(join(dir, 'app.certified.group.audit.query.js')), { status: 403 })
  await assert.rejects(import(join(dir, 'app.certified.group.destroy.js')), { status: 404 })
  assert.deepEqual(requests, [
    ...ids,
    'app.certified.group.audit.query',
    'app.certified.group.destroy',
  ])
  assert.deepEqual(received, [
    'Riverbank restoration',
    'com.atproto.repo.applyWrites#create',
    'Field notes',
  ])
})
