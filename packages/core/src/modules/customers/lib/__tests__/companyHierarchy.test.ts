import type { EntityManager } from '@mikro-orm/postgresql'
import {
  COMPANY_HIERARCHY_LOCK_TIMEOUT_MS,
  COMPANY_HIERARCHY_MAX_DEPTH,
  assertValidCompanyParent,
  listCompanyChildren,
  loadCompanyAncestorIds,
  lockCompanyHierarchy,
} from '../companyHierarchy'

const scope = {
  tenantId: 'DDDDDDDD-dddd-4ddd-8ddd-dddddddddddd',
  organizationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
}
const childId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const parentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const grandparentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const translate = (key: string) => key
const input = { ...scope, childId, parentId, translate }

function mockManager(chain: string[], height = 0) {
  const execute = jest.fn<Promise<unknown[]>, [string, unknown[]?]>(async (sql) => {
    if (sql.includes('ancestors as')) return chain.map((id) => ({ id }))
    if (sql.includes('descendants as')) return [{ height }]
    if (sql.includes('current_setting')) return [{ previous: '0' }]
    return []
  })
  return { em: { execute } as unknown as EntityManager, execute }
}

function ids(count: number) {
  return Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
}

function invalid(key: string, status = 400) {
  const error = `customers.companies.hierarchy.errors.${key}`
  return { status, body: { error, fieldErrors: { parentCompanyId: error } } }
}

function conflict(key: string) {
  const error = `customers.companies.hierarchy.errors.${key}`
  return { status: 409, body: { error, code: 'company_hierarchy_conflict', fieldErrors: { parentCompanyId: error } } }
}

describe('lockCompanyHierarchy', () => {
  it('waits a bounded time for the scope lock and then restores the previous lock timeout', async () => {
    const { em, execute } = mockManager([])
    await lockCompanyHierarchy(em, scope, translate)
    expect(execute.mock.calls).toEqual([
      ["select current_setting('lock_timeout') as previous"],
      ["select set_config('lock_timeout', ?, true)", [`${COMPANY_HIERARCHY_LOCK_TIMEOUT_MS}ms`]],
      ['select pg_advisory_xact_lock(hashtextextended(?, 0))', [
        `customers:company-hierarchy:${scope.tenantId.toLowerCase()}:${scope.organizationId}`,
      ]],
      ["select set_config('lock_timeout', ?, true)", ['0']],
    ])
  })

  it('reports a lock timeout as a retryable hierarchy conflict', async () => {
    const { em, execute } = mockManager([])
    execute.mockImplementation(async (sql) => {
      if (sql.includes('current_setting')) return [{ previous: '0' }]
      if (sql.includes('pg_advisory_xact_lock')) throw Object.assign(new Error('lock timeout'), { code: '55P03' })
      return []
    })
    await expect(lockCompanyHierarchy(em, scope, translate)).rejects.toMatchObject({
      status: 409,
      body: { error: 'customers.companies.hierarchy.errors.busy', code: 'company_hierarchy_conflict' },
    })
  })

  it('rethrows other database failures unchanged', async () => {
    const { em, execute } = mockManager([])
    const failure = Object.assign(new Error('connection lost'), { code: '08006' })
    execute.mockImplementation(async (sql) => {
      if (sql.includes('current_setting')) return [{ previous: '0' }]
      if (sql.includes('pg_advisory_xact_lock')) throw failure
      return []
    })
    await expect(lockCompanyHierarchy(em, scope, translate)).rejects.toBe(failure)
  })
})

