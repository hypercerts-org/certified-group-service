import type { ComAtprotoRepoApplyWrites } from '@atproto/api'
import type { Server } from '@atproto/xrpc-server'
import { InvalidRequestError } from '@atproto/xrpc-server'
import type { Kysely } from 'kysely'
import type { AppContext } from '../../context.js'
import type { GroupDatabase } from '../../db/schema.js'
import { isGroupProfile, type Operation } from '../../rbac/permissions.js'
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

const APP_NSID = 'app.certified.group.repo.applyWrites'
const COM_NSID = 'com.atproto.repo.applyWrites'

/**
 * The PDS labels each result `com.atproto.repo.applyWrites#createResult` (etc.).
 * A client of our lexicon checks results against
 * `app.certified.group.repo.applyWrites#createResult` and would reject the
 * response, after the PDS had already committed the batch. So answer each
 * method in its own lexicon's names: relabel on ours, pass through on the alias.
 */
function resultsLabelledFor(nsid: string, data: ComAtprotoRepoApplyWrites.OutputSchema) {
  if (nsid === COM_NSID || !data.results) return data
  return {
    ...data,
    results: data.results.map((result) => ({
      ...result,
      $type: result.$type.replace(`${COM_NSID}#`, `${nsid}#`),
    })),
  }
}

/**
 * Read one write from the request body. Each method accepts only its own
 * lexicon's `$type` values, as a PDS does: `app.certified.group.repo.applyWrites#create`
 * (etc.) on ours, `com.atproto.repo.applyWrites#create` on the alias. The alias
 * is not schema-validated, so check the shape here.
 */
function parseWrite(nsid: string, raw: unknown, index: number): Write {
  const bad = (msg: string) => new InvalidRequestError(`writes[${index}]: ${msg}`)
  if (!isObject(raw)) throw bad('must be an object')
  const prefix = `${nsid}#`
  const action =
    typeof raw.$type === 'string' && raw.$type.startsWith(prefix)
      ? raw.$type.slice(prefix.length)
      : undefined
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

/** The operation for each action on one of the group's profile records. */
const PROFILE_OPERATION = {
  create: 'createRecord:profile',
  update: 'putRecord:profile',
  delete: 'deleteRecord:profile',
} as const satisfies Record<Write['action'], Operation>

/**
 * The RBAC operation a write needs: the same rule as the single-record methods.
 *
 * - The group's profile records (see `isGroupProfile`) are admin-only for every
 *   action, whoever wrote them.
 * - create: `createRecord`. A batch create fails at the PDS if the key already
 *   exists, so it can never overwrite (putRecord's create-only guard is built in).
 * - update: own/any by recorded authorship. With no authorship row the caller
 *   is not known to have written the record, so it needs `putAnyRecord`.
 * - delete: own/any by recorded authorship, as deleteRecord.
 */
async function operationFor(
  ctx: AppContext,
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  callerDid: string,
  write: Write,
): Promise<Operation> {
  if (isGroupProfile(write.collection, write.rkey)) {
    return PROFILE_OPERATION[write.action]
  }
  if (write.action === 'create') return 'createRecord'
  const uri = `at://${groupDid}/${write.collection}/${write.rkey}`
  const own = await ctx.rbac.isAuthor(groupDb, uri, callerDid)
  if (write.action === 'update') return own ? 'putOwnRecord' : 'putAnyRecord'
  return own ? 'deleteOwnRecord' : 'deleteAnyRecord'
}

export default function (server: Server, ctx: AppContext) {
  const configFor = (nsid: string): AuthedMethodConfig => ({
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
      const writes = input.writes.map((raw, i) => parseWrite(nsid, raw, i))

      const groupDid = await resolveGroupDid(ctx, auth.credentials, input.repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      // Authorize every write before sending anything. One refusal refuses the
      // whole batch (assertCanWithAudit audits the denial and throws).
      const operations: Operation[] = []
      for (const write of writes) {
        const operation = await operationFor(ctx, groupDb, groupDid, callerDid, write)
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
      // the single-record methods do, and audit each write. Applied in write
      // order in one transaction, because a batch may touch the same key twice
      // (for example delete then create).
      const { results } = response.data
      if (!results) {
        ctx.logger.warn(
          { groupDid },
          'applyWrites: PDS returned no results; created keys untracked',
        )
      }
      await groupDb.transaction().execute(async (trx) => {
        for (const [i, write] of writes.entries()) {
          const result = results?.[i]
          // Creates take their URI from the PDS result (the key may be
          // server-assigned); updates and deletes name their key.
          const uri =
            result && 'uri' in result
              ? result.uri
              : write.rkey !== undefined
                ? `at://${groupDid}/${write.collection}/${write.rkey}`
                : undefined
          await ctx.audit.log(trx, callerDid, operations[i], 'permitted', {
            collection: write.collection,
            rkey: uri?.split('/').pop(),
          })
          if (uri === undefined) continue
          if (write.action === 'delete') {
            await trx.deleteFrom('group_record_authors').where('record_uri', '=', uri).execute()
          } else if (!isGroupProfile(write.collection, write.rkey)) {
            // Profile records get no authorship row, as in createRecord and putRecord.
            await trx
              .insertInto('group_record_authors')
              .values({ record_uri: uri, author_did: callerDid, collection: write.collection })
              .onConflict((oc) => oc.column('record_uri').doNothing())
              .execute()
          }
        }
      })

      return jsonResponse(resultsLabelledFor(nsid, response.data))
    },
  })
  registerAuthedMethod(server, APP_NSID, ctx, configFor(APP_NSID))
  registerAuthedMethod(server, COM_NSID, ctx, configFor(COM_NSID))
}
