import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, existsSync, rmSync, promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { sql, Migrator, FileMigrationProvider } from 'kysely'
import { openSqliteDb } from '../src/db/sqlite.js'
import { GroupDbPool } from '../src/db/group-db-pool.js'
import { runGlobalMigrations, runGroupMigrations } from '../src/db/migrate.js'
import { createTestGlobalDb, createTestGroupDb } from './helpers/test-db.js'

describe('openSqliteDb', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'db-test-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('returns usable Kysely instance', async () => {
    const { db } = openSqliteDb(join(tmpDir, 'test.sqlite'))
    const result = await sql<{ val: number }>`SELECT 1 as val`.execute(db)
    expect(result.rows).toHaveLength(1)
    await db.destroy()
  })

  it('sets WAL journal mode', async () => {
    const { db } = openSqliteDb(join(tmpDir, 'test.sqlite'))
    const result = await sql<{
      journal_mode: string
    }>`PRAGMA journal_mode`.execute(db)
    expect(result.rows[0].journal_mode).toBe('wal')
    await db.destroy()
  })

  it('sets busy_timeout to 5000', async () => {
    const { db } = openSqliteDb(join(tmpDir, 'test.sqlite'))
    const result = await sql<{ timeout: number }>`PRAGMA busy_timeout`.execute(db)
    expect(result.rows[0].timeout).toBe(5000)
    await db.destroy()
  })
})

describe('GroupDbPool', () => {
  let tmpDir: string
  let pool: GroupDbPool

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'pool-test-'))
    pool = new GroupDbPool(tmpDir)
  })

  afterEach(async () => {
    await pool.destroyAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('get() returns same instance for same groupDid', () => {
    const a = pool.get('did:plc:a')
    const b = pool.get('did:plc:a')
    expect(a).toBe(b)
  })

  it('get() returns different instances for different groupDids', () => {
    const a = pool.get('did:plc:a')
    const b = pool.get('did:plc:b')
    expect(a).not.toBe(b)
  })

  it('creates dataDir on construction', () => {
    const newDir = join(tmpDir, 'nested', 'dir')
    const _pool = new GroupDbPool(newDir)
    expect(existsSync(newDir)).toBe(true)
  })

  it('uses SHA256 hash for database filenames', () => {
    pool.get('did:plc:test')
    const hash = createHash('sha256').update('did:plc:test').digest('hex')
    expect(existsSync(join(tmpDir, `${hash}.sqlite`))).toBe(true)
  })

  it('migrateGroup() creates tables', async () => {
    await pool.migrateGroup('did:plc:x')
    const db = pool.get('did:plc:x')
    // Should be able to query group_members without error
    const result = await db.selectFrom('group_members').selectAll().execute()
    expect(result).toEqual([])
  })

  it('destroyAll() clears pool so get() creates new instance', async () => {
    const before = pool.get('did:plc:a')
    await pool.destroyAll()
    // After destroyAll, a new pool on the same dir should give a fresh instance
    pool = new GroupDbPool(tmpDir)
    const after = pool.get('did:plc:a')
    expect(after).not.toBe(before)
  })

  it('destroyGroup() deletes the per-group file and clears its cached instance', async () => {
    await pool.migrateGroup('did:plc:doomed')
    const hash = createHash('sha256').update('did:plc:doomed').digest('hex')
    const file = join(tmpDir, `${hash}.sqlite`)
    expect(existsSync(file)).toBe(true)

    const before = pool.get('did:plc:doomed')
    await pool.destroyGroup('did:plc:doomed')

    // File removed; a fresh get() reopens (different instance, recreates file)
    expect(existsSync(file)).toBe(false)
    const after = pool.get('did:plc:doomed')
    expect(after).not.toBe(before)
  })

  it('destroyGroup() removes only the targeted group, leaving others', async () => {
    await pool.migrateGroup('did:plc:keep')
    await pool.migrateGroup('did:plc:drop')
    const keepHash = createHash('sha256').update('did:plc:keep').digest('hex')
    const dropHash = createHash('sha256').update('did:plc:drop').digest('hex')

    await pool.destroyGroup('did:plc:drop')

    expect(existsSync(join(tmpDir, `${dropHash}.sqlite`))).toBe(false)
    expect(existsSync(join(tmpDir, `${keepHash}.sqlite`))).toBe(true)
  })

  it('destroyGroup() is idempotent when no handle is open and the file is absent', async () => {
    // Never opened, never migrated — nothing on disk. Must not throw.
    await expect(pool.destroyGroup('did:plc:never')).resolves.toBeUndefined()
    const hash = createHash('sha256').update('did:plc:never').digest('hex')
    expect(existsSync(join(tmpDir, `${hash}.sqlite`))).toBe(false)
  })
})

