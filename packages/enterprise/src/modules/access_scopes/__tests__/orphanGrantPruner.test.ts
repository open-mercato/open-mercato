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
  deletedAt: Date | null
  updatedAt: Date
}

type Filter = {
  tenantId?: string
  subjectKind: GrantRow['subjectKind']
  subjectId: string | { $in: string[] }
  deletedAt: null
}

function matches(row: GrantRow, filter: Filter): boolean {
  if (filter.tenantId && row.tenantId !== filter.tenantId) return false
  if (row.subjectKind !== filter.subjectKind || row.deletedAt !== null) return false
  return typeof filter.subjectId === 'string' ? row.subjectId === filter.subjectId : filter.subjectId.$in.includes(row.subjectId)
}

function createEm(rows: GrantRow[], liveAssignmentIds: string[]) {
  const em = {
    nativeUpdate: jest.fn(async (_entity: unknown, filter: Filter, patch: Partial<GrantRow>) => {
      let count = 0
      for (const row of rows) {
        if (!matches(row, filter)) continue
        Object.assign(row, patch)
        count += 1
      }
      return count
    }),
    find: jest.fn(async (entity: unknown, filter: { id?: { $in: string[] } } & Partial<Filter>) => {
      if (entity === AccessScopeGrant) return rows.filter((row) => matches(row, { ...filter, subjectId: { $in: rows.map((r) => r.subjectId) } } as Filter))
      if (entity === UserRole) return liveAssignmentIds.filter((id) => filter.id?.$in.includes(id)).map((id) => ({ id }))
      return []
    }),
    fork: () => em,
  }
  return em
}

function row(id: string, subjectKind: GrantRow['subjectKind'], subjectId: string, tenantId = 'tenant-1'): GrantRow {
  return { id, tenantId, subjectKind, subjectId, deletedAt: null, updatedAt: new Date('2026-12-01T00:00:00.000Z') }
}

describe('pruneOrphanGrants', () => {
  it('soft-deletes the deleted user grants and orphaned role assignment grants only', async () => {
    const rows = [
      row('g1', 'user', 'user-1'),
      row('g2', 'role_assignment', 'assignment-gone'),
      row('g3', 'role_assignment', 'assignment-live'),
      row('g4', 'user', 'user-2'),
      row('g5', 'role_assignment', 'assignment-gone', 'tenant-2'),
    ]
    const em = createEm(rows, ['assignment-live'])
    const pruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', userId: 'user-1' })
    expect(pruned).toBe(2)
    expect(rows.filter((entry) => entry.deletedAt !== null).map((entry) => entry.id)).toEqual(['g1', 'g2'])
  })

  it('soft-deletes role grants when the role is deleted', async () => {
    const rows = [row('g1', 'role', 'role-1'), row('g2', 'role', 'role-2')]
    const em = createEm(rows, [])
    await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', roleId: 'role-1' })
    expect(rows.map((entry) => entry.deletedAt !== null)).toEqual([true, false])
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
