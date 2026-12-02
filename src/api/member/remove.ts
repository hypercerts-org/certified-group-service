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
import { ROLE_HIERARCHY, canPerform, type Role } from '../../rbac/permissions.js'
import { updateMembershipAwards } from '../../badges/membership.js'

export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.member.remove', ctx, {
    handler: async ({ auth, input: xrpcInput }) => {
      const { callerDid } = auth.credentials
      const { repo, memberDid, eraseHistory } = xrpcInput?.body as {
        repo?: string
        memberDid: string
        eraseHistory?: boolean
      }
      const erase = eraseHistory === true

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

      // Erasing the public record of a membership is admin-level. A non-self
      // removal already passed the admin check above; self-removal skipped it,
      // so a plain member leaving may end their award but not delete it.
      if (erase && callerDid === memberDid && !canPerform(target.role, 'member.remove')) {
        const reason = 'eraseHistory requires the admin or owner role'
        await ctx.audit.log(groupDb, callerDid, 'member.remove', 'denied', {
          memberDid,
          eraseHistory: true,
          ...(auth.credentials.authKind === 'apiKey'
            ? { apiKeyRef: auth.credentials.apiKeyRef }
            : {}),
          reason,
        })
        throw new ForbiddenError(reason)
      }

      const groupRaw = ctx.groupDbs.getRaw(groupDid)
      ctx.memberIndex.remove(groupRaw, groupDid, memberDid)

      // If the removed member was a party to a pending ownership transfer, that
      // proposal is now stale — drop it so it can't be resurrected if the DID is
      // re-added later within the TTL.
      await ctx.pendingTransfers.clearIfParty(groupDb, memberDid)

      await ctx.audit.log(groupDb, callerDid, 'member.remove', 'permitted', {
        memberDid,
        ...(erase ? { eraseHistory: true } : {}),
        ...(auth.credentials.authKind === 'apiKey'
          ? { apiKeyRef: auth.credentials.apiKeyRef }
          : {}),
      })

      // End the membership badge award (validUntil = now), or with eraseHistory
      // delete every award this member holds in the group's repo. Best-effort:
      // a failed write is left pending and never fails member.remove.
      await updateMembershipAwards(
        ctx,
        groupDid,
        erase ? { erase: [memberDid] } : { reconcile: [memberDid] },
      )

      return jsonResponse({})
    },
  })
}