describe('migrations', () => {
  it('global migrations create groups and nonce_cache tables', async () => {
    const { db } = await createTestGlobalDb()
    await db.selectFrom('groups').selectAll().execute()
    await db.selectFrom('nonce_cache').selectAll().execute()
    await db.destroy()
  })

  it('group migrations create group_members, group_record_authors, group_audit_log', async () => {
    const { db } = await createTestGroupDb()
    await db.selectFrom('group_members').selectAll().execute()
    await db.selectFrom('group_record_authors').selectAll().execute()
    await db.selectFrom('group_audit_log').selectAll().execute()
    await db.destroy()
  })

  it('group migrations create group_api_keys with defaults and nullable soft-delete', async () => {
    const { db } = await createTestGroupDb()

    await db
      .insertInto('group_api_keys')
      .values({
        key_ref: 'ref1',
        key_hash: 'deadbeef',
        name: 'platform backend',
        scopes: JSON.stringify(['rpc:app.certified.group.member.list']),
        created_by: 'did:plc:owner',
      })
      .execute()

    const [row] = await db.selectFrom('group_api_keys').selectAll().execute()
    expect(row.key_ref).toBe('ref1')
    expect(row.key_hash).toBe('deadbeef')
    expect(JSON.parse(row.scopes)).toEqual(['rpc:app.certified.group.member.list'])
    expect(row.created_at).toBeTruthy() // datetime('now') default applied
    expect(row.last_used_at).toBeNull()
    expect(row.revoked_at).toBeNull()

    await db.destroy()
  })

  it('migration 006 allows one open membership award per member, any number of ended ones', async () => {
    const { db } = await createTestGroupDb()
    const award = (rkey: string, validUntil: string | null) =>
      db
        .insertInto('membership_awards')
        .values({
          rkey,
          member_did: 'did:plc:alice',
          role: 'member',
          valid_from: '2026-01-01T00:00:00.000Z',
          valid_until: validUntil,
          created_at: '2026-01-01T00:00:00.000Z',
        })
        .execute()

    await award('3aaaaaaaaaaa2', '2026-02-01T00:00:00.000Z')
    await award('3aaaaaaaaaaa3', '2026-03-01T00:00:00.000Z')
    await award('3aaaaaaaaaaa4', null)
    await expect(award('3aaaaaaaaaaa5', null)).rejects.toThrow(/UNIQUE constraint failed/)

    const [row] = await db
      .selectFrom('membership_awards')
      .selectAll()
      .where('rkey', '=', '3aaaaaaaaaaa4')
      .execute()
    expect(row).toMatchObject({ revision: 1, synced_revision: null, erased: 0, cid: null })

    // group_settings is pinned to a single row with defaults.
    await db.insertInto('group_settings').values({ id: 1 }).execute()
    const settings = await db.selectFrom('group_settings').selectAll().executeTakeFirstOrThrow()
    expect(settings.membership_visibility).toBe('public')
    expect(settings.membership_badge_definition_cid).toBeNull()
    await expect(db.insertInto('group_settings').values({ id: 2 }).execute()).rejects.toThrow(
      /CHECK constraint failed/,
    )

    await db.destroy()
  })

  it('migration 006 down() drops its tables', async () => {
    const { db } = await createTestGroupDb()
    // Through the same file provider runGroupMigrations uses, so the migration
    // module is loaded (and covered) once, not twice under different loaders.
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({
        fs,
        path: { join },
        migrationFolder: join(
          dirname(fileURLToPath(import.meta.url)),
          '../src/db/migrations/group',
        ),
      }),
    })
    const { error, results } = await migrator.migrateTo('005_pending_ownership_transfer')
    expect(error).toBeUndefined()
    expect(results).toContainEqual({
      migrationName: '006_membership_badges',
      direction: 'Down',
      status: 'Success',
    })
    await expect(db.selectFrom('membership_awards').selectAll().execute()).rejects.toThrow(
      /no such table/,
    )
    await expect(db.selectFrom('group_settings').selectAll().execute()).rejects.toThrow(
      /no such table/,
    )
    await db.destroy()
  })

  it('migration 006 marks a group that already has members as needing no takeover', async () => {
    const { db } = await createTestGroupDb()
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({
        fs,
        path: { join },
        migrationFolder: join(
          dirname(fileURLToPath(import.meta.url)),
          '../src/db/migrations/group',
        ),
      }),
    })
    // An empty group (one being registered or imported) gets no row...
    expect(await db.selectFrom('group_settings').selectAll().execute()).toEqual([])
    // ...one that existed before membership badges does.
    expect((await migrator.migrateTo('005_pending_ownership_transfer')).error).toBeUndefined()
    await db
      .insertInto('group_members')
      .values({ member_did: 'did:plc:owner', role: 'owner', added_by: 'did:plc:owner' })
      .execute()
    // A record a member wrote in another collection changes nothing.
    await db
      .insertInto('group_record_authors')
      .values({
        record_uri: 'at://did:plc:group/app.certified.badge.definition/3kaaaaaaaaaaa',
        author_did: 'did:plc:owner',
        collection: 'app.certified.badge.definition',
      })
      .execute()
    expect((await migrator.migrateToLatest()).error).toBeUndefined()
    expect(
      await db.selectFrom('group_settings').select('membership_awards_adopted').execute(),
    ).toEqual([{ membership_awards_adopted: 1 }])
    await db.destroy()
  })

  it('migration 006 leaves the takeover to run where a member wrote an award record', async () => {
    const { db } = await createTestGroupDb()
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({
        fs,
        path: { join },
        migrationFolder: join(
          dirname(fileURLToPath(import.meta.url)),
          '../src/db/migrations/group',
        ),
      }),
    })
    expect((await migrator.migrateTo('005_pending_ownership_transfer')).error).toBeUndefined()
    await db
      .insertInto('group_members')
      .values({ member_did: 'did:plc:alice', role: 'member', added_by: 'did:plc:owner' })
      .execute()
    // Planted through the repo endpoints before they refused membership awards.
    await db
      .insertInto('group_record_authors')
      .values({
        record_uri: 'at://did:plc:group/app.certified.badge.award/3kaaaaaaaaaaa',
        author_did: 'did:plc:alice',
        collection: 'app.certified.badge.award',
      })
      .execute()
    expect((await migrator.migrateToLatest()).error).toBeUndefined()
    // No row: not adopted, so the takeover runs and deletes the forgery.
    expect(await db.selectFrom('group_settings').selectAll().execute()).toEqual([])
    await db.destroy()
  })

  it('migrations are idempotent', async () => {
    const { db } = await createTestGlobalDb()
    await runGlobalMigrations(db)
    await db.selectFrom('groups').selectAll().execute()
    await db.destroy()

    const { db: db2 } = await createTestGroupDb()
    await runGroupMigrations(db2)
    await db2.selectFrom('group_members').selectAll().execute()
    await db2.destroy()
  })
})
