import type { Kysely } from 'kysely'
import type { Logger } from 'pino'
import type { IdResolver } from '@atproto/identity'
import type { Config } from './config.js'
import type { GlobalDatabase } from './db/schema.js'
import type { GroupDbPool } from './db/group-db-pool.js'
import type { AuthVerifier } from './auth/verifier.js'
import type { PermissionSetResolver } from './auth/permission-set-resolver.js'
import type { RbacChecker } from './rbac/check.js'
import type { PdsAgentPool } from './pds/agent.js'
import type { AuditLogger } from './audit.js'
import type { MemberIndexWriter } from './db/member-index.js'
import type { PendingTransferStore } from './transfer/pending.js'
import type { OwnershipLock } from './transfer/ownership-lock.js'

export interface AppContext {
  config: Config
  globalDb: Kysely<GlobalDatabase>
  globalDbPath: string
  groupDbs: GroupDbPool
  authVerifier: AuthVerifier
  idResolver: IdResolver
  permissionSets: PermissionSetResolver
  rbac: RbacChecker
  pdsAgents: PdsAgentPool
  audit: AuditLogger
  memberIndex: MemberIndexWriter
  pendingTransfers: PendingTransferStore
  ownershipLock: OwnershipLock
  /** Per-group lock around public-membership changes (src/membership/publish.ts). */
  membershipLock: OwnershipLock
  logger: Logger
}
