import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { buildServiceOpenApi } from 'explorer/scripts/openapi.mjs'
import { example, sample } from './samples.mjs'

const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const servers = [
  { url: 'https://test.groups.certified.app', description: 'Test' },
  { url: 'https://dev.groups.certified.app', description: 'Staging' },
  { url: 'https://groups.certified.app', description: 'Production' },
]
const guide = 'https://docs.hypercerts.org/reference/services/certified-group-service'
const serviceVersion = read('../package.json').version
const bindingVersion = read('../packages/certified-group-service/package.json').version
const description = `Use the Certified Group Service (CGS) to manage access to a shared repository and write on behalf of a group. Start with the [CGS guide](${guide}) for setup, permissions and cleanup.

**TypeScript** · Install the [CGS bindings](https://docs.hypercerts.org/reference/typescript/cgs) and choose TypeScript on any method.

\`\`\`sh
npm install @hypercerts-org/certified-group-service @atproto/lex
\`\`\`

Contract: CGS ${serviceVersion}. TypeScript bindings: ${bindingVersion}. Hosts can run different versions. Examples use a signed-in OAuth session and illustrative identifiers. Replace them before running the code in your application. This site displays examples only.

**Direct calls** · Ask the user's PDS for a fresh token with \`com.atproto.server.getServiceAuth\`, then send it to CGS. For [service proxying](${guide}#proxying-and-listing-groups), send the same method to the user's PDS with \`atproto-proxy: <serviceDid>#certified_group_service\` instead. Use the app.certified names here: a PDS handles com.atproto.repo methods locally.

**Backend jobs** · Where supported, send [a scoped API key](${guide}#run-a-backend-job-with-an-api-key) in \`X-API-Key\` instead of a token. Always add \`?repo=<groupDid>\` to the URL, even for JSON writes. Both selectors must identify the same group. For example, replace the bearer token setup and call in a createRecord example with:

\`\`\`ts
await cgs.call(app.certified.group.repo.createRecord, input, {
  params: { repo: input.repo },
  headers: { "X-API-Key": apiKey },
});
\`\`\``

// These are authorization rules and usage notes, not a second schema catalog.
// Make a policy decision for new methods before exposing them.
const policy = {
  register: [
    'The signed-in user must match `ownerDid`. The service does not return the account password. Supply a recovery email for account recovery.',
  ],
  import: [
    'Sign in as the account being imported (groupDid). Supply its app password from your server. Confirm ownerDid separately.',
  ],
  destroy: ['Export the audit log first. Revoke the app password separately on the PDS.'],
  'keys.create': ['Store the secret on your server. Keep `keyRef` for rotation.'],
  'keys.list': ['Use `keyRef` to revoke a listed key.'],
  'keys.delete': ['Revocation is idempotent.'],
  'groups.membership.list': [
    'Lists the caller’s groups on this instance. Omit repo. Mint a new token per page.',
  ],
  'member.list': ['Use the returned cursor to request the next page.', 'rpc'],
  'member.add': ['Only an owner can add an admin.', 'rpc'],
  'member.remove': [
    'An admin can remove lower roles. Non-owners can also leave by removing themselves.',
    'rpc',
  ],
  'role.set': ['Choose member or admin. To change the owner, propose a transfer.', 'rpc'],
  'audit.query': ['Keep the same filters when following a cursor.', 'rpc'],
  'ownershipTransfer.propose': ['Proposals expire after seven days.', 'rpc'],
  'ownershipTransfer.accept': [
    'A missing proposal and a proposal for a different recipient both return `404`.',
  ],
  'ownershipTransfer.cancel': [
    'A missing proposal and an unrelated caller both return `404`.',
    'rpc',
  ],
  'ownershipTransfer.status': [
    'Only the parties see a pending proposal. Other members see pending: false.',
    'rpc',
  ],
  'repo.createRecord': [
    'Members can create ordinary records. Profile and organization records require admin.',
    'repo:<collection>?action=create',
  ],
  'repo.putRecord': [
    'Members can edit their own ordinary records. Other authors’ records and profiles require admin. Use swapRecord to guard an edit.',
    'repo:<collection>?action=update',
  ],
  'repo.deleteRecord': [
    'Members can delete their own ordinary records. Other authors’ records and profiles require admin.',
    'repo:<collection>?action=delete',
  ],
  'repo.applyWrites': [
    'One atomic commit of up to 200 writes. Role and scope checks apply to every write. Use the full $type for each operation. Check the repository before repeating a batch after a lost response.',
    'repo:<collection>?action=<action>',
  ],
  'repo.uploadBlob': [
    'Member or higher. Send raw bytes with Content-Type and Content-Length (5 MB default limit). Reference the returned blob in a separate write.',
    'blob:<mime-type>',
  ],
}

