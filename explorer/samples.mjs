import { typedCall } from 'explorer/scripts/typescript-sample.mjs'

// Inputs are illustrative. No live account, credential or record is embedded.
const group = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const member = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const collection = 'org.hypercerts.claim.activity'
const record = {
  $type: collection,
  title: 'Riverbank restoration',
  shortDescription: 'Planted 250 native willows.',
  createdAt: '2026-01-15T10:00:00.000Z',
}
const values = {
  repo: group,
  groupDid: group,
  appPassword: 'REPLACE_WITH_GROUP_APP_PASSWORD',
  ownerDid: member,
  memberDid: member,
  newOwner: member,
  handle: 'riverbank',
  role: 'member',
  keyRef: 'ab12cd34',
  name: 'Membership sync',
  scopes: ['rpc:app.certified.group.member.list'],
  limit: 5,
  collection,
  rkey: '3k2abc',
  record,
  writes: [{ $type: 'app.certified.group.repo.applyWrites#create', collection, value: record }],
}

export function example(schema) {
  const fields = {}
  for (const [name, property] of Object.entries(schema?.properties ?? {})) {
    if (!schema.required?.includes(name) && !['repo', 'limit'].includes(name)) continue
    const value = property.examples?.[0] ?? values[name] ?? property.default
    if (value === undefined) throw new Error(`Missing example for ${name}`)
    fields[name] = value
  }
  return fields
}

function literal(schema) {
  return JSON.stringify(example(schema), null, 2).replace(
    JSON.stringify(values.appPassword),
    'process.env.GROUP_APP_PASSWORD!',
  )
}

export function sample({ id, defs: { main } }, serverUrl) {
  const before = [
    '// session is the signed-in user’s OAuth session.',
    'const pds = new Client(session);',
    'const { token } = await pds.call(com.atproto.server.getServiceAuth, {',
    '  aud: `did:web:${new URL(server).host}#certified_group_service`,',
    `  lxm: ${id}.main.nsid,`,
    '});',
    'const headers = { authorization: `Bearer ${token}` };',
    '',
  ]
  let args
  if (main.type === 'query') {
    before.push(`const params = ${literal(main.parameters)} as const;`)
    args = 'params, { headers }'
  } else if (main.input?.schema) {
    before.push(`const input: ${id}.$InputBody = ${literal(main.input.schema)};`)
    args = 'input, { headers }'
  } else {
    before.push(`const params = ${literal(main.parameters)} as const;`)
    if (main.input) {
      before.push('const bytes = new TextEncoder().encode("Field notes");')
      args = 'bytes, { params, encoding: "text/plain", headers }'
    } else {
      args = 'undefined, { params, headers }'
    }
  }
  return typedCall({
    packageName: '@hypercerts-org/certified-group-service',
    imports: 'app, com',
    serverUrl,
    serverVariable: 'server',
    client: 'cgs',
    id,
    before,
    args,
  })
}
