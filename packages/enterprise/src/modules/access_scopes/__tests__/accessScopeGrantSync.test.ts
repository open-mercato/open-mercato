/** @jest-environment node */

import { describe, test, expect, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { AccessScopeGrant, type AccessScopeGrantSource, type AccessScopeGrantSubjectKind } from '../data/entities'
import { AccessScopeGrantSync } from '../services/accessScopeGrantSync'
import { SSO_ROLE_ASSIGNMENT_SYNC_HOOK_DI_KEY } from '../../sso/lib/role-assignment-sync-hook'
import { createAccessScopeGrantSync } from '../di'

type GrantRow = {
  id: string
  tenantId: string
  subjectKind: AccessScopeGrantSubjectKind
  subjectId: string
  source: AccessScopeGrantSource
  deletedAt: Date | null
  updatedAt: Date
}

type Filter = {
  tenantId: string
  source: AccessScopeGrantSource
  subjectKind: AccessScopeGrantSubjectKind
  subjectId: { $in: string[] }
  deletedAt: null
}

function matches(row: GrantRow, filter: Filter): boolean {
  return row.tenantId === filter.tenantId
    && row.source === filter.source
    && row.subjectKind === filter.subjectKind
    && filter.subjectId.$in.includes(row.subjectId)
    && row.deletedAt === filter.deletedAt
}

function createStore(rows: GrantRow[]) {
  const nativeUpdate = jest.fn(async (entity: unknown, filter: Filter, patch: Partial<GrantRow>) => {
    expect(entity).toBe(AccessScopeGrant)
    let count = 0
    for (const row of rows) {
      if (!matches(row, filter)) continue
      Object.assign(row, patch)
      count += 1
    }
    return count
  })
  return { rows, nativeUpdate, em: { nativeUpdate } as unknown as EntityManager }
}

function grant(id: string, overrides: Partial<GrantRow> = {}): GrantRow {
  return {
    id,
    tenantId: 'tenant-1',
    subjectKind: 'role_assignment',
    subjectId: 'assignment-1',
    source: 'sso',
    deletedAt: null,
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  }
}

describe('AccessScopeGrantSync.syncSsoGrants', () => {
  test('prunes only sso-sourced grants of removed role assignments in the tenant', async () => {
    const store = createStore([
      grant('sso-removed'),
      grant('manual-removed', { source: 'manual' }),
      grant('integration-removed', { source: 'integration' }),
      grant('sso-kept-assignment', { subjectId: 'assignment-2' }),
      grant('sso-other-tenant', { tenantId: 'tenant-2' }),
      grant('sso-user-subject', { subjectKind: 'user', subjectId: 'assignment-1' }),
    ])
    const invalidate = jest.fn(async () => undefined)
    const sync = new AccessScopeGrantSync(store.em, invalidate)

    const result = await sync.syncSsoGrants({
      em: store.em,
      tenantId: 'tenant-1',
      userId: 'user-1',
      removedAssignmentIds: ['assignment-1', 'assignment-1'],
    })

    expect(result).toEqual({ pruned: 1 })
    const deleted = store.rows.filter((row) => row.deletedAt !== null).map((row) => row.id)
    expect(deleted).toEqual(['sso-removed'])
    expect(store.rows.find((row) => row.id === 'manual-removed')?.deletedAt).toBeNull()
    expect(store.rows.find((row) => row.id === 'integration-removed')?.deletedAt).toBeNull()
    expect(invalidate).toHaveBeenCalledWith({ userId: 'user-1', tenantId: 'tenant-1' })
  })

  test('uses the caller transaction entity manager', async () => {
    const own = createStore([grant('sso-removed')])
    const transaction = createStore([grant('sso-removed')])
    const sync = new AccessScopeGrantSync(own.em)

    await sync.syncSsoGrants({ em: transaction.em, tenantId: 'tenant-1', userId: 'user-1', removedAssignmentIds: ['assignment-1'] })

    expect(transaction.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(own.nativeUpdate).not.toHaveBeenCalled()
  })

  test('does nothing without removed assignments and skips invalidation when nothing was pruned', async () => {
    const store = createStore([grant('manual', { source: 'manual' })])
    const invalidate = jest.fn(async () => undefined)
    const sync = new AccessScopeGrantSync(store.em, invalidate)

    await expect(sync.syncSsoGrants({ em: store.em, tenantId: 'tenant-1', userId: 'user-1', removedAssignmentIds: [] }))
      .resolves.toEqual({ pruned: 0 })
    expect(store.nativeUpdate).not.toHaveBeenCalled()

    await expect(sync.syncSsoGrants({ em: store.em, tenantId: 'tenant-1', userId: 'user-1', removedAssignmentIds: ['assignment-1'] }))
      .resolves.toEqual({ pruned: 0 })
    expect(invalidate).not.toHaveBeenCalled()
    expect(store.rows[0].deletedAt).toBeNull()
  })

  test('is registered under the key the sso module resolves and invalidates through rbacService', async () => {
    expect(SSO_ROLE_ASSIGNMENT_SYNC_HOOK_DI_KEY).toBe('accessScopeGrantSync')
    const store = createStore([grant('sso-removed')])
    const invalidateAccessScopeCache = jest.fn(async () => undefined)
    const services: Record<string, unknown> = { em: store.em, rbacService: { invalidateAccessScopeCache } }
    const scope = { resolve: (name: string) => services[name] } as unknown as Parameters<typeof createAccessScopeGrantSync>[0]

    await createAccessScopeGrantSync(scope).syncSsoGrants({
      em: store.em,
      tenantId: 'tenant-1',
      userId: 'user-1',
      removedAssignmentIds: ['assignment-1'],
    })

    expect(invalidateAccessScopeCache).toHaveBeenCalledWith({ userId: 'user-1', tenantId: 'tenant-1' })
  })
})
