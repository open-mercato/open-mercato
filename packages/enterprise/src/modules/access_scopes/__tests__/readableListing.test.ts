/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.find(entity, where, options),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options: unknown) => em.findOne(entity, where, options),
}))

import { collectReadableRowIds, pageOf } from '../services/readableListing'
import { listRecordAssignments } from '../services/recordAssignments'
import { listRecordShares } from '../services/recordShares'

const TENANT = '10000000-0000-4000-8000-000000000001'
const PRODUCT = 'catalog:catalog_product'
const DEAL = 'customers:customer_deal'
const USER = '20000000-0000-4000-8000-000000000001'

type Row = Record<string, unknown> & { id: string; createdAt: Date }
type Where = Record<string, unknown>

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$and') return (expected as Where[]).every((part) => matches(row, part))
    if (key === '$or') return (expected as Where[]).some((part) => matches(row, part))
    if (expected && typeof expected === 'object' && '$in' in (expected as Where)) {
      return ((expected as { $in: unknown[] }).$in).includes(row[key])
    }
    if (expected === null) return row[key] === null || row[key] === undefined
    return row[key] === expected
  })
}

function createEm(rows: Row[]) {
  const ordered = [...rows].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() || (left.id < right.id ? -1 : 1))
  const find = jest.fn(async (_entity: unknown, where: Where, options: { limit?: number; offset?: number } = {}) => {
    const matched = ordered.filter((row) => matches(row, where))
    const offset = options.offset ?? 0
    return options.limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + options.limit)
  })
  const count = jest.fn(async (_entity: unknown, where: Where) => ordered.filter((row) => matches(row, where)).length)
  return { em: { find, count } as unknown as EntityManager, find, count }
}

