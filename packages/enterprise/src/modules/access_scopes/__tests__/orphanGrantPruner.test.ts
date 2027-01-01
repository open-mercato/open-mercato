/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Role, User } from '@open-mercato/core/modules/auth/data/entities'
import { AccessScopeGrant, AccessScopeReportingClosure, AccessScopeReportingLine } from '../data/entities'
import {
  createRoleDeleteGrantRestoreInterceptor,
  createUserDeleteGrantRestoreInterceptor,
  handleSubjectDeleted,
  pruneOrphanGrants,
  pruneOrphanReportingLines,
  ROLE_DELETE_GRANT_IDS_LOG_KEY,
  USER_DELETE_GRANT_IDS_LOG_KEY,
  USER_DELETE_REPORTING_LINE_IDS_LOG_KEY,
} from '../services/orphanGrantPruner'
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

type GrantFilter = {
  id?: { $in: string[] }
  tenantId?: string
  subjectKind?: GrantRow['subjectKind'] | { $in: GrantRow['subjectKind'][] }
  subjectId?: string
  roleId?: string
  deletedAt?: null | { $ne: null }
  $or?: GrantFilter[]
}

function matches(row: GrantRow, filter: GrantFilter): boolean {
  if (filter.tenantId && row.tenantId !== filter.tenantId) return false
  if (filter.subjectKind) {
    if (typeof filter.subjectKind === 'string' && row.subjectKind !== filter.subjectKind) return false
    if (typeof filter.subjectKind === 'object' && !filter.subjectKind.$in.includes(row.subjectKind)) return false
  }
  if (filter.subjectId && row.subjectId !== filter.subjectId) return false
  if (filter.roleId && row.roleId !== filter.roleId) return false
  if (filter.id && !filter.id.$in.includes(row.id)) return false
  if (filter.$or && !filter.$or.some((branch) => matches(row, { ...branch, deletedAt: filter.deletedAt }))) return false
  if (filter.deletedAt && typeof filter.deletedAt === 'object' && '$ne' in filter.deletedAt) {
    return row.deletedAt !== filter.deletedAt.$ne
  }
  return row.deletedAt === null
}

