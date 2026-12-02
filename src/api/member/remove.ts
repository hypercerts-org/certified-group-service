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
import {
  eraseFormerMemberAwards,
  highestAwardRole,
  recordRemovalInTransaction,
  scheduleMembershipFlush,
} from '../../badges/membership.js'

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
        // A former member's badge history can still be erased by an admin or
        // owner (the role check above already passed): their awards are deleted
        // and the call succeeds. Nothing to erase is still MemberNotFound.
        const formerRole = erase ? await highestAwardRole(groupDb, memberDid) : null
        if (formerRole) {
          const keyRef =
            auth.credentials.authKind === 'apiKey' ? { apiKeyRef: auth.credentials.apiKeyRef } : {}
          // The rule for removing a member, applied to the highest role their
          // awards record: an admin cannot erase a former admin's or owner's
          // history. The owner, who outranks every former member, can.
          if (callerRole !== 'owner' && ROLE_HIERARCHY[callerRole!] <= ROLE_HIERARCHY[formerRole]) {
            const reason =
              'Cannot erase the history of a former member who held a role equal to or higher than yours'
            await ctx.audit.log(groupDb, callerDid, 'member.remove', 'denied', {
              memberDid,
              eraseHistory: true,
              formerMember: true,
              ...keyRef,
              reason,
            })
            throw new ForbiddenError(reason)
          }
          await eraseFormerMemberAwards(ctx, groupDid, memberDid)
          await ctx.audit.log(groupDb, callerDid, 'member.remove', 'permitted', {
            memberDid,
            eraseHistory: true,
            formerMember: true,
            ...keyRef,
          })
          return jsonResponse({})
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

      // The membership badge change (end the award, or mark every award for
      // deletion) commits in the same transaction as the removal, so a crash
      // cannot keep one and lose the other. The PDS writes follow in the
      // background.
      const groupRaw = ctx.groupDbs.getRaw(groupDid)
      const now = new Date().toISOString()
      ctx.memberIndex.remove(groupRaw, groupDid, memberDid, (raw) =>
        recordRemovalInTransaction(raw, memberDid, erase, now),
      )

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

      // Write the ended (or delete the erased) awards in the background; a
      // failed write is left pending and never fails member.remove.
      scheduleMembershipFlush(ctx, groupDid)

      return jsonResponse({})
    },
  })
}
