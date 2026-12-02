import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import { registerAuthedMethod, jsonResponse, assertCanWithAudit } from '../util.js'
import { getMembershipVisibility } from '../../badges/membership.js'

/**
 * app.certified.group.settings.get — read the group's settings. Any member may
 * read them (for an API key, the `rpc:` scope is also enforced).
 */
export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.settings.get', ctx, {
    handler: async ({ auth }) => {
      const { callerDid, groupDid, authKind, scopes, apiKeyRef } = auth.credentials
      if (!groupDid) {
        throw new XRPCError(400, 'Missing repo', 'InvalidRequest')
      }
      const groupDb = ctx.groupDbs.get(groupDid)

      await assertCanWithAudit(ctx, groupDb, callerDid, 'settings.get', undefined, {
        authKind,
        scopes,
        apiKeyRef,
      })

      return jsonResponse({
        groupDid,
        membershipVisibility: await getMembershipVisibility(groupDb),
      })
    },
  })
}