function createEm(rows: GrantRow[]) {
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
    find: jest.fn(async (entity: unknown, filter: GrantFilter) => {
      if (entity === AccessScopeGrant) return rows.filter((row) => matches(row, filter))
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
  it('soft-deletes only the grants of the deleted user', async () => {
    const rows = [
      row('g1', 'user', 'user-1'),
      assignmentRow('g2', 'user-1', 'role-live'),
      row('g3', 'user', 'user-2'),
      assignmentRow('g4', 'user-1', 'role-live', 'tenant-2'),
    ]
    const em = createEm(rows)
    const pruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', userId: 'user-1' })
    expect(pruned).toBe(2)
    expect(rows.filter((entry) => entry.deletedAt !== null).map((entry) => entry.id)).toEqual(['g1', 'g2'])
  })

  it.each([
    ['user', { userId: 'user-deleted' }],
    ['role', { roleId: 'role-deleted' }],
  ])('keeps the limit of a role removed from another user when a %s is deleted, so an undo returns the role with it', async (_kind, deleted) => {
    const rows = [assignmentRow('g1', 'user-3', 'role-removed')]
    const execute = jest.fn(async () => [{ id: 'g1' }])
    const em = { ...createEm(rows), getConnection: () => ({ execute }) }
    const pruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', ...deleted })
    expect(pruned).toBe(0)
    expect(rows[0].deletedAt).toBeNull()
    expect(execute).not.toHaveBeenCalled()
  })

  it('soft-deletes role grants and role assignment grants of the deleted role', async () => {
    const rows = [row('g1', 'role', 'role-1'), row('g2', 'role', 'role-2'), assignmentRow('g3', 'user-1', 'role-1')]
    const em = createEm(rows)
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
    const em = createEm(rows)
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
    const em = createEm([])
    const resolve = ((name: string) => (name === 'em' ? em : undefined)) as <T = unknown>(name: string) => T
    expect(await handleSubjectDeleted('role', { tenantId: 'tenant-1' }, { resolve })).toBe(0)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('M10: skips pruning when the deleted role is already live again and restores role grants on auth.roles.delete undo', async () => {
    const rows = [row('g1', 'role', 'role-1'), assignmentRow('g2', 'user-1', 'role-1')]
    const baseEm = createEm(rows)
    const em = {
      ...baseEm,
      findOne: jest.fn(async (entity: unknown, filter: { id?: string }) => {
        if (entity === Role && filter.id === 'role-1') return { id: 'role-1', tenantId: 'tenant-1' }
        return null
      }),
      fork: () => em,
    }
    const pruned = await pruneOrphanGrants(em as unknown as EntityManager, { tenantId: 'tenant-1', roleId: 'role-1' })
    expect(pruned).toBe(0)
    expect(rows.every((entry) => entry.deletedAt === null)).toBe(true)

    const interceptor = createRoleDeleteGrantRestoreInterceptor()
    const container = { resolve: (name: string) => (name === 'em' ? em : undefined) }
    const beforeRes = await interceptor.beforeExecute!({ body: { id: 'role-1' } }, {
      commandId: 'auth.roles.delete',
      container,
      auth: { sub: 'superadmin', tenantId: 'tenant-other' },
    } as never)
    expect(beforeRes).toMatchObject({
      ok: true,
      metadata: { logContext: { [ROLE_DELETE_GRANT_IDS_LOG_KEY]: ['g1', 'g2'] } },
    })

    rows[0].deletedAt = new Date()
    rows[1].deletedAt = new Date()
    await interceptor.afterUndo!(
      {
        input: { query: { id: 'role-1' } },
        logEntry: {
          resourceId: 'role-1',
          tenantId: 'tenant-1',
          contextJson: { [ROLE_DELETE_GRANT_IDS_LOG_KEY]: ['g1', 'g2'] },
        },
      } as never,
      { commandId: 'auth.roles.delete', container, auth: { sub: 'superadmin', tenantId: 'tenant-other' } } as never,
    )
    expect(rows.every((entry) => entry.deletedAt === null)).toBe(true)
  })

  it.each([
    ['user', createUserDeleteGrantRestoreInterceptor, USER_DELETE_GRANT_IDS_LOG_KEY, 'user-1', 'auth.users.delete'],
    ['role', createRoleDeleteGrantRestoreInterceptor, ROLE_DELETE_GRANT_IDS_LOG_KEY, 'role-1', 'auth.roles.delete'],
  ] as const)('restores the grants of a deleted %s inside the undo transaction and invalidates caches only after it', async (_kind, createInterceptor, logKey, subjectId, commandId) => {
    const rows = [assignmentRow('g1', 'user-1', 'role-1'), assignmentRow('g2', 'user-1', 'role-1')]
    rows.forEach((entry) => { entry.deletedAt = new Date() })
    let inTransaction = false
    const em = { ...createEm(rows), isInTransaction: () => inTransaction, fork: jest.fn(() => em) }
    const rbacService = {
      invalidateAccessScopeCache: jest.fn(async () => undefined),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const container = { resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : undefined) }
    const logEntry = { resourceId: subjectId, tenantId: 'tenant-1', contextJson: { [logKey]: ['g1'] } }
    const undoContext = { input: { id: subjectId }, logEntry } as never
    const context = { commandId, container, auth: { sub: 'admin-1', tenantId: 'tenant-1' } } as never
    const interceptor = createInterceptor()

    await expect(interceptor.beforeUndo!(undoContext, context)).rejects.toThrow('inside the undo transaction')
    inTransaction = true
    await expect(interceptor.beforeUndo!({ input: {}, logEntry: { ...logEntry, resourceId: null } } as never, context)).rejects.toThrow('undo context is incomplete')
    await expect(interceptor.beforeUndo!({ input: { id: subjectId }, logEntry: { ...logEntry, tenantId: null } } as never, { ...(context as object), auth: null } as never)).rejects.toThrow('undo context is incomplete')
    await expect(interceptor.beforeUndo!(undoContext, { ...(context as object), container: { resolve: () => undefined } } as never)).rejects.toThrow('undo context is incomplete')
    em.nativeUpdate.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(interceptor.beforeUndo!(undoContext, context)).rejects.toThrow('database unavailable')
    expect(rows.every((entry) => entry.deletedAt !== null)).toBe(true)

    await interceptor.beforeUndo!(undoContext, context)
    expect(rows.map((entry) => entry.deletedAt === null)).toEqual([true, false])
    expect(em.fork).not.toHaveBeenCalled()
    expect(rbacService.invalidateAccessScopeCache).not.toHaveBeenCalled()

    inTransaction = false
    await interceptor.afterUndo!(undoContext, context)
    expect(rbacService.invalidateAccessScopeCache).toHaveBeenCalledTimes(1)
  })

  it('M11 & M12: skips reporting-line prune for live restored users and resolves cross-tenant user delete target/tenant', async () => {
    const reportingLines = [{ id: 'rl-1', tenantId: 'tenant-1', userId: 'user-1', managerUserId: 'mgr-1', deletedAt: null }]
    const em = {
      ...createEm([]),
      find: jest.fn(async (entity: unknown) => (entity === AccessScopeReportingLine ? reportingLines : [])),
      findOne: jest.fn(async (entity: unknown, filter: { id?: string }) => {
        if (entity === User && filter.id === 'user-1') return { id: 'user-1', tenantId: 'tenant-target' }
        return null
      }),
      fork: () => em,
    }
    const result = await pruneOrphanReportingLines(em as unknown as EntityManager, { tenantId: 'tenant-1', userId: 'user-1' })
    expect(result.pruned).toBe(0)
    expect(reportingLines[0].deletedAt).toBeNull()

    const userGrants = [row('g-target', 'user', 'user-1', 'tenant-target')]
    const crossEm = {
      ...createEm(userGrants),
      findOne: jest.fn(async (entity: unknown, filter: { id?: string }) => (
        entity === User && filter.id === 'user-1' ? { id: 'user-1', tenantId: 'tenant-target' } : null
      )),
      fork: () => crossEm,
    }
    const interceptor = createUserDeleteGrantRestoreInterceptor()
    const container = { resolve: (name: string) => (name === 'em' ? crossEm : undefined) }
    const beforeRes = await interceptor.beforeExecute!({ query: { id: 'user-1' } }, {
      commandId: 'auth.users.delete',
      container,
      auth: { sub: 'superadmin', tenantId: 'tenant-actor' },
    } as never)
    expect(beforeRes).toMatchObject({
      ok: true,
      metadata: { logContext: { [USER_DELETE_GRANT_IDS_LOG_KEY]: ['g-target'] } },
    })
  })

  it.each([
    { label: 'default caps', depthCap: null, restoredLines: 2 },
    { label: 'a stricter tenant depth cap', depthCap: 1, restoredLines: 1 },
  ])('preserves and restores reporting lines and closure edges when auth.users.delete is undone ($label)', async ({ depthCap, restoredLines }) => {
    const lines = [
      { id: 'rl-boss', tenantId: 'tenant-1', userId: 'mgr-1', managerUserId: 'vp-1', deletedAt: null as Date | null },
      { id: 'rl-sub', tenantId: 'tenant-1', userId: 'rep-1', managerUserId: 'mgr-1', deletedAt: null as Date | null },
    ]
    const closures: Array<{ tenantId: string; ancestorUserId: string; descendantUserId: string; depth: number }> = []
    const invalidatedUsers: Array<string | null | undefined> = []
    const moduleConfigService = depthCap === null ? undefined : {
      getValue: jest.fn(async (_moduleId: string, name: string) => (name === 'reporting_depth_cap' ? depthCap : null)),
    }
    const rbacService = {
      invalidateAccessScopeCache: jest.fn(async (input: { userId?: string | null }) => { invalidatedUsers.push(input.userId) }),
      invalidateUserCache: jest.fn(async () => undefined),
      invalidateTenantCache: jest.fn(async () => undefined),
    }
    const em = {
      ...createEm([]),
      execute: jest.fn(async () => []),
      findOne: jest.fn(async (entity: unknown, filter: { id?: string }) => {
        if (entity === User && filter.id === 'mgr-1') return { id: 'mgr-1', tenantId: 'tenant-1' }
        return null
      }),
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AccessScopeReportingLine) {
          const wantDeleted = where.deletedAt && typeof where.deletedAt === 'object' && '$ne' in where.deletedAt
          return lines.filter((line) => (wantDeleted ? line.deletedAt !== null : line.deletedAt === null))
        }
        if (entity === AccessScopeReportingClosure) {
          return closures.filter((edge) => (
            (where.ancestorUserId === undefined || edge.ancestorUserId === where.ancestorUserId)
            && (where.descendantUserId === undefined || edge.descendantUserId === where.descendantUserId)
          ))
        }
        return []
      }),
      count: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AccessScopeReportingClosure) {
          return closures.filter((edge) => edge.ancestorUserId === where.ancestorUserId).length
        }
        return 0
      }),
      nativeDelete: jest.fn(async () => 0),
      insertMany: jest.fn(async (_entity: unknown, inserted: typeof closures) => {
        closures.push(...inserted)
        return inserted
      }),
      transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(em)),
      flush: jest.fn(async () => undefined),
      fork: () => em,
    }
    const container = {
      resolve: (name: string) => (name === 'em' ? em : name === 'rbacService' ? rbacService : name === 'moduleConfigService' ? moduleConfigService : undefined),
    }
    const interceptor = createUserDeleteGrantRestoreInterceptor()

    const beforeRes = await interceptor.beforeExecute!({ id: 'mgr-1' }, {
      commandId: 'auth.users.delete',
      container,
      auth: { sub: 'admin-1', tenantId: 'tenant-1' },
    } as never)
    expect(beforeRes).toMatchObject({
      ok: true,
      metadata: {
        logContext: {
          [USER_DELETE_REPORTING_LINE_IDS_LOG_KEY]: ['rl-boss', 'rl-sub'],
        },
      },
    })

    // Simulate subscriber pruning the lines on delete
    const deletedAt = new Date('2026-12-30T00:00:00.000Z')
    lines.forEach((line) => { line.deletedAt = deletedAt })

    await interceptor.afterUndo!(
      {
        input: { id: 'mgr-1' },
        logEntry: { resourceId: 'mgr-1', tenantId: 'tenant-1', contextJson: beforeRes?.metadata?.logContext },
        undoToken: 'undo-user-delete',
      } as never,
      { commandId: 'auth.users.delete', container, auth: { sub: 'admin-1', tenantId: 'tenant-1' } } as never,
    )

    expect(lines.filter((line) => line.deletedAt === null)).toHaveLength(restoredLines)
    if (depthCap !== null) return
    expect(closures).toEqual(expect.arrayContaining([
      { tenantId: 'tenant-1', ancestorUserId: 'vp-1', descendantUserId: 'mgr-1', depth: 1 },
      { tenantId: 'tenant-1', ancestorUserId: 'mgr-1', descendantUserId: 'rep-1', depth: 1 },
      { tenantId: 'tenant-1', ancestorUserId: 'vp-1', descendantUserId: 'rep-1', depth: 2 },
    ]))
    expect(invalidatedUsers).toEqual(expect.arrayContaining(['vp-1', 'mgr-1']))
  })
})
