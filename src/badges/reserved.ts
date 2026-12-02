/** Reserved records: refusing repo writes that would forge or touch membership badges. See membership.ts. */
import { AtUri, isValidAtUri } from '@atproto/syntax'
import { XRPCError } from '@atproto/xrpc-server'
import type { Kysely } from 'kysely'
import type { AppContext } from '../context.js'
import type { GroupDatabase } from '../db/schema.js'
import type { Operation } from '../rbac/permissions.js'
import {
  BADGE_DEFINITION_COLLECTION,
  BADGE_AWARD_COLLECTION,
  MEMBERSHIP_BADGE_TYPE,
  MEMBERSHIP_BADGE_DEFINITION_RKEY,
} from './records.js'

/** What a generic repo write targets, as far as the reserved-record check needs. */
export interface RepoWriteTarget {
  collection: string
  rkey?: string
  /** The record being written; absent for a delete. */
  record?: Record<string, unknown>
}

/**
 * How an award's `badge.uri` relates to the group's membership definition.
 * Parsed with AtUri — never pattern-matched — so no spelling that a consumer's
 * parser would resolve to the definition slips through: a URI that is not a
 * valid at-uri is `invalid` (refused outright); a valid one `cites` the
 * definition when its collection and rkey are the definition's and its
 * authority is the group's DID or any handle. Handles are not resolved: one
 * naming another group's definition is refused too, which costs nothing.
 */
export function membershipDefinitionCitation(
  badge: unknown,
  groupDid: string,
): 'cites' | 'invalid' | 'other' {
  const uri = (badge as { uri?: unknown } | null | undefined)?.uri
  if (typeof uri !== 'string') return 'other'
  if (!isValidAtUri(uri)) return 'invalid'
  const at = new AtUri(uri)
  if (
    at.collection !== BADGE_DEFINITION_COLLECTION ||
    at.rkey !== MEMBERSHIP_BADGE_DEFINITION_RKEY
  ) {
    return 'other'
  }
  return at.host === groupDid || !at.host.startsWith('did:') ? 'cites' : 'other'
}

interface Refusal {
  status: 400 | 403
  error: 'InvalidRequest' | 'ReservedRecord'
  reason: string
}

async function reservedRecordRefusal(
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  target: RepoWriteTarget,
): Promise<Refusal | null> {
  const reserved = (reason: string): Refusal => ({ status: 403, error: 'ReservedRecord', reason })
  const recordType = target.record?.$type
  const isDefinition =
    target.collection === BADGE_DEFINITION_COLLECTION || recordType === BADGE_DEFINITION_COLLECTION
  const isAward =
    target.collection === BADGE_AWARD_COLLECTION || recordType === BADGE_AWARD_COLLECTION

  if (isDefinition) {
    if (target.rkey === MEMBERSHIP_BADGE_DEFINITION_RKEY) {
      return reserved(
        "This key holds the group's membership badge definition, which only the group service writes",
      )
    }
    if (target.record?.badgeType === MEMBERSHIP_BADGE_TYPE) {
      return reserved('Membership badge definitions are written only by the group service')
    }
  }
  if (isAward) {
    const citation = target.record
      ? membershipDefinitionCitation(target.record.badge, groupDid)
      : 'other'
    if (citation === 'invalid') {
      return { status: 400, error: 'InvalidRequest', reason: 'badge.uri is not a valid at-uri' }
    }
    if (citation === 'cites') {
      return reserved('Membership badge awards are issued only by the group service')
    }
    if (target.rkey) {
      const tracked = await groupDb
        .selectFrom('membership_awards')
        .select('rkey')
        .where('rkey', '=', target.rkey)
        .executeTakeFirst()
      if (tracked) {
        return reserved(
          'This record is a membership badge award, which only the group service writes',
        )
      }
    }
  }
  return null
}

/**
 * Refuse a write through the generic repo endpoints (create/put/delete) that
 * would forge, overwrite or delete a membership badge record: anything at the
 * definition's fixed key, any definition with badgeType `membership`, any award
 * citing the group's membership definition, or any award key the service
 * tracks — `403 ReservedRecord`. An award whose `badge.uri` is not a valid
 * at-uri is refused as `400 InvalidRequest`. Other badge records (endorsement
 * awards and the like) pass. Applies to every caller, admins and API keys
 * included; every refusal is audited.
 */
export async function assertNotReservedBadgeRecord(
  ctx: AppContext,
  groupDb: Kysely<GroupDatabase>,
  groupDid: string,
  callerDid: string,
  operation: Operation,
  target: RepoWriteTarget,
  principal: { authKind: 'jwt' | 'apiKey'; apiKeyRef?: string },
): Promise<void> {
  const refusal = await reservedRecordRefusal(groupDb, groupDid, target)
  if (!refusal) return
  await ctx.audit.log(groupDb, callerDid, operation, 'denied', {
    collection: target.collection,
    ...(target.rkey ? { rkey: target.rkey } : {}),
    ...(principal.authKind === 'apiKey' ? { apiKeyRef: principal.apiKeyRef } : {}),
    reason: refusal.reason,
  })
  throw new XRPCError(refusal.status, refusal.reason, refusal.error)
}
