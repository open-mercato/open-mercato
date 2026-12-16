/** @jest-environment node */

import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { CustomerInteraction } from '../../data/entities'
import { CUSTOMER_INTERACTION_TASK_SOURCE } from '../interactionCompatibility'
import {
  applyRecordReadOrmScope,
  filterReadableCanonicalTodoRows,
  filterRowsForRecordReadOrmScope,
} from '../recordAccess'
import { listCanonicalTodoRows } from '../todoCompatibility'

jest.mock('../interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async ({ interactions }) =>
    interactions.map((row: { id: string }) => ({
      id: row.id,
      interactionType: 'task',
      title: 'Hydrated',
      status: 'planned',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      entityId: null,
      _integrations: null,
      customValues: null,
    })),
  ),
  loadCustomerSummaries: jest.fn(async () => new Map()),
}))

const TENANT = '00000000-0000-0000-0000-000000000001'
const ORG = '00000000-0000-0000-0000-000000000002'
const INTERACTION_ENTITY = 'customers:customer_interaction'

function guard(readableIds: string[], isActive = true): RecordReadGuard {
  const readable = new Set(readableIds)
  return {
    isActive,
    filterIds: jest.fn(async (_entityId: string, ids: readonly string[]) => ids.filter((id) => readable.has(id))),
    filterRows: jest.fn(async <T,>(_entityId: string, rows: T[], getId: (row: T) => unknown) =>
      rows.filter((row) => readable.has(String(getId(row))))),
  } as unknown as RecordReadGuard
}

describe('applyRecordReadOrmScope', () => {
  it('appends a filter scope to existing $and terms', () => {
    const where: Record<string, unknown> = { tenantId: TENANT, $and: [{ a: 1 }] }
    expect(applyRecordReadOrmScope(where, { kind: 'filter', filter: { ownerUserId: 'user-1' } })).toBe(true)
    expect(where.$and).toEqual([{ a: 1 }, { ownerUserId: 'user-1' }])
  })

  it('reports deny and leaves unrestricted and rows scopes untouched', () => {
    const where: Record<string, unknown> = { tenantId: TENANT }
    expect(applyRecordReadOrmScope(where, { kind: 'deny' })).toBe(false)
    expect(applyRecordReadOrmScope(where, { kind: 'unrestricted' })).toBe(true)
    expect(applyRecordReadOrmScope(where, { kind: 'rows' })).toBe(true)
    expect(where).toEqual({ tenantId: TENANT })
  })
})

describe('filterRowsForRecordReadOrmScope', () => {
  const rows = [{ id: 'a' }, { id: 'b' }]

  it('post-filters only when the scope could not be compiled to a filter', async () => {
    const access = guard(['a'])
    expect(await filterRowsForRecordReadOrmScope(access, { kind: 'rows' }, INTERACTION_ENTITY, rows, (row) => row.id)).toEqual([{ id: 'a' }])
    expect(await filterRowsForRecordReadOrmScope(access, { kind: 'filter', filter: {} }, INTERACTION_ENTITY, rows, (row) => row.id)).toEqual(rows)
    expect(await filterRowsForRecordReadOrmScope(access, { kind: 'deny' }, INTERACTION_ENTITY, rows, (row) => row.id)).toEqual([])
  })
})

describe('filterReadableCanonicalTodoRows', () => {
  it('drops unreadable canonical interaction rows and keeps legacy todo rows', async () => {
    const access = guard(['interaction-ok'])
    const rows = [
      { todoId: 'interaction-ok', todoSource: CUSTOMER_INTERACTION_TASK_SOURCE },
      { todoId: 'interaction-hidden', todoSource: CUSTOMER_INTERACTION_TASK_SOURCE },
      { todoId: 'legacy-todo', todoSource: 'example:todo' },
    ]
    expect(await filterReadableCanonicalTodoRows(access, rows)).toEqual([rows[0], rows[2]])
    expect(access.filterIds).toHaveBeenCalledWith(INTERACTION_ENTITY, ['interaction-ok', 'interaction-hidden'])
  })

  it('does nothing without an active provider', async () => {
    const access = guard([], false)
    const rows = [{ todoId: 'interaction-hidden', todoSource: CUSTOMER_INTERACTION_TASK_SOURCE }]
    expect(await filterReadableCanonicalTodoRows(access, rows)).toBe(rows)
    expect(access.filterIds).not.toHaveBeenCalled()
  })
})

describe('listCanonicalTodoRows access scope', () => {
  it('pushes the row-access filter into the WHERE before pagination', async () => {
    const findAndCount = jest.fn(async () => [[], 0])
    const em = { findAndCount, find: jest.fn() }

    await listCanonicalTodoRows(
      em as never,
      { resolve: jest.fn() },
      { tenantId: TENANT, orgId: ORG },
      ORG,
      [ORG],
      { pagination: { page: 1, pageSize: 20 }, accessScope: { kind: 'filter', filter: { ownerUserId: 'user-1' } } },
    )

    const [entity, where] = findAndCount.mock.calls[0] as unknown as [unknown, Record<string, unknown>]
    expect(entity).toBe(CustomerInteraction)
    expect(where.$and).toEqual([{ ownerUserId: 'user-1' }])
  })

  it('skips the query when the decision denies interactions', async () => {
    const findAndCount = jest.fn(async () => [[], 0])
    const em = { findAndCount, find: jest.fn() }

    const result = await listCanonicalTodoRows(
      em as never,
      { resolve: jest.fn() },
      { tenantId: TENANT, orgId: ORG },
      ORG,
      [ORG],
      { pagination: { page: 1, pageSize: 20 }, accessScope: { kind: 'deny' } },
    )

    expect(findAndCount).not.toHaveBeenCalled()
    expect(result).toEqual({ items: [], bridgeIds: new Set(), total: 0 })
  })
})
