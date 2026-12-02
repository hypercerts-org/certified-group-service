import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import { registerAuthedMethod, assertCanWithAudit, jsonResponse, resolveGroupDid } from '../util.js'
import { ForbiddenError } from '../../errors.js'
import { ROLE_HIERARCHY, type Role } from '../../rbac/permissions.js'
import { updateMembershipAwards } from '../../badges/membership.js'

export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.role.set', ctx, {
    handler: async ({ auth, input }) => {
      const { callerDid } = auth.credentials
      // Both fields are lexicon-required, so xrpc-server rejects a missing body
      // with a 400 before this runs. Guard anyway rather than destructure a
      // possibly-undefined body, so a lexicon edit can't turn this into a 500.
      const {
        repo,
        memberDid,
        role: newRole,
      } = (input?.body ?? {}) as {
        repo?: string
        memberDid?: string
        role?: string
      }

      if (typeof memberDid !== 'string' || memberDid.length === 0) {
        throw new XRPCError(400, 'Missing memberDid', 'InvalidRequest')
      }

      // `Object.hasOwn`, not `in`: `in` also matches inherited keys, so a role of
      // `"toString"` or `"constructor"` would pass validation, read back as an
      // `undefined` level in the promote-above-own-role check below (making that
      // comparison false), and be written to the member row verbatim.
      if (typeof newRole !== 'string' || !Object.hasOwn(ROLE_HIERARCHY, newRole)) {
        throw new XRPCError(
          400,
          `Role must be one of: ${Object.keys(ROLE_HIERARCHY).join(', ')}`,
          'InvalidRole',
        )
      }

      const groupDid = await resolveGroupDid(ctx, auth.credentials, repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      // RBAC check and target lookup are independent — run in parallel
      const [callerRole, target] = await Promise.all([
        assertCanWithAudit(
          ctx,
          groupDb,
          callerDid,
          'role.set',
          { memberDid, newRole },
          auth.credentials,
        ),
        groupDb
          .selectFrom('group_members')
          .select('role')
          .where('member_did', '=', memberDid)
          .executeTakeFirst(),
      ])
      if (!target) {
        throw new XRPCError(404, 'Member not found', 'MemberNotFound')
      }

      // Owner role is immutable via role.set. Each group has exactly one owner
      // (the registrant). Ownership transfer is a distinct operation that should
      // be handled separately — it requires additional safeguards (confirmation,
      // audit trail, potential cooldown) beyond a simple role change.
      if (target.role === 'owner') {
        throw new XRPCError(
          400,
          'Cannot change the owner role — use ownership transfer instead',
          'CannotModifyOwner',
        )
      }
      if (newRole === 'owner') {
        throw new XRPCError(
          400,
          'Cannot promote to owner — use ownership transfer instead',
          'CannotPromoteToOwner',
        )
      }

      // Cannot promote above own role
      if (ROLE_HIERARCHY[callerRole] < ROLE_HIERARCHY[newRole as Role]) {
        throw new ForbiddenError('Cannot promote above your own role')
      }

      const groupRaw = ctx.groupDbs.getRaw(groupDid)
      ctx.memberIndex.updateRole(groupRaw, groupDid, memberDid, newRole)

      // A role change to a party of a pending ownership transfer invalidates it:
      // the owner proposed a specific member in a specific role, and that has now
      // changed underneath the proposal. Drop it rather than let it linger.
      await ctx.pendingTransfers.clearIfParty(groupDb, memberDid)

      await ctx.audit.log(groupDb, callerDid, 'role.set', 'permitted', {
        memberDid,
        previousRole: target.role,
        newRole,
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      // Rewrite the award's note with the new role. Best-effort, like member.add.
      await updateMembershipAwards(ctx, groupDid, { reconcile: [memberDid] })

      return jsonResponse({ memberDid, role: newRole })
    },
  })
}
