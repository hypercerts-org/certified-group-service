import type { Server } from '@atproto/xrpc-server'
import { XRPCError, AuthRequiredError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import { registerAdminMethod, jsonResponse } from '../util.js'
import { applyMembershipChange } from '../../membership/publish.js'

const DEFAULT_LIMIT = 25

/**
 * app.certified.group.admin.syncMemberships — operator-only. Brings groups'
 * published membership awards in line with their settings and rosters: the
 * backfill for groups that existed before public membership, and a repair tool
 * after a failed publish. Syncs the group named by `repo`, or pages through
 * every group by DID. A group that fails is reported, not fatal; repeating the
 * call is safe.
 */
export default function (server: Server, ctx: AppContext) {
  registerAdminMethod(server, 'app.certified.group.admin.syncMemberships', ctx, {
    handler: async ({ input }) => {
      const { repo, limit, cursor } = (input?.body ?? {}) as {
        repo?: string
        limit?: number
        cursor?: string
      }

      let groupDids: string[]
      let nextCursor: string | undefined
      if (repo) {
        groupDids = [await resolveGroup(ctx, repo)]
      } else {
        const pageSize = limit ?? DEFAULT_LIMIT
        let query = ctx.globalDb
          .selectFrom('groups')
          .select('did')
          .orderBy('did', 'asc')
          .limit(pageSize + 1)
        if (cursor) query = query.where('did', '>', cursor)
        const rows = await query.execute()
        groupDids = rows.slice(0, pageSize).map((r) => r.did)
        if (rows.length > pageSize) nextCursor = groupDids[groupDids.length - 1]
      }

      const groups: Array<{ did: string; ok: boolean; error?: string }> = []
      for (const did of groupDids) {
        try {
          await applyMembershipChange(ctx, did, {})
          groups.push({ did, ok: true })
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          ctx.logger.warn({ err, groupDid: did }, 'membership sync failed')
          groups.push({ did, ok: false, error })
        }
      }

      return jsonResponse({ groups, ...(nextCursor ? { cursor: nextCursor } : {}) })
    },
  })
}

async function resolveGroup(ctx: AppContext, repo: string): Promise<string> {
  try {
    return await ctx.authVerifier.resolveRepoToGroup(repo)
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      throw new XRPCError(404, `Unknown group: ${repo}`, 'UnknownGroup')
    }
    throw err
  }
}
