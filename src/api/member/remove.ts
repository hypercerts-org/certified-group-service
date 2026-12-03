import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import {
  registerAuthedMethod,
  assertCanWithAudit,
  jsonResponse,
  assertKeyScopeWithAudit,
  resolveGroupDid,
} from '../util.js'
import { ForbiddenError } from '../../errors.js'
import { ROLE_HIERARCHY, type Role } from '../../rbac/permissions.js'
import { endMembership } from '../../membership/publish.js'

export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.member.remove', ctx, {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const { repo, memberDid, eraseHistory } = xrpcInput?.body as {
        repo?: string
        memberDid: string
        eraseHistory?: boolean
      }

      const groupDid = await resolveGroupDid(ctx, auth.credentials, repo)
      const groupDb = ctx.groupDbs.get(groupDid)

      // Check the key's scope before the membership lookup, so a key without the
      // `member.remove` scope always gets 403 and cannot learn whether memberDid
      // is a member from a 403 vs 404. This also scope-gates the self-removal
      // path (which skips the role check below) for a key.
      await assertKeyScopeWithAudit(
        ctx,
        groupDb,
        callerDid,
        'member.remove',
        { memberDid },
        auth.credentials,
      )

      // Fetch target role and (for non-self removal) RBAC check in parallel
      const [target, callerRole] = await Promise.all([
        groupDb
          .selectFrom('group_members')
          .select('role')
          .where('member_did', '=', memberDid)
          .executeTakeFirst(),
        // Self-removal skips the role check so plain members can leave.
        callerDid !== memberDid
          ? assertCanWithAudit(
              ctx,
              groupDb,
              callerDid,
              'member.remove',
              { memberDid },
              auth.credentials,
            )
          : Promise.resolve(null),
      ])

      if (!target) {
        if (callerDid === memberDid) {
          throw new XRPCError(403, 'Not a member of this group', 'Forbidden')
        }
        throw new XRPCError(404, 'Member not found', 'MemberNotFound')
      }

      if (target.role === 'owner') {
        throw new XRPCError(400, 'Cannot remove an owner — demote first', 'CannotRemoveOwner')
      }

      // Cannot remove a member with equal or higher role (non-self removal only)
      if (
        callerDid !== memberDid &&
        ROLE_HIERARCHY[callerRole!] <= ROLE_HIERARCHY[target.role as Role]
      ) {
        throw new ForbiddenError('Cannot remove a member with equal or higher role')
      }

      // End (or with eraseHistory, delete) the member's public membership award
      // first and take them off the roster only once that succeeded, so a
      // removed member never keeps an open award.
      const groupRaw = ctx.groupDbs.getRaw(groupDid)
      await endMembership(ctx, groupDid, memberDid, {
        erase: eraseHistory === true,
        removeFromRoster: () => ctx.memberIndex.remove(groupRaw, groupDid, memberDid),
      })

      // If the removed member was a party to a pending ownership transfer, that
      // proposal is now stale — drop it so it can't be resurrected if the DID is
      // re-added later within the TTL.
      await ctx.pendingTransfers.clearIfParty(groupDb, memberDid)

      await ctx.audit.log(groupDb, callerDid, 'member.remove', 'permitted', {
        memberDid,
        ...(eraseHistory === true ? { eraseHistory: true } : {}),
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      return jsonResponse({})
    },
  })
}