function id(index: number): string {
  return `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function assignmentRow(index: number, recordId: string, entityId = PRODUCT): Row {
  return {
    id: id(index),
    tenantId: TENANT,
    organizationId: null,
    entityId,
    recordId,
    userId: USER,
    teamId: null,
    relation: 'assignee',
    assignedByUserId: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)),
    updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index)),
    deletedAt: null,
  }
}

function shareRow(index: number, recordId: string, entityId = PRODUCT): Row {
  return {
    id: id(index),
    tenantId: TENANT,
    organizationId: null,
    entityId,
    recordId,
    granteeKind: 'user',
    granteeId: USER,
    access: 'read',
    sharedByUserId: null,
    source: 'manual',
    note: null,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, index)),
    updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index)),
    deletedAt: null,
  }
}

const HIDDEN = 'record-hidden'

function hideRecord(hidden: string) {
  return jest.fn(async (_entityId: string, recordIds: readonly string[]) => recordIds.filter((recordId) => recordId !== hidden))
}

describe('collectReadableRowIds', () => {
  it('scans every batch in order, asks the filter once per entity type and keeps only readable rows', async () => {
    const keys = [
      { id: 'a', entityId: PRODUCT, recordId: 'r1' },
      { id: 'b', entityId: DEAL, recordId: HIDDEN },
      { id: 'c', entityId: PRODUCT, recordId: 'r2' },
      { id: 'd', entityId: PRODUCT, recordId: HIDDEN },
      { id: 'e', entityId: DEAL, recordId: 'r3' },
    ]
    const loadBatch = jest.fn(async (offset: number, limit: number) => keys.slice(offset, offset + limit))
    const filter = hideRecord(HIDDEN)
    await expect(collectReadableRowIds(loadBatch, filter, 2)).resolves.toEqual(['a', 'c', 'e'])
    expect(loadBatch.mock.calls).toEqual([[0, 2], [2, 2], [4, 2]])
    expect(filter.mock.calls.map((call) => call[0])).toEqual([PRODUCT, DEAL, PRODUCT, DEAL])
  })

  it('pages within the readable set', () => {
    expect(pageOf(['a', 'b', 'c', 'd', 'e'], { page: 2, pageSize: 2 })).toEqual(['c', 'd'])
    expect(pageOf(['a'], { page: 3, pageSize: 2 })).toEqual([])
  })
})

describe('listRecordAssignments by user', () => {
  const query = { userId: USER, page: 1, pageSize: 2 }

  it('keeps the plain count and page without a read filter', async () => {
    const { em, count } = createEm([assignmentRow(1, 'r1'), assignmentRow(2, HIDDEN), assignmentRow(3, 'r2')])
    const result = await listRecordAssignments(em, TENANT, query)
    expect(count).toHaveBeenCalledTimes(1)
    expect(result.total).toBe(3)
    expect(result.items.map((item) => item.recordId)).toEqual(['r1', HIDDEN])
  })

  it('a hidden record changes neither the items nor the total', async () => {
    const visible = createEm([assignmentRow(1, 'r1'), assignmentRow(3, 'r2'), assignmentRow(4, 'r3')])
    const withHidden = createEm([assignmentRow(1, 'r1'), assignmentRow(2, HIDDEN), assignmentRow(3, 'r2'), assignmentRow(4, 'r3')])
    const filter = hideRecord(HIDDEN)
    for (const page of [1, 2]) {
      const expected = await listRecordAssignments(visible.em, TENANT, { ...query, page }, filter)
      const actual = await listRecordAssignments(withHidden.em, TENANT, { ...query, page }, filter)
      expect(actual).toEqual(expected)
    }
    const first = await listRecordAssignments(withHidden.em, TENANT, query, filter)
    expect(first.total).toBe(3)
    expect(first.items.map((item) => item.recordId)).toEqual(['r1', 'r2'])
    const second = await listRecordAssignments(withHidden.em, TENANT, { ...query, page: 2 }, filter)
    expect(second.items.map((item) => item.recordId)).toEqual(['r3'])
    expect(withHidden.count).not.toHaveBeenCalled()
  })

  it('answers an empty page with the readable total when nothing is readable', async () => {
    const { em } = createEm([assignmentRow(1, HIDDEN)])
    await expect(listRecordAssignments(em, TENANT, query, hideRecord(HIDDEN))).resolves.toEqual({ items: [], total: 0 })
  })
})

describe('listRecordShares by grantee', () => {
  const filter = { kind: 'grantees' as const, grantees: [{ granteeKind: 'user' as const, granteeId: USER }] }
  const page = { page: 1, pageSize: 2 }

  it('keeps the plain count and page without a read filter', async () => {
    const { em, count } = createEm([shareRow(1, 'r1'), shareRow(2, HIDDEN), shareRow(3, 'r2')])
    const result = await listRecordShares(em, TENANT, filter, page)
    expect(count).toHaveBeenCalledTimes(1)
    expect(result.total).toBe(3)
  })

  it('a hidden record changes neither the items nor the total', async () => {
    const visible = createEm([shareRow(1, 'r1'), shareRow(3, 'r2'), shareRow(4, 'r3', DEAL)])
    const withHidden = createEm([shareRow(1, 'r1'), shareRow(2, HIDDEN), shareRow(3, 'r2'), shareRow(4, 'r3', DEAL), shareRow(5, HIDDEN, DEAL)])
    const readFilter = hideRecord(HIDDEN)
    for (const pageNumber of [1, 2]) {
      const expected = await listRecordShares(visible.em, TENANT, filter, { ...page, page: pageNumber }, readFilter)
      const actual = await listRecordShares(withHidden.em, TENANT, filter, { ...page, page: pageNumber }, readFilter)
      expect(actual).toEqual(expected)
    }
    const first = await listRecordShares(withHidden.em, TENANT, filter, page, readFilter)
    expect(first.total).toBe(3)
    expect(first.items.map((item) => item.recordId)).toEqual(['r1', 'r2'])
    expect(withHidden.count).not.toHaveBeenCalled()
  })
})
