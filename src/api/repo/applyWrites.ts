import type { ComAtprotoRepoApplyWrites } from '@atproto/api'
import type { Server } from '@atproto/xrpc-server'
import { InvalidRequestError } from '@atproto/xrpc-server'
import type { Kysely } from 'kysely'
import type { AppContext } from '../../context.js'
import type { GroupDatabase } from '../../db/schema.js'
import type { Operation } from '../../rbac/permissions.js'
import {
  registerAuthedMethod,
  jsonResponse,
  assertCanWithAudit,
  proxyToPds,
  resolveGroupDid,
  type AuthedMethodConfig,
} from '../util.js'

/** The PDS refuses larger batches. Checked here too: the com.atproto alias has no schema. */
const MAX_WRITES = 200

type RecordValue = { [x: string]: unknown }

type Write =
  | { action: 'create'; collection: string; rkey?: string; value: RecordValue }
  | { action: 'update'; collection: string; rkey: string; value: RecordValue }
  | { action: 'delete'; collection: string; rkey: string }

type PdsWrite = ComAtprotoRepoApplyWrites.InputSchema['writes'][number]

function isObject(v: unknown): v is RecordValue {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Read one write from the request body. Callers of the app.certified lexicon
 * send `$type` `app.certified.group.repo.applyWrites#create` (etc.); callers of
 * the com.atproto alias send `com.atproto.repo.applyWrites#create`. Only the
 * action after `#` matters. The alias is not schema-validated, so check here.
 */
function parseWrite(raw: unknown, index: number): Write {
  const bad = (msg: string) => new InvalidRequestError(`writes[${index}]: ${msg}`)
  if (!isObject(raw)) throw bad('must be an object')
  const action = typeof raw.$type === 'string' ? raw.$type.split('#')[1] : undefined
  const { collection, rkey, value } = raw
  if (typeof collection !== 'string') throw bad('collection is required')
  if (rkey !== undefined && typeof rkey !== 'string') throw bad('rkey must be a string')

  if (action === 'create') {
    if (!isObject(value)) throw bad('value is required')
    return { action, collection, rkey, value }
  }
  if (action === 'update' || action === 'delete') {
    if (rkey === undefined) throw bad('rkey is required')
    if (action === 'delete') return { action, collection, rkey }
    if (!isObject(value)) throw bad('value is required')
    return { action, collection, rkey, value }
  }
  throw bad('unknown $type')
}

function toPdsWrite(write: Write): PdsWrite {
  const { collection } = write
  switch (write.action) {
    case 'create':
      return {
        $type: 'com.atproto.repo.applyWrites#create',
        collection,
        rkey: write.rkey,
        value: write.value,
      }
    case 'update':
      return {
        $type: 'com.atproto.repo.applyWrites#update',
        collection,
        rkey: write.rkey,
        value: write.value,
      }
    case 'delete':
      return { $type: 'com.atproto.repo.applyWrites#delete', collection, rkey: write.rkey }
  }
}

/**
 * The RBAC operation a write needs: the same rule as the single-record methods.
 *
 * - create: `createRecord`. A batch create fails at the PDS if the key already
 *   exists, so it can never overwrite (putRecord's create-only guard is built in).
 * - update: `putRecord:profile` for the group's Bluesky profile, otherwise
 *   own/any by recorded authorship. With no authorship row the caller is not
 *   known to have written the record, so it needs `putAnyRecord`.
 * - delete: own/any by recorded authorship, as deleteRecord.
 */
async function operationFor(
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  callerDid: string,
  write: Write,
): Promise<Operation> {
  if (write.action === 'create') return 'createRecord'
  if (
    write.action === 'update' &&
    write.collection === 'app.bsky.actor.profile' &&
    write.rkey === 'self'
  ) {
    return 'putRecord:profile'
  }
  const author = await groupDb
    .selectFrom('group_record_authors')
    .select('author_did')
    .where('record_uri', '=', `at://${groupDid}/${write.collection}/${write.rkey}`)
    .executeTakeFirst()
  const own = author?.author_did === callerDid
  if (write.action === 'update') return own ? 'putOwnRecord' : 'putAnyRecord'
  return own ? 'deleteOwnRecord' : 'deleteAnyRecord'
}

export default function (server: Server, ctx: AppContext) {
  const config: AuthedMethodConfig = {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const input = xrpcInput?.body as {
        repo: string
        validate?: boolean
        writes?: unknown
        swapCommit?: string
      }
      if (!Array.isArray(input?.writes) || input.writes.length === 0) {
        throw new InvalidRequestError('writes must be a non-empty array')
      }
      if (input.writes.length > MAX_WRITES) {
        throw new InvalidRequestError(`Too many writes. Max: ${MAX_WRITES}`)
      }
      const writes = input.writes.map(parseWrite)

      const groupDid = await resolveGroupDid(ctx, auth.credentials, input.repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      // Authorize every write before sending anything. One refusal refuses the
      // whole batch (assertCanWithAudit audits the denial and throws).
      const operations: Operation[] = []
      for (const write of writes) {
        const operation = await operationFor(groupDb, groupDid, callerDid, write)
        await assertCanWithAudit(
          ctx,
          groupDb,
          callerDid,
          operation,
          { collection: write.collection, rkey: write.rkey },
          auth.credentials,
        )
        operations.push(operation)
      }

      // Send the resolved group DID as `repo`: the caller may have supplied a
      // handle, which the PDS won't accept.
      const response = await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
        agent.com.atproto.repo.applyWrites({
          repo: groupDid,
          validate: input.validate,
          swapCommit: input.swapCommit,
          writes: writes.map(toPdsWrite),
        }),
      )

      // The PDS committed the whole batch. Mirror it in the authorship table, as
      // the single-record methods do, and audit each write.
      const results = response.data.results ?? []
      await Promise.all(
        writes.flatMap((write, i): Promise<unknown>[] => {
          const result = results[i]
          // Creates take their URI from the PDS result (the key may be
          // server-assigned); updates and deletes name their key.
          const uri =
            result && 'uri' in result
              ? result.uri
              : write.rkey !== undefined
                ? `at://${groupDid}/${write.collection}/${write.rkey}`
                : undefined
          const audit = ctx.audit.log(groupDb, callerDid, operations[i], 'permitted', {
            collection: write.collection,
            rkey: uri?.split('/').pop(),
          })
          if (uri === undefined) return [audit]
          if (write.action === 'delete') {
            return [
              audit,
              groupDb.deleteFrom('group_record_authors').where('record_uri', '=', uri).execute(),
            ]
          }
          if (operations[i] === 'putRecord:profile') return [audit]
          return [
            audit,
            groupDb
              .insertInto('group_record_authors')
              .values({ record_uri: uri, author_did: callerDid, collection: write.collection })
              .onConflict((oc) => oc.column('record_uri').doNothing())
              .execute(),
          ]
        }),
      )

      return jsonResponse(response.data)
    },
  }
  registerAuthedMethod(server, 'app.certified.group.repo.applyWrites', ctx, config)
  registerAuthedMethod(server, 'com.atproto.repo.applyWrites', ctx, config)
}