function describe({ lexicon, parameters }) {
  const {
    id,
    defs: { main },
  } = lexicon
  const key = id.replace(/^app\.certified\.(group\.)?/, '')
  if (!Object.hasOwn(policy, key)) throw new Error(`Missing access rules: ${id}`)
  const [note, scope] = policy[key]
  const repo = parameters.find((p) => p.name === 'repo')
  const bodyRepo = main.input?.schema?.properties?.repo
  const details = [main.description.replace(" Proxied through the user's PDS.", ''), note]
  if (key === 'repo.putRecord') {
    details.push(
      'For ordinary records without a CGS author, grant `create` too. Without overwrite permission CGS forces a create-only write.',
    )
  }
  if (key === 'repo.applyWrites') {
    details.push(
      'Grant `create`, `update` or `delete` for each collection and action in the batch.',
    )
  }
  if (repo && !bodyRepo) {
    repo.required = true
    repo.description = 'DID or handle of the target group.'
    details.push('Send `repo` in the query string.')
  } else if (bodyRepo) {
    details.push('Send `repo` in the JSON body for direct service-token calls.')
  }
  if (scope) {
    details.push(
      `API key: \`${scope === 'rpc' ? `rpc:${id}` : scope}\`. Include \`repo\` in the query string.`,
    )
  } else {
    details.push('Service token only.')
  }
  if (key.startsWith('repo.')) {
    details.push(
      `Direct alias: \`com.atproto.${key}\`. Use the method you call as the token’s \`lxm\`.`,
    )
  }
  if (main.errors?.length) {
    details.push(`Declared errors: ${main.errors.map(({ name }) => `\`${name}\``).join(', ')}.`)
  }
  return {
    tags: [id.slice(0, id.lastIndexOf('.'))],
    description: details.join('\n\n'),
    samples: [sample(lexicon, servers[0].url)],
    security: scope ? [{ serviceToken: [] }, { apiKey: [] }] : [{ serviceToken: [] }],
  }
}

const lexicons = readdirSync('../lexicons/app', { recursive: true })
  .filter((name) => name.endsWith('.json'))
  .map((name) => read(`../lexicons/app/${name}`))
  .filter(({ id }) => id !== 'app.certified.group.admin.setOwner')

// Project the current handler behavior where the published Lexicons still
// describe older behavior. Do not change the bindings or their source files.
for (const {
  id,
  defs: { main },
} of lexicons) {
  if (id === 'app.certified.group.register') delete main.output.schema.properties.accountPassword
  if (id === 'app.certified.group.import') {
    main.description =
      'Import an existing account without changing its DID document. CGS stores the app password encrypted and grants ownership to `ownerDid`, which may differ from the caller.'
  }
  if (id === 'app.certified.group.member.remove')
    main.description = 'Remove a member or leave a group.'
  const repo = main.input?.schema?.properties?.repo
  if (repo)
    repo.description =
      'DID or handle of the target group. Use the same group as in the query string if supplied.'
}
lexicons.push(read('../lexicons/com/atproto/repo/defs.json'))
const spec = buildServiceOpenApi(lexicons, {
  info: { title: 'Certified Group Service', version: serviceVersion, description },
  source: 'Certified Group Service Lexicons',
  servers,
  describe,
  securitySchemes: {
    serviceToken: {
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
      description: 'Single-use service token from the caller’s PDS.',
    },
    apiKey: {
      type: 'apiKey',
      in: 'header',
      name: 'X-API-Key',
      description: 'Requires repo in the query string and the issuer’s current role.',
    },
  },
})
if (spec['x-hypercerts-unresolved-references'].length)
  throw new Error('Unresolved CGS schema references')

// Lexicon unions carry a fully qualified $type on the wire, even though
// the property is implicit in each referenced definition.
for (const [id, schema] of Object.entries(spec.components.schemas)) {
  if (!id.startsWith('app.certified.group.repo.applyWrites.')) continue
  const tag = id.replace('applyWrites.', 'applyWrites#')
  schema.properties.$type = { type: 'string', const: tag }
  schema.required = ['$type', ...(schema.required ?? [])]
}
for (const {
  id,
  defs: { main },
} of lexicons) {
  const path = spec.paths[`/xrpc/${id}`]
  if (!path) continue
  const operation = path.get ?? path.post
  if (main.input?.schema) {
    operation.requestBody.content[main.input.encoding].example = example(main.input.schema)
  }
  const params = example(main.parameters)
  for (const param of operation.parameters ?? []) {
    if (param.required && Object.hasOwn(params, param.name)) param.example = params[param.name]
  }
  const responses = operation.responses
  responses[400] = {
    description: 'Check the input, group selectors and any conditional write constraints.',
  }
  responses[401] = { description: 'Check the audience, method, group and token freshness.' }
  responses[403] = { description: 'Check the caller’s role, record authorship and key scopes.' }
  if (
    main.errors?.some(({ name }) =>
      ['GroupNotFound', 'MemberNotFound', 'KeyNotFound', 'NoPendingTransfer'].includes(name),
    )
  ) {
    responses[404] = {
      description: 'The requested resource is missing or not visible to this caller.',
    }
  }
  if (operation['x-lexicon-id'].includes('.repo.')) {
    responses[502] = {
      description: 'Upstream failure. Check the group’s PDS before repeating a write.',
    }
  }
}
spec['x-hypercerts-bindings-version'] = bindingVersion
writeFileSync('openapi.json', JSON.stringify(spec, null, 2) + '\n')
