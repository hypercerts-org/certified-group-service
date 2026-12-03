import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import { registerAuthedMethod, assertCanWithAudit, jsonResponse, resolveGroupDid } from '../util.js'
import type { MemberVisibility } from '../../db/schema.js'
import {
  MEMBER_VISIBILITIES,
  applyMembershipChange,
  getGroupSettings,
  setMemberVisibility,
} from '../../membership/publish.js'

/**
 * app.certified.group.settings.set — change the group's settings. Changing
 * `memberVisibility` publishes or withdraws every member's membership award to
 * match. The setting is saved first; if publishing fails the call fails, and
 * repeating it finishes the job.
 */
export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.settings.set', ctx, {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const { repo, memberVisibility } = xrpcInput?.body as {
        repo: string
        memberVisibility: MemberVisibility
      }
      if (!MEMBER_VISIBILITIES.includes(memberVisibility)) {
        throw new XRPCError(
          400,
          `memberVisibility must be one of: ${MEMBER_VISIBILITIES.join(', ')}`,
          'InvalidVisibility',
        )
      }

      const groupDid = await resolveGroupDid(ctx, auth.credentials, repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      await assertCanWithAudit(
        ctx,
        groupDb,
        callerDid,
        'settings.set',
        { memberVisibility },
        auth.credentials,
      )

      await applyMembershipChange(ctx, groupDid, {
        change: () => setMemberVisibility(groupDb, memberVisibility),
      })

      await ctx.audit.log(groupDb, callerDid, 'settings.set', 'permitted', {
        memberVisibility,
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      const settings = await getGroupSettings(groupDb)
      return jsonResponse({ memberVisibility: settings.memberVisibility })
    },
  })
}
