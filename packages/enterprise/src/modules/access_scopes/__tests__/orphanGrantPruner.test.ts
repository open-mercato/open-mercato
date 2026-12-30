/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { AccessScopeGrant } from '../data/entities'
import { handleSubjectDeleted, pruneOrphanGrants } from '../services/orphanGrantPruner'
import userDeletedHandler, { metadata as userDeletedMetadata } from '../subscribers/prune-grants-user-deleted'
import { metadata as roleDeletedMetadata } from '../subscribers/prune-grants-role-deleted'

type GrantRow = {
  id: string
  tenantId: string
  subjectKind: 'role_assignment' | 'role' | 'user'
  subjectId: string
  roleId: string | null
  deletedAt: Date | null
  updatedAt: Date
}

type LinkRow = { id: string; user: string; role: string }

type GrantFilter = {
  id?: { $in: string[] }
  tenantId?: string
  subjectKind?: GrantRow['subjectKind']
  subjectId?: string
  roleId?: string
  deletedAt?: null
}

function matches(row: GrantRow, filter: GrantFilter): boolean {
  if (filter.tenantId && row.tenantId !== filter.tenantId) return false
  if (filter.subjectKind && row.subjectKind !== filter.subjectKind) return false
  if (filter.subjectId && row.subjectId !== filter.subjectId) return false
  if (filter.roleId && row.roleId !== filter.roleId) return false
  if (filter.id && !filter.id.$in.includes(row.id)) return false
  return row.deletedAt === null
}

function createEm(rows: GrantRow[], links: LinkRow[]) {
  const em = {
    nativeUpdate: jest.fn(async (_entity: unknown, filter: GrantFilter, patch: Partial<GrantRow>) => {
      let count = 0
      for (const row of rows) {
        if (!matches(row, filter)) continue
        Object.assign(row, patch)
        count += 1
      }
      return count
    }),
    find: jest.fn(async (entity: unknown, filter: GrantFilter & { user?: { $in: string[] } }) => {
      if (entity === AccessScopeGrant) return rows.filter((row) => matches(row, filter))
      if (entity === UserRole) return links.filter((link) => filter.user?.$in.includes(link.user)).map((link) => ({ ...link }))
      return []
    }),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => []),
    fork: () => em,
  }
  return em
}

function row(id: string, subjectKind: GrantRow['subjectKind'], subjectId: string, tenantId = 'tenant-1', roleId: string | null = null): GrantRow {
  return { id, tenantId, subjectKind, subjectId, roleId, deletedAt: null, updatedAt: new Date('2026-12-01T00:00:00.000Z') }
}

function assignmentRow(id: string, userId: string, roleId: string, tenantId = 'tenant-1'): GrantRow {
  return row(id, 'role_assignment', userId, tenantId, roleId)
}

describe('pruneOrphanGrants', () => {
  it('soft-deletes the deleted user grants and role assignment grants whose user no longer holds the role', async () => {
    const rows = [
      row('g1', 'user', 'user-1'),
      assignmentRow('g2', 'user-3', 'role-gone'),
      assignmentRow('g3', 'user-3', 'role-live'),
      row('g4', 'user', 'user-2'),
      assignmentRow('g5', 'user-3', 'role-gone', 'tenant-2'),
      assignmentRow('g6', 'user-1', 'role-live'),
    ]
    const em = createEm(rows, [{ id: 'link-1', user: 'user-3', role: 'role-live' }, { id: 'link-2', user: 'user-1', role: 'role-live' }])
    const pruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', userId: 'user-1' })
    expect(pruned).toBe(3)
    expect(rows.filter((entry) => entry.deletedAt !== null).map((entry) => entry.id)).toEqual(['g1', 'g2', 'g6'])
  })

  it('keeps a role assignment grant when the user role link is deleted and recreated with a new id (undo of a user update)', async () => {
    const rows = [assignmentRow('g1', 'user-1', 'role-1')]
    const links: LinkRow[] = [{ id: 'link-original', user: 'user-1', role: 'role-1' }]
    links.splice(0, 1, { id: 'link-recreated', user: 'user-1', role: 'role-1' })
    const em = createEm(rows, links)
    const pruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', roleId: 'role-other' })
    expect(pruned).toBe(0)
    expect(rows[0].deletedAt).toBeNull()
  })

  it('soft-deletes role grants and role assignment grants of the deleted role', async () => {
    const rows = [row('g1', 'role', 'role-1'), row('g2', 'role', 'role-2'), assignmentRow('g3', 'user-1', 'role-1')]
    const em = createEm(rows, [{ id: 'link-1', user: 'user-1', role: 'role-1' }])
    await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', roleId: 'role-1' })
    expect(rows.map((entry) => entry.deletedAt !== null)).toEqual([true, false, true])
  })
})

describe('orphan grant subscribers', () => {
  it('listen to the auth user and role deletion events', () => {
    expect(userDeletedMetadata.event).toBe('auth.user.deleted')
    expect(roleDeletedMetadata.event).toBe('auth.role.deleted')
  })

  it('prunes grants and invalidates the tenant access scope cache', async () => {
    const rows = [row('g1', 'user', 'user-1')]
    const em = createEm(rows, [])
    const rbacService = {
      invalidateAccessScopeCache: jest.fn(async () => undefined),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const resolve = ((name: string) => (name === 'em' ? em : rbacService)) as <T = unknown>(name: string) => T
    await userDeletedHandler({ id: 'user-1', tenantId: 'tenant-1' }, { resolve })
    expect(rows[0].deletedAt).not.toBeNull()
    expect(rbacService.invalidateAccessScopeCache).toHaveBeenCalledWith({ tenantId: 'tenant-1' })
    expect(rbacService.invalidateTenantCache).toHaveBeenCalledWith('tenant-1')
  })

  it('does nothing without a subject id', async () => {
    const em = createEm([], [])
    const resolve = ((name: string) => (name === 'em' ? em : undefined)) as <T = unknown>(name: string) => T
    expect(await handleSubjectDeleted('role', { tenantId: 'tenant-1' }, { resolve })).toBe(0)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })
})
