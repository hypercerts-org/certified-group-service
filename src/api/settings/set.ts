import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import { registerAuthedMethod, assertCanWithAudit, jsonResponse, resolveGroupDid } from '../util.js'
import {
  MEMBERSHIP_VISIBILITIES,
  getMembershipVisibility,
  isMembershipVisibility,
  setMembershipVisibility,
  syncMembershipAwards,
} from '../../badges/membership.js'

/**
 * app.certified.group.settings.set — change the group's settings. Admin or owner.
 *
 * `membershipVisibility` decides whether membership is published as badge
 * awards in the group's repo. Changing it never rewrites existing records, with
 * one exception: whenever the resulting value is `public` or `memberChoice`,
 * the call also reconciles — it opens awards for current members who lack one
 * (the backfill when switching back from `none`, or for a group that predates
 * membership badges) and retries award writes left pending by an earlier PDS
 * failure. Setting the current value again is therefore the way to run that
 * reconciliation. Setting `none` writes nothing.
 */
export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.settings.set', ctx, {
    handler: async ({ auth, input }) => {
      const { callerDid } = auth.credentials
      const { repo, membershipVisibility } = (input?.body ?? {}) as {
        repo?: string
        membershipVisibility?: unknown
      }

      // The lexicon declares an open string (knownValues), so the closed set is
      // enforced here, before any async work.
      if (!isMembershipVisibility(membershipVisibility)) {
        throw new XRPCError(
          400,
          `membershipVisibility must be one of: ${MEMBERSHIP_VISIBILITIES.join(', ')}`,
          'InvalidMembershipVisibility',
        )
      }

      const groupDid = await resolveGroupDid(ctx, auth.credentials, repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      await assertCanWithAudit(
        ctx,
        groupDb,
        callerDid,
        'settings.set',
        { membershipVisibility },
        auth.credentials,
      )

      const previous = await getMembershipVisibility(groupDb)
      await setMembershipVisibility(groupDb, membershipVisibility)

      await ctx.audit.log(groupDb, callerDid, 'settings.set', 'permitted', {
        membershipVisibility,
        previousMembershipVisibility: previous,
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      const membershipAwards =
        membershipVisibility === 'none' ? undefined : await syncMembershipAwards(ctx, groupDid)

      return jsonResponse({
        groupDid,
        membershipVisibility,
        ...(membershipAwards ? { membershipAwards } : {}),
      })
    },
  })
}
