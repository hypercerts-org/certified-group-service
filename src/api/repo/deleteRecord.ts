import { ComAtprotoRepoGetRecord } from '@atproto/api'
import type { Server } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import {
  registerAuthedMethod,
  jsonResponse,
  assertCanWithAudit,
  proxyToPds,
  resolveGroupDid,
  type AuthedMethodConfig,
} from '../util.js'
import { canPerform, isGroupProfile, type Operation } from '../../rbac/permissions.js'

export default function (server: Server, ctx: AppContext) {
  const config: AuthedMethodConfig = {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const input = xrpcInput?.body as {
        repo: string
        collection: string
        rkey: string
      }

      const groupDid = await resolveGroupDid(ctx, auth.credentials, input.repo)

      const groupDb = ctx.groupDbs.get(groupDid)
      const recordUri = `at://${groupDid}/${input.collection}/${input.rkey}`
      const detail = { collection: input.collection, rkey: input.rkey }
      const authorize = (operation: Operation) =>
        assertCanWithAudit(ctx, groupDb, callerDid, operation, detail, auth.credentials)

      let operation: Operation
      let alreadyDeleted = false
      if (isGroupProfile(input.collection)) {
        // The group's profile records are admin-only whoever wrote them.
        operation = 'deleteRecord:profile'
        await authorize(operation)
      } else {
        // Every other delete needs at least the member right to delete, so
        // refuse anyone without it before asking the PDS anything.
        const role = await authorize('deleteOwnRecord')
        if (await ctx.rbac.isAuthor(groupDb, recordUri, callerDid)) {
          operation = 'deleteOwnRecord'
        } else if (canPerform(role, 'deleteAnyRecord')) {
          // Admins go straight to the PDS, which does nothing for a record
          // that is already gone.
          operation = 'deleteAnyRecord'
        } else {
          // A member may not delete someone else's record, but deleting one
          // that is already gone succeeds at the PDS without doing anything.
          // Without this, a member's retry or double click is refused (403),
          // because a missing record has no author row and would count as
          // someone else's.
          alreadyDeleted = !(await recordExists(ctx, groupDid, input.collection, input.rkey))
          operation = alreadyDeleted ? 'deleteOwnRecord' : 'deleteAnyRecord'
          if (!alreadyDeleted) await authorize(operation)
        }
      }

      // A delete of an already-deleted record changes nothing, here or at the
      // PDS: if someone wrote the record again since the check, this caller
      // may not be allowed to delete it, and its author row must stay.
      if (alreadyDeleted) {
        await ctx.audit.log(groupDb, callerDid, operation, 'permitted', {
          ...detail,
          alreadyDeleted: true,
        })
        return jsonResponse({})
      }

      // Send the resolved group DID as `repo`, since the caller may have
      // supplied a handle, which the PDS won't accept.
      await proxyToPds(ctx.pdsAgents, groupDid, (agent) =>
        agent.com.atproto.repo.deleteRecord({ ...input, repo: groupDid }),
      )

      await Promise.all([
        groupDb.deleteFrom('group_record_authors').where('record_uri', '=', recordUri).execute(),
        ctx.audit.log(groupDb, callerDid, operation, 'permitted', detail),
      ])

      return jsonResponse({})
    },
  }
  registerAuthedMethod(server, 'app.certified.group.repo.deleteRecord', ctx, config)
  registerAuthedMethod(server, 'com.atproto.repo.deleteRecord', ctx, config)
}

/**
 * Whether the record is in the group's repo, read from the group's PDS.
 *
 * A record taken down by the PDS operator also reads as missing, although the
 * PDS would still delete it. A member's delete of one then succeeds without
 * changing anything.
 */
async function recordExists(
  ctx: AppContext,
  groupDid: string,
  collection: string,
  rkey: string,
): Promise<boolean> {
  return proxyToPds(ctx.pdsAgents, groupDid, async (agent) => {
    try {
      await agent.com.atproto.repo.getRecord({ repo: groupDid, collection, rkey })
      return true
    } catch (err) {
      if (err instanceof ComAtprotoRepoGetRecord.RecordNotFoundError) return false
      throw err
    }
  })
}
