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
import { ForbiddenError } from '../../errors.js'
import { ROLE_HIERARCHY } from '../../rbac/permissions.js'
import { applyMembershipChange, memberPublicStates } from '../../membership/publish.js'

/**
 * app.certified.group.member.update — change how a member appears publicly:
 * their publish choice (used in `perMember` visibility) and their role title
 * (the membership award's `note`). The change is saved first; the award is then
 * published, rewritten or withdrawn to match. If that fails the call fails, and
 * repeating it finishes the job.
 */
export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.member.update', ctx, {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const {
        repo,
        memberDid,
        public: isPublic,
        note,
      } = xrpcInput?.body as {
        repo: string
        memberDid: string
        public?: boolean
        note?: string
      }
      ensureValidDid(memberDid)

      const groupDid = await resolveGroupDid(ctx, auth.credentials, repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      const callerRole = await assertCanWithAudit(
        ctx,
        groupDb,
        callerDid,
        'member.update',
        { memberDid },
        auth.credentials,
      )

      const target = await groupDb
        .selectFrom('group_members')
        .select('role')
        .where('member_did', '=', memberDid)
        .executeTakeFirst()
      if (!target) throw new XRPCError(404, 'Member not found', 'MemberNotFound')

      // Admins manage themselves and members below them; the owner manages everyone.
      if (callerDid !== memberDid && ROLE_HIERARCHY[callerRole] <= ROLE_HIERARCHY[target.role]) {
        throw new ForbiddenError('Cannot update a member with equal or higher role')
      }

      await applyMembershipChange(ctx, groupDid, {
        scope: [memberDid],
        change: async () => {
          if (isPublic === undefined && note === undefined) return
          await groupDb
            .updateTable('group_members')
            .set({
              ...(isPublic !== undefined ? { public: isPublic ? 1 : 0 } : {}),
              ...(note !== undefined ? { note: note || null } : {}),
            })
            .where('member_did', '=', memberDid)
            .execute()
        },
      })

      await ctx.audit.log(groupDb, callerDid, 'member.update', 'permitted', {
        memberDid,
        ...(isPublic !== undefined ? { public: isPublic } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      const member = await groupDb
        .selectFrom('group_members')
        .select(['member_did', 'role', 'added_by', 'added_at'])
        .where('member_did', '=', memberDid)
        .executeTakeFirst()
      if (!member) throw new XRPCError(404, 'Member not found', 'MemberNotFound')
      const state = (await memberPublicStates(groupDb, [memberDid])).get(memberDid)

      return jsonResponse({
        did: member.member_did,
        role: member.role,
        addedBy: member.added_by,
        addedAt: sqliteToIso(member.added_at),
        public: true,
        ...state,
      })
    },
  })
}
