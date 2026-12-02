import 'dotenv/config'
import express from 'express'
import { IdResolver, MemoryCache } from '@atproto/identity'
import { createHttpLogger, createLogger } from './logging.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import { createGroupServer } from './server.js'
import { activeEncryptionKey, loadConfig } from './config.js'
import { AuthVerifier } from './auth/verifier.js'
import { PermissionSetResolver } from './auth/permission-set-resolver.js'
import { NonceCache } from './auth/nonce.js'
import { RbacChecker } from './rbac/check.js'
import { registerXrpcMethods } from './api/index.js'
import { createFallbackErrorHandler } from './api/error-handler.js'
import { createHealthHandler } from './health.js'
import { runGlobalMigrations } from './db/migrate.js'
import { cancelMembershipBadgeTimers, retryPendingMembershipAwards } from './badges/membership.js'
import { openSqliteDb } from './db/sqlite.js'
import { GroupDbPool } from './db/group-db-pool.js'
import { MemberIndex, backfillMemberIndex } from './db/member-index.js'
import { PdsAgentPool } from './pds/agent.js'
import { assertSecretsReadable, rekeyGroupSecrets } from './pds/rekey.js'
import { AuditLogger } from './audit.js'
import { PendingTransferStore } from './transfer/pending.js'
import { OwnershipLock } from './transfer/ownership-lock.js'
import { buildDidDocument } from './did-document.js'
import type { AppContext } from './context.js'
import type { GlobalDatabase } from './db/schema.js'

async function main() {
  const config = loadConfig()
  const logger = createLogger(config.logLevel)

  mkdirSync(config.dataDir, { recursive: true })

  // Global SQLite database
  const globalDbPath = join(config.dataDir, 'global.sqlite')
  const { db: globalDb, raw: globalRaw } = openSqliteDb<GlobalDatabase>(globalDbPath)

  await runGlobalMigrations(globalDb)
  logger.info('Global migrations complete')

  // Master-key check before anything reads the stored credentials. A rotation
  // boot (ENCRYPTION_KEY_NEXT set) re-encrypts them to the new key. Any other
  // boot confirms ENCRYPTION_KEY opens at least one stored app password, so a
  // botched cut-over fails here instead of at every group's first PDS login.
  // Either error rejects main(), so startup exits non-zero and the stored
  // credentials are untouched.
  if (config.encryptionKeyNext) {
    const result = rekeyGroupSecrets(globalRaw, {
      oldKey: Buffer.from(config.encryptionKey, 'hex'),
      newKey: Buffer.from(config.encryptionKeyNext, 'hex'),
    })
    logger.warn(
      result,
      'Encryption key rotation complete. Set ENCRYPTION_KEY to the ENCRYPTION_KEY_NEXT value, remove ENCRYPTION_KEY_NEXT, and redeploy.',
    )
  } else {
    assertSecretsReadable(globalRaw, activeEncryptionKey(config))
  }

  // Per-group SQLite databases
  const groupDbs = new GroupDbPool(join(config.dataDir, 'groups'))

  // DID resolution
  const didCache = new MemoryCache(config.didCacheTtlMs, config.didCacheTtlMs * 2)
  const idResolver = new IdResolver({ plcUrl: config.plcUrl, didCache })

  // Load managed group DIDs and run per-group migrations
  const groups = await globalDb.selectFrom('groups').select('did').execute()

  await Promise.all(groups.map((group) => groupDbs.migrateGroup(group.did)))
  logger.info({ groups: groups.length }, 'Per-group databases initialized')

  // Backfill member_index from existing group DBs (idempotent)
  const backfilled = await backfillMemberIndex(globalDb, groupDbs)
  logger.info({ backfilled }, 'Member index backfill complete')

  // Auth & RBAC
  const nonceCache = new NonceCache(globalDb)
  const nonceCleanupInterval = setInterval(
    () => nonceCache.cleanup().catch((err) => logger.error(err)),
    60_000,
  )
  const authVerifier = new AuthVerifier(
    idResolver,
    nonceCache,
    globalDb,
    config.serviceDid,
    groupDbs,
    undefined,
    undefined,
    logger,
    config.adminPassword,
  )
  const rbac = new RbacChecker()
  const permissionSets = new PermissionSetResolver(idResolver, { logger })

  // Express app
  const app = express()
  app.set('trust proxy', 1)
  app.use(createHttpLogger(logger))

  // XRPC routes
  const pdsAgents = new PdsAgentPool(globalDb, activeEncryptionKey(config))
  const audit = new AuditLogger()
  const memberIndex = new MemberIndex(globalDbPath)
  const pendingTransfers = new PendingTransferStore()
  const ownershipLock = new OwnershipLock()
  const ctx: AppContext = {
    config,
    globalDb,
    globalDbPath,
    groupDbs,
    authVerifier,
    idResolver,
    permissionSets,
    rbac,
    pdsAgents,
    audit,
    memberIndex,
    pendingTransfers,
    ownershipLock,
    logger,
  }

  // Health check. Reports liveness, service name and version, gated on a
  // probe of the global DB. `/xrpc/_health` mirrors `/health` — the upstream
  // PDS exposes _health from its own code, but the group service has no such
  // upstream, so we serve it ourselves. It must be registered before the
  // XRPC router so it wins over the catch-all /xrpc/* handler.
  const healthHandler = createHealthHandler(globalDb)
  app.get('/health', healthHandler)
  app.get('/xrpc/_health', healthHandler)

  // did:web document so the service DID resolves (issue #29 / HYPER-484) and the
  // #certified_group_service service entry is published for proxying + scope aud.
  const didDocument = buildDidDocument(config.serviceDid, config.serviceUrl)
  app.get('/.well-known/did.json', (_req, res) => {
    res.json(didDocument)
  })

  // XRPC server — handles all /xrpc/* routes, including group.register and
  // group.import (service-auth methods) and per-group methods
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const xrpcServer = createGroupServer(join(__dirname, '..', 'lexicons'))
  registerXrpcMethods(xrpcServer, ctx)
  app.use(xrpcServer.router)

  // Fallback error handler for any non-XRPC routes (e.g. /health)
  app.use(createFallbackErrorHandler(logger))

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, groups: groups.length }, 'Group Service started')
    // Retry membership badge writes that were still pending when the process
    // last stopped: one group at a time, in the background, errors logged. Not
    // a backfill — it opens no new awards.
    void retryPendingMembershipAwards(
      ctx,
      groups.map((group) => group.did),
    )
  })

  // Track open sockets so we can destroy idle keep-alive connections on shutdown
  const openSockets = new Set<import('node:net').Socket>()
  server.on('connection', (socket) => {
    openSockets.add(socket)
    socket.on('close', () => openSockets.delete(socket))
  })

  // Graceful shutdown
  const shutdown = async () => {
    logger.info('Shutting down...')
    clearInterval(nonceCleanupInterval)
    cancelMembershipBadgeTimers()
    // Stop accepting new connections and destroy lingering keep-alive sockets concurrently
    const closeServer = new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    )
    logger.info(`Destroying ${openSockets.size} open socket(s) to unblock server close`)
    openSockets.forEach((s) => s.destroy())
    await closeServer
    await groupDbs.destroyAll()
    await globalDb.destroy()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((err) => {
  console.error('Failed to start:', err)
  process.exit(1)
})
