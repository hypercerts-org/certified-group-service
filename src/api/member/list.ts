import type { Server } from '@atproto/xrpc-server'
import { XRPCError } from '@atproto/xrpc-server'
import type { AppContext } from '../../context.js'
import {
  registerAuthedMethod,
  jsonResponse,
  assertCanWithAudit,
  encodeCursor,
  decodeCursor,
  sqliteToIso,
} from '../util.js'
import { openAwardRefs } from '../../badges/membership.js'

export default function (server: Server, ctx: AppContext) {
  registerAuthedMethod(server, 'app.certified.group.member.list', ctx, {
    handler: async ({ auth, params }) => {
      const { callerDid, groupDid, authKind, scopes, apiKeyRef } = auth.credentials
      if (!groupDid) {
        throw new XRPCError(400, 'Missing repo', 'InvalidRequest')
      }
      const groupDb = ctx.groupDbs.get(groupDid)

      // RBAC: any member can list members. For an API key, the scope check
      // (rpc:app.certified.group.member.list) is also enforced here.
      await assertCanWithAudit(ctx, groupDb, callerDid, 'member.list', undefined, {
        authKind,
        scopes,
        apiKeyRef,
      })

      const limit = (params.limit as number) ?? 50
      const cursor = params.cursor as string | undefined

      let query = groupDb
        .selectFrom('group_members')
        .select(['member_did', 'role', 'added_by', 'added_at'])
        .orderBy('added_at', 'asc')
        .orderBy('member_did', 'asc')
        .limit(limit + 1)

      // Cursor: decode base64 → "added_at::member_did"
      if (cursor) {
        const [cursorTs, cursorDid] = decodeCursor(cursor).split('::')
        if (!cursorTs || !cursorDid) throw new XRPCError(400, 'Invalid cursor', 'InvalidCursor')
        query = query.where((eb) =>
          eb.or([
            eb('added_at', '>', cursorTs),
            eb.and([eb('added_at', '=', cursorTs), eb('member_did', '>', cursorDid)]),
          ]),
        )
      }

      const rows = await query.execute()
      const hasMore = rows.length > limit
      const members = rows.slice(0, limit)

      let nextCursor: string | undefined
      if (hasMore) {
        const last = members[members.length - 1]
        nextCursor = encodeCursor(`${last.added_at}::${last.member_did}`)
      }

      // The published membership badge award of each listed member, if any, so
      // a client can reference it (e.g. a member accepting it with a
      // badge.response) without listing the group's repo.
      const awards = await openAwardRefs(
        groupDb,
        groupDid,
        members.map((m) => m.member_did),
      )

      return jsonResponse({
        cursor: nextCursor,
        members: members.map((m) => {
          const award = awards.get(m.member_did)
          return {
            did: m.member_did,
            role: m.role,
            addedBy: m.added_by,
            addedAt: sqliteToIso(m.added_at),
            ...(award ? { membershipAward: award } : {}),
          }
        }),
      })
    },
  })
}
