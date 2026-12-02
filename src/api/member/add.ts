import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import { ensureValidDid } from '@atproto/syntax'
import type { AppContext } from '../../context.js'
import {
  registerAuthedMethod,
  assertCanWithAudit,
  jsonResponse,
  sqliteToIso,
  resolveGroupDid,
} from '../util.js'
import { ConflictError, ForbiddenError } from '../../errors.js'
import { ASSIGNABLE_ROLES, ROLE_HIERARCHY, type Role } from '../../rbac/permissions.js'
import { updateMembershipAwards } from '../../badges/membership.js'

export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.member.add', ctx, {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const { repo, memberDid, role } = xrpcInput?.body as {
        repo?: string
        memberDid: string
        role: Role
      }

      // Validate inputs before any async work
      ensureValidDid(memberDid)
      if (!ASSIGNABLE_ROLES.includes(role)) {
        throw new XRPCError(
          400,
          `Role must be one of: ${ASSIGNABLE_ROLES.join(', ')}`,
          'InvalidRole',
        )
      }

      const groupDid = await resolveGroupDid(ctx, auth.credentials, repo)
      const groupDb = ctx.groupDbs.get(groupDid)
      const groupRaw = ctx.groupDbs.getRaw(groupDid)

      const callerRole = await assertCanWithAudit(
        ctx,
        groupDb,
        callerDid,
        'member.add',
        { memberDid, role },
        auth.credentials,
      )

      // Cannot assign equal or higher role
      if (ROLE_HIERARCHY[callerRole] <= ROLE_HIERARCHY[role]) {
        throw new ForbiddenError('Cannot assign a role equal to or higher than your own')
      }

      try {
        ctx.memberIndex.add(groupRaw, groupDid, memberDid, role, callerDid)
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('UNIQUE constraint failed: group_members.member_did')) {
          throw new ConflictError('Member already exists', 'MemberAlreadyExists')
        }
        throw err
      }

      const member = await groupDb
        .selectFrom('group_members')
        .select(['member_did', 'role', 'added_at'])
        .where('member_did', '=', memberDid)
        .executeTakeFirstOrThrow()

      await ctx.audit.log(groupDb, callerDid, 'member.add', 'permitted', {
        memberDid,
        role,
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      // Publish the membership badge award, if the group's visibility allows it.
      // Best-effort: a failed write is left pending and never fails member.add.
      await updateMembershipAwards(ctx, groupDid, { reconcile: [memberDid] })

      return jsonResponse({
        memberDid: member.member_did,
        role: member.role,
        addedBy: callerDid,
        addedAt: sqliteToIso(member.added_at),
      })
    },
  })
}