describe('assertValidCompanyParent', () => {
  it('accepts clearing the parent without querying', async () => {
    const { em, execute } = mockManager([])
    await expect(assertValidCompanyParent(em, { ...input, parentId: null })).resolves.toBeUndefined()
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects a company as its own parent, ignoring UUID case', async () => {
    const { em, execute } = mockManager([])
    await expect(assertValidCompanyParent(em, { ...input, parentId: childId.toUpperCase() })).rejects.toMatchObject(invalid('self'))
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 404 for a parent that is not a live company in the scope', async () => {
    const { em } = mockManager([])
    await expect(assertValidCompanyParent(em, input)).rejects.toMatchObject(invalid('parentNotFound', 404))
  })

  it('returns a hierarchy conflict when an undo or redo restores a parent that is gone', async () => {
    const { em } = mockManager([])
    await expect(assertValidCompanyParent(em, { ...input, restoring: true })).rejects.toMatchObject(conflict('parentNotFound'))
  })

  it('returns a hierarchy conflict for a parent whose ancestors include the child', async () => {
    const { em } = mockManager([parentId, childId, grandparentId])
    await expect(assertValidCompanyParent(em, input)).rejects.toMatchObject(conflict('cycle'))
  })

  it('accepts a valid parent and scopes both recursive queries', async () => {
    const { em, execute } = mockManager([parentId, grandparentId], 2)
    await expect(assertValidCompanyParent(em, input)).resolves.toBeUndefined()
    const [[ancestorsSql, ancestorParams], [descendantsSql, descendantParams]] = execute.mock.calls
    expect(ancestorsSql).toContain('not (parent.id = any(ancestors.path))')
    expect(ancestorParams).toEqual([scope.tenantId, scope.organizationId, parentId, COMPANY_HIERARCHY_MAX_DEPTH])
    expect(descendantsSql).toContain('not (profile.entity_id = any(descendants.path))')
    expect(descendantParams).toEqual([childId, childId, scope.tenantId, scope.organizationId, COMPANY_HIERARCHY_MAX_DEPTH])
  })

  it.each([
    ['a new company under a full chain', null, COMPANY_HIERARCHY_MAX_DEPTH, 0, true],
    ['a new company under an over-long chain', null, COMPANY_HIERARCHY_MAX_DEPTH + 1, 0, false],
    ['a subtree that still fits', childId, COMPANY_HIERARCHY_MAX_DEPTH - 2, 2, true],
    ['a subtree that would exceed the limit', childId, COMPANY_HIERARCHY_MAX_DEPTH - 2, 3, false],
  ] as const)('applies the depth limit to %s', async (_case, child, chainLength, height, valid) => {
    const { em, execute } = mockManager(ids(chainLength), height)
    const result = assertValidCompanyParent(em, { ...input, childId: child, parentId: ids(1)[0] })
    if (valid) await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toMatchObject(invalid('depth'))
    expect(execute).toHaveBeenCalledTimes(child === null ? 1 : 2)
  })
})

describe('hierarchy reads', () => {
  it('returns the ancestors oldest first without the company itself', async () => {
    const { em } = mockManager([childId, parentId, grandparentId])
    await expect(loadCompanyAncestorIds(em, { ...scope, companyId: childId })).resolves.toEqual([grandparentId, parentId])
  })

  it('pages direct children in creation order and counts all of them', async () => {
    const execute = jest.fn<Promise<unknown[]>, [string, unknown[]?]>()
      .mockResolvedValueOnce([{ id: childId }])
      .mockResolvedValueOnce([{ total: '21' }])
    const em = { execute } as unknown as EntityManager
    await expect(listCompanyChildren(em, { ...scope, companyId: parentId, page: 2, pageSize: 20 }))
      .resolves.toEqual({ ids: [childId], total: 21 })
    const [[pageSql, pageParams], [countSql, countParams]] = execute.mock.calls
    expect(pageSql).toContain('order by entity.created_at asc, entity.id asc limit ? offset ?')
    expect(pageParams).toEqual([scope.tenantId, scope.organizationId, parentId, 20, 20])
    expect(countSql).toContain('profile.parent_company_id = ?')
    expect(countParams).toEqual([scope.tenantId, scope.organizationId, parentId])
  })
})
