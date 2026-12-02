import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import { registerAuthedMethod, jsonResponse, assertCanWithAudit } from '../util.js'
import { endMembershipAwardsForDestroy } from '../../badges/membership.js'

/**
 * app.certified.group.destroy — remove a group from the group service.
 *
 * Inverse of register/import: drops the group's stored credentials (groups
 * row), its member index entries, and its per-group database. The underlying
 * PDS account is deliberately left untouched — the service only forgets the
 * group, so the same account can be re-imported later. Requires the owner role.
 *
 * Auth is group-scoped: destroy has no request body, so the target group is
 * named by the `repo` querystring (handle or DID) with `aud` = the service DID
 * (the #27 fix), or, for a legacy caller, taken from the JWT `aud` overload —
 * either way the verifier resolves it onto the credential. The group still
 * exists at call time, so the per-group RBAC check gates on the owner role.
 *
 * Operation ordering is safety-driven. The global-DB deletes (member index,
 * groups row) run in a single transaction so they can't half-apply, and the
 * irreversible per-group file unlink happens only after that transaction
 * commits. A mid-operation crash therefore leaves at worst an orphaned
 * per-group file (harmless, overwritten on re-import) — never a groups row
 * pointing at a deleted file, nor a cleared index beside a surviving row.
 */
export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.destroy', ctx, {
    handler: async ({ auth }) => {
      const { callerDid, groupDid } = auth.credentials
      // The group is named by the `repo` querystring (resolved by the verifier)
      // or the legacy `aud` overload.
      if (!groupDid) {
        throw new XRPCError(400, 'Missing repo', 'InvalidRequest')
      }

      // The group must be registered. Confirm a row exists so a stale/duplicate
      // call returns a clean 404 rather than silently no-op'ing.
      const group = await ctx.globalDb
        .selectFrom('groups')
        .select('did')
        .where('did', '=', groupDid)
        .executeTakeFirst()
      if (!group) {
        throw new XRPCError(404, 'Group not found', 'GroupNotFound')
      }

      const groupDb = ctx.groupDbs.get(groupDid)

      // Owner-only. Denials are audit-logged to the (still-present) group DB.
      // Pass credentials so an API-key caller has its scopes enforced (destroy
      // is not key-accessible, so any key is denied here).
      await assertCanWithAudit(
        ctx,
        groupDb,
        callerDid,
        'group.destroy',
        undefined,
        auth.credentials,
      )

      // The per-group audit log is about to be deleted, so the durable record
      // of the destroy is the service log, not an audit row.
      ctx.logger.info({ groupDid, callerDid }, 'Destroying group')

      // While the group's credentials and award bookkeeping still exist, end
      // every published membership badge award (best-effort, time-bounded), so
      // none keeps claiming a membership the service no longer governs. If the
      // destroy then fails, the teardown is aborted and reopens them.
      const badges = await endMembershipAwardsForDestroy(ctx, groupDid)

      // Remove global-DB state first, then the irreversible per-group file last.
      // The two global deletes run in one transaction so they can't half-apply
      // (e.g. member_index cleared but the groups row left behind, which would
      // leave a registered group with no membership index). Only after the
      // transaction commits do we unlink the per-group file, so an interruption
      // leaves at worst an orphaned file (harmless, overwritten on re-import).
      try {
        await ctx.globalDb.transaction().execute(async (trx) => {
          await trx.deleteFrom('member_index').where('group_did', '=', groupDid).execute()
          await trx.deleteFrom('groups').where('did', '=', groupDid).execute()
        })
      } catch (err) {
        await badges.abort()
        throw err
      }
      badges.commit()
      await ctx.groupDbs.destroyGroup(groupDid)

      return jsonResponse({ groupDid })
    },
  })
}
