import { describe, it, expect, beforeEach } from 'vitest'
import {
  canPerform,
  ASSIGNABLE_ROLES,
  ROLE_HIERARCHY,
  type Operation,
} from '../src/rbac/permissions.js'
import { RbacChecker } from '../src/rbac/check.js'
import { createTestGroupDb } from './helpers/test-db.js'
import { seedMember, seedAuthorship } from './helpers/mock-server.js'
import type { Kysely } from 'kysely'
import type { GroupDatabase } from '../src/db/schema.js'

describe('canPerform', () => {
  const memberOps: Operation[] = [
    'createRecord',
    'uploadBlob',
    'deleteOwnRecord',
    'putOwnRecord',
    'member.list',
    'keys.create',
    'keys.list',
    'keys.delete',
  ]
  const adminOps: Operation[] = [
    'putAnyRecord',
    'deleteAnyRecord',
    'createRecord:profile',
    'putRecord:profile',
    'deleteRecord:profile',
    'member.add',
    'member.remove',
    'audit.query',
  ]
  const ownerOps: Operation[] = ['role.set', 'group.destroy']

  it('member can perform member-level ops', () => {
    for (const op of memberOps) expect(canPerform('member', op)).toBe(true)
  })

  it('member cannot perform admin/owner ops', () => {
    for (const op of [...adminOps, ...ownerOps]) expect(canPerform('member', op)).toBe(false)
  })

  it('admin can perform member + admin ops', () => {
    for (const op of [...memberOps, ...adminOps]) expect(canPerform('admin', op)).toBe(true)
  })

  it('admin cannot perform owner ops', () => {
    for (const op of ownerOps) expect(canPerform('admin', op)).toBe(false)
  })

  it('owner can perform all ops', () => {
    for (const op of [...memberOps, ...adminOps, ...ownerOps])
      expect(canPerform('owner', op)).toBe(true)
  })
})

describe('RbacChecker', () => {
  let groupDb: Kysely<GroupDatabase>
  let rbac: RbacChecker

  beforeEach(async () => {
    const testGroup = await createTestGroupDb()
    groupDb = testGroup.db
    rbac = new RbacChecker()
    await seedMember(groupDb, 'did:plc:member1', 'member')
  })

  it('assertCan returns role on success', async () => {
    const role = await rbac.assertCan(groupDb, 'did:plc:member1', 'createRecord')
    expect(role).toBe('member')
  })

  it('assertCan throws ForbiddenError for non-member', async () => {
    await expect(rbac.assertCan(groupDb, 'did:plc:nobody', 'createRecord')).rejects.toThrow(
      'Not a member',
    )
  })

  it('assertCan throws ForbiddenError for insufficient role', async () => {
    await expect(rbac.assertCan(groupDb, 'did:plc:member1', 'member.add')).rejects.toThrow(
      /cannot perform/,
    )
  })

  it('isAuthor returns true for matching author', async () => {
    await seedAuthorship(
      groupDb,
      'at://did:plc:g/app.bsky.feed.post/1',
      'did:plc:member1',
      'app.bsky.feed.post',
    )
    expect(
      await rbac.isAuthor(groupDb, 'at://did:plc:g/app.bsky.feed.post/1', 'did:plc:member1'),
    ).toBe(true)
  })

  it('isAuthor returns false for non-author', async () => {
    await seedAuthorship(
      groupDb,
      'at://did:plc:g/app.bsky.feed.post/1',
      'did:plc:other',
      'app.bsky.feed.post',
    )
    expect(
      await rbac.isAuthor(groupDb, 'at://did:plc:g/app.bsky.feed.post/1', 'did:plc:member1'),
    ).toBe(false)
  })

  it('assertCan throws Error for invalid role in database', async () => {
    await groupDb
      .insertInto('group_members')
      .values({
        member_did: 'did:plc:badrole',
        role: 'superadmin' as any,
        added_by: 'did:plc:owner',
      })
      .execute()
    await expect(rbac.assertCan(groupDb, 'did:plc:badrole', 'createRecord')).rejects.toThrow(
      'Invalid role in database: superadmin',
    )
  })
})

describe('RBAC constants', () => {
  it('ASSIGNABLE_ROLES does not include owner', () => {
    expect(ASSIGNABLE_ROLES).toEqual(['member', 'admin'])
  })

  it('ROLE_HIERARCHY values are ordered', () => {
    expect(ROLE_HIERARCHY.member).toBeLessThan(ROLE_HIERARCHY.admin)
    expect(ROLE_HIERARCHY.admin).toBeLessThan(ROLE_HIERARCHY.owner)
  })

  it('canPerform covers all operations', () => {
    const allOps: Operation[] = [
      'createRecord',
      'uploadBlob',
      'deleteOwnRecord',
      'putOwnRecord',
      'member.list',
      'keys.create',
      'keys.list',
      'keys.delete',
      'putAnyRecord',
      'deleteAnyRecord',
      'createRecord:profile',
      'putRecord:profile',
      'deleteRecord:profile',
      'member.add',
      'member.remove',
      'audit.query',
      'role.set',
      'group.destroy',
    ]
    // member: 8 ops
    const memberOps = allOps.filter((op) => canPerform('member', op))
    expect(memberOps).toHaveLength(8)
    // admin: 16 ops
    const adminOps = allOps.filter((op) => canPerform('admin', op))
    expect(adminOps).toHaveLength(16)
    // owner: all 18
    const ownerOps = allOps.filter((op) => canPerform('owner', op))
    expect(ownerOps).toHaveLength(18)
  })
})
