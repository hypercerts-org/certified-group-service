/**
 * Operator commands in docs/deployment.md, run as written: the only change is
 * running from the repo instead of the image's /app.
 */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GroupDbPool } from '../src/db/group-db-pool.js'
import { readSettings } from '../src/badges/settings.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** The first bash block of a docs/deployment.md section, verbatim. */
function documentedCommand(section: string): string {
  const doc = readFileSync(join(root, 'docs/deployment.md'), 'utf8')
  const start = doc.indexOf(`\n## ${section}\n`)
  expect(start).toBeGreaterThan(-1)
  const block = /```bash\n([\s\S]*?)```/.exec(doc.slice(start))
  expect(block).not.toBeNull()
  return block![1]
}

function runDocumented(command: string, dataDir: string, did?: string): string {
  expect(command.startsWith('cd /app && ')).toBe(true)
  let script = command.slice('cd /app && '.length)
  if (did) script = script.replace(/did:plc:example\s*$/, did)
  return execFileSync('bash', ['-c', script], {
    cwd: root,
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

describe('docs/deployment.md', () => {
  it("marking a group's takeover done sets the flag in that group's own database", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cgs-docs-'))
    try {
      // Laid out as src/index.ts lays it out: GroupDbPool(join(DATA_DIR, 'groups')).
      const pool = new GroupDbPool(join(dataDir, 'groups'))
      await pool.migrateGroup('did:plc:example')
      expect((await readSettings(pool.get('did:plc:example')))?.membership_awards_adopted).toBe(
        undefined,
      )
      await pool.destroyAll()

      const out = runDocumented(documentedCommand('Membership badge takeover'), dataDir)
      expect(out.trim()).toBe('did:plc:example { membership_awards_adopted: 1 }')

      const after = new GroupDbPool(join(dataDir, 'groups'))
      expect((await readSettings(after.get('did:plc:example')))?.membership_awards_adopted).toBe(1)
      await after.destroyAll()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('lists the award records members or apps wrote through the repo endpoints', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cgs-docs-'))
    try {
      const pool = new GroupDbPool(join(dataDir, 'groups'))
      await pool.migrateGroup('did:plc:example')
      const at = (collection: string, rkey: string) => `at://did:plc:example/${collection}/${rkey}`
      await pool
        .get('did:plc:example')
        .insertInto('group_record_authors')
        .values([
          {
            record_uri: at('app.certified.badge.award', '3kplanted0001'),
            author_did: 'did:plc:mallory',
            collection: 'app.certified.badge.award',
            created_at: '2025-01-01 00:00:00',
          },
          {
            record_uri: at('app.certified.badge.definition', '3kdefinition1'),
            author_did: 'did:plc:app',
            collection: 'app.certified.badge.definition',
            created_at: '2025-01-15 00:00:00',
          },
          {
            record_uri: at('app.certified.badge.award', '3kendorse0001'),
            author_did: 'did:plc:app',
            collection: 'app.certified.badge.award',
            created_at: '2025-02-01 00:00:00',
          },
        ])
        .execute()
      await pool.destroyAll()

      const out = runDocumented(
        documentedCommand('Membership awards planted in older groups'),
        dataDir,
      )
      expect(out.trim().split('\n')).toEqual([
        `${at('app.certified.badge.award', '3kplanted0001')} did:plc:mallory`,
        `${at('app.certified.badge.award', '3kendorse0001')} did:plc:app`,
      ])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('the same command fails, creating nothing, for a DID with no stored group', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cgs-docs-'))
    try {
      const pool = new GroupDbPool(join(dataDir, 'groups'))
      await pool.migrateGroup('did:plc:example')
      await pool.destroyAll()
      expect(() =>
        runDocumented(documentedCommand('Membership badge takeover'), dataDir, 'did:plc:nobody'),
      ).toThrow(/unable to open database file/)
      expect(
        readdirSync(join(dataDir, 'groups')).filter((f) => f.endsWith('.sqlite')),
      ).toHaveLength(1)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
