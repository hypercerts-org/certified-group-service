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
import { applyMembershipChange, memberPublicStates } from '../../membership/publish.js'

export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.member.add', ctx, {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const {
        repo,
        memberDid,
        role,
        public: isPublic,
        note,
      } = xrpcInput?.body as {
        repo?: string
        memberDid: string
        role: Role
        public?: boolean
        note?: string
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

      // Add to the roster and publish the membership award (if the group's
      // visibility makes it public) as one step: if the award cannot be
      // written, the member is taken off the roster again and the call fails,
      // so a retry starts clean.
      let added = false
      await applyMembershipChange(ctx, groupDid, {
        scope: [memberDid],
        change: async () => {
          try {
            ctx.memberIndex.add(groupRaw, groupDid, memberDid, role, callerDid)
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            if (msg.includes('UNIQUE constraint failed: group_members.member_did')) {
              throw new ConflictError('Member already exists', 'MemberAlreadyExists')
            }
            throw err
          }
          added = true
          await groupDb
            .updateTable('group_members')
            .set({ public: isPublic === false ? 0 : 1, note: note || null })
            .where('member_did', '=', memberDid)
            .execute()
        },
        undo: () => {
          if (added) ctx.memberIndex.remove(groupRaw, groupDid, memberDid)
        },
      })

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

      const state = (await memberPublicStates(groupDb, [memberDid])).get(memberDid)

      return jsonResponse({
        memberDid: member.member_did,
        role: member.role,
        addedBy: callerDid,
        addedAt: sqliteToIso(member.added_at),
        ...state,
      })
    },
  })
}
