jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, unknown>) =>
      (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match)),
  }),
}))

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

const mockWithAdvisoryXactLock = jest.fn()
jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/db/advisoryLock')
  return {
    ...actual,
    withAdvisoryXactLock: (...args: unknown[]) => mockWithAdvisoryXactLock(...args),
  }
})

import type { EntityManager } from '@mikro-orm/postgresql'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import {
  getTransactionLifetime,
  onTransactionLifetimeComplete,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  COMPANY_HIERARCHY_COMMIT_UNKNOWN_CODE,
  COMPANY_HIERARCHY_CONFLICT_CODE,
  COMPANY_HIERARCHY_MAX_ANCESTORS,
  assertCompanyParentAssignable,
  companyHierarchyLockKey,
  listDirectChildCompanyIds,
  loadCompanyAncestorChain,
  loadCompanyHierarchyView,
  withCompanyHierarchyLock,
} from '../companyHierarchy'
import type { CustomerEntity } from '../../data/entities'

const SCOPE = { tenantId: 'TENANT-1', organizationId: 'ORG-1' }

type ChainRow = { id: string; parent_id: string | null; depth: number }

function chainRows(ids: string[], tailParent: string | null = null): ChainRow[] {
  return ids.map((id, index) => ({
    id,
    parent_id: index < ids.length - 1 ? ids[index + 1] : tailParent,
    depth: index,
  }))
}

function makeEm(options: { chain?: ChainRow[]; height?: { height: number; cyclic: boolean }; count?: number } = {}) {
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('with recursive chain')) return options.chain ?? []
    if (sql.includes('with recursive tree')) return [options.height ?? { height: 0, cyclic: false }]
    return []
  })
  const count = jest.fn(async () => options.count ?? 0)
  return { em: { execute, count } as unknown as EntityManager, execute, count }
}

async function captureError(promise: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise
  } catch (error) {
    if (isCrudHttpError(error)) return { status: error.status, body: error.body as Record<string, unknown> }
    throw error
  }
  throw new Error('expected the promise to reject')
}

describe('companyHierarchyLockKey', () => {
  it('scopes the lock per tenant and organization with a valid namespace', () => {
    expect(companyHierarchyLockKey(SCOPE)).toBe('customers_company_hierarchy:tenant-1:org-1')
  })
})

describe('withCompanyHierarchyLock', () => {
  afterEach(() => mockWithAdvisoryXactLock.mockReset())

  it('runs the callback inside the advisory lock for the scope key', async () => {
    mockWithAdvisoryXactLock.mockImplementation(async (_em, _key, fn) => fn('tx'))
    const { em } = makeEm()
    const result = await withCompanyHierarchyLock(em, SCOPE, async (txEm) => `ran:${String(txEm)}`)
    expect(result).toBe('ran:tx')
    expect(mockWithAdvisoryXactLock).toHaveBeenCalledWith(em, 'customers_company_hierarchy:tenant-1:org-1', expect.any(Function))
  })

  it('gives the lock transaction a managed lifetime that completes only after the commit', async () => {
    const txEm = {} as EntityManager
    const events: string[] = []
    mockWithAdvisoryXactLock.mockImplementation(async (_em, _key, fn) => {
      const value = await fn(txEm)
      events.push('commit')
      return value
    })
    const { em } = makeEm()
    await withCompanyHierarchyLock(em, SCOPE, async (lockEm) => {
      expect(getTransactionLifetime(lockEm)).not.toBeNull()
      onTransactionLifetimeComplete(lockEm, (outcome: TransactionOutcome) => {
        events.push(outcome)
      })
      return null
    })
    expect(events).toEqual(['commit', 'committed'])
  })

  it.each([
    ['the callback throws', async () => {
      throw new Error('boom')
    }, false],
    ['the commit outcome is unknown', async () => null, true],
  ] as const)('completes the lock transaction lifetime as rolled back when %s', async (_label, body, failAfterCallback) => {
    const txEm = {} as EntityManager
    const outcomes: TransactionOutcome[] = []
    mockWithAdvisoryXactLock.mockImplementation(async (_em, _key, fn) => {
      const value = await fn(txEm)
      if (failAfterCallback) throw new AdvisoryLockUnavailableError('commit_unknown', companyHierarchyLockKey(SCOPE))
      return value
    })
    const { em } = makeEm()
    await expect(withCompanyHierarchyLock(em, SCOPE, async (lockEm) => {
      onTransactionLifetimeComplete(lockEm, (outcome: TransactionOutcome) => {
        outcomes.push(outcome)
      })
      return body()
    })).rejects.toBeDefined()
    expect(outcomes).toEqual(['rolled_back'])
  })

  it('maps lock contention to a 409 busy conflict without reporting it', async () => {
    mockReportError.mockClear()
    mockWithAdvisoryXactLock.mockRejectedValue(new AdvisoryLockUnavailableError('deadline', companyHierarchyLockKey(SCOPE)))
    const { em } = makeEm()
    const error = await captureError(withCompanyHierarchyLock(em, SCOPE, async () => null))
    expect(error.status).toBe(409)
    expect(error.body).toMatchObject({ code: COMPANY_HIERARCHY_CONFLICT_CODE, error: expect.stringContaining('in progress') })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports a transient database failure and maps it to a retryable 409', async () => {
    mockReportError.mockClear()
    const failure = new AdvisoryLockUnavailableError('transient_db', companyHierarchyLockKey(SCOPE))
    mockWithAdvisoryXactLock.mockRejectedValue(failure)
    const { em } = makeEm()
    const error = await captureError(withCompanyHierarchyLock(em, SCOPE, async () => null))
    expect(error.status).toBe(409)
    expect(error.body).toMatchObject({ code: COMPANY_HIERARCHY_CONFLICT_CODE, error: expect.stringContaining('right now') })
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.company_hierarchy_lock_transient_db' })
  })

  it('reports an unknown commit outcome and maps it to 503', async () => {
    mockReportError.mockClear()
    const failure = new AdvisoryLockUnavailableError('commit_unknown', companyHierarchyLockKey(SCOPE))
    mockWithAdvisoryXactLock.mockRejectedValue(failure)
    const { em } = makeEm()
    const error = await captureError(withCompanyHierarchyLock(em, SCOPE, async () => null))
    expect(error.status).toBe(503)
    expect(error.body.code).toBe(COMPANY_HIERARCHY_COMMIT_UNKNOWN_CODE)
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.company_hierarchy_lock_commit_unknown' })
  })

  it('leaves an unavailable lock with another key to the caller', async () => {
    const foreign = new AdvisoryLockUnavailableError('deadline', 'other_lock:1')
    mockWithAdvisoryXactLock.mockRejectedValue(foreign)
    const { em } = makeEm()
    await expect(withCompanyHierarchyLock(em, SCOPE, async () => null)).rejects.toBe(foreign)
  })

  it('rethrows errors raised by the callback unchanged', async () => {
    const failure = new Error('boom')
    mockWithAdvisoryXactLock.mockRejectedValue(failure)
    const { em } = makeEm()
    await expect(withCompanyHierarchyLock(em, SCOPE, async () => null)).rejects.toBe(failure)
  })
})

describe('loadCompanyAncestorChain', () => {
  it('reports a complete chain ending at a root', async () => {
    const { em, execute } = makeEm({ chain: chainRows(['p', 'gp', 'root']) })
    await expect(loadCompanyAncestorChain(em, SCOPE, 'p')).resolves.toEqual({ ids: ['p', 'gp', 'root'], status: 'complete' })
    expect(execute.mock.calls[0][1]).toEqual(['p', 'TENANT-1', 'ORG-1', 'TENANT-1', 'ORG-1', COMPANY_HIERARCHY_MAX_ANCESTORS + 1])
  })

  it('detects a pre-existing cycle', async () => {
    const { em } = makeEm({ chain: chainRows(['a', 'b'], 'a') })
    await expect(loadCompanyAncestorChain(em, SCOPE, 'a')).resolves.toMatchObject({ status: 'cycle' })
  })

  it('reports a reference that leaves the scope as broken', async () => {
    const { em } = makeEm({ chain: chainRows(['a', 'b'], 'foreign') })
    await expect(loadCompanyAncestorChain(em, SCOPE, 'a')).resolves.toMatchObject({ status: 'broken' })
  })

  it('reports a chain cut at the depth bound as too deep', async () => {
    const ids = Array.from({ length: COMPANY_HIERARCHY_MAX_ANCESTORS + 2 }, (_, index) => `c${index}`)
    const { em } = makeEm({ chain: chainRows(ids, 'beyond') })
    await expect(loadCompanyAncestorChain(em, SCOPE, 'c0')).resolves.toMatchObject({ status: 'too_deep' })
  })
})

describe('assertCompanyParentAssignable', () => {
  beforeEach(() => {
    mockFindOneWithDecryption.mockReset()
    mockFindOneWithDecryption.mockResolvedValue({ id: 'parent' })
  })

  it('rejects a self-link with a 400 field error before touching the database', async () => {
    const { em, execute } = makeEm()
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'same', 'SAME'))
    expect(error.status).toBe(400)
    expect(error.body.fieldErrors).toEqual({ parentCompanyId: expect.any(String) })
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects a parent that is not a live company in the scope with 404', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)
    const { em } = makeEm()
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'child', 'parent'))
    expect(error.status).toBe(404)
    expect(error.body.fieldErrors).toEqual({ parentCompanyId: expect.any(String) })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      { id: 'parent', kind: 'company', tenantId: 'TENANT-1', organizationId: 'ORG-1', deletedAt: null },
      { fields: ['id'] },
      SCOPE,
    )
  })

  it('rejects a parent without a company profile with 404', async () => {
    const { em } = makeEm({ chain: [] })
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'child', 'parent'))
    expect(error.status).toBe(404)
  })

  it('rejects a descendant as parent with a 409 cycle conflict', async () => {
    const { em } = makeEm({ chain: chainRows(['parent', 'child', 'root']) })
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'child', 'parent'))
    expect(error.status).toBe(409)
    expect(error.body.code).toBe(COMPANY_HIERARCHY_CONFLICT_CODE)
  })

  it.each([
    ['cycle', chainRows(['parent', 'x'], 'parent')],
    ['broken', chainRows(['parent', 'x'], 'foreign')],
  ])('asks for repair when the target chain is %s', async (_status, chain) => {
    const { em } = makeEm({ chain })
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'child', 'parent'))
    expect(error.status).toBe(409)
    expect(error.body.code).toBe(COMPANY_HIERARCHY_CONFLICT_CODE)
  })

  it('asks for repair when the moved subtree already contains a loop', async () => {
    const { em } = makeEm({ chain: chainRows(['parent']), height: { height: 2, cyclic: true } })
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'child', 'parent'))
    expect(error.status).toBe(409)
  })

  it('rejects a move whose ancestors plus subtree height exceed the depth limit', async () => {
    const ancestors = Array.from({ length: 30 }, (_, index) => `a${index}`)
    const { em } = makeEm({ chain: chainRows(ancestors), height: { height: 3, cyclic: false } })
    const error = await captureError(assertCompanyParentAssignable(em, SCOPE, 'child', 'a0'))
    expect(error.status).toBe(400)
    expect(String(error.body.error)).toContain(String(COMPANY_HIERARCHY_MAX_ANCESTORS))
  })

  it('accepts a move that lands exactly on the depth limit', async () => {
    const ancestors = Array.from({ length: 30 }, (_, index) => `a${index}`)
    const { em } = makeEm({ chain: chainRows(ancestors), height: { height: 2, cyclic: false } })
    await expect(assertCompanyParentAssignable(em, SCOPE, 'child', 'a0')).resolves.toBeUndefined()
  })

  it('skips the subtree query while creating a company', async () => {
    const { em, execute } = makeEm({ chain: chainRows(['parent']) })
    await expect(assertCompanyParentAssignable(em, SCOPE, null, 'parent')).resolves.toBeUndefined()
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('loadCompanyHierarchyView', () => {
  const at = new Date('2026-12-01T10:00:00.000Z')
  const company = (id: string, overrides: Partial<CustomerEntity> = {}) =>
    ({ id, displayName: `Company ${id}`, isActive: true, updatedAt: at, ...overrides }) as CustomerEntity

  beforeEach(() => mockFindWithDecryption.mockReset())

  it('returns root-first ancestors, the direct parent and one page of children', async () => {
    const { em, count } = makeEm({ chain: chainRows(['self', 'parent', 'root']), count: 3 })
    mockFindWithDecryption
      .mockResolvedValueOnce([company('root'), company('parent', { isActive: false })])
      .mockResolvedValueOnce([{ entity: company('kid-3') }])
    const view = await loadCompanyHierarchyView(em, SCOPE, company('self'), { page: 2, pageSize: 2 })
    expect(view.ancestors.map((ref) => ref.id)).toEqual(['root', 'parent'])
    expect(view.parent).toEqual({ id: 'parent', displayName: 'Company parent', isActive: false, updatedAt: at.toISOString() })
    expect(view.children.map((ref) => ref.id)).toEqual(['kid-3'])
    expect(view).toMatchObject({ page: 2, pageSize: 2, total: 3 })
    const [, , childWhere, childOptions] = mockFindWithDecryption.mock.calls[1]
    expect(childWhere).toMatchObject({ parentCompanyId: 'self', tenantId: 'TENANT-1', organizationId: 'ORG-1' })
    expect(childOptions).toMatchObject({ orderBy: { createdAt: 'asc', id: 'asc' }, limit: 2, offset: 2 })
    expect(count).toHaveBeenCalledTimes(1)
  })

  it('stops the ancestor path at the first company that is no longer visible', async () => {
    const { em } = makeEm({ chain: chainRows(['self', 'parent', 'gone', 'root']) })
    mockFindWithDecryption.mockResolvedValueOnce([company('parent'), company('root')])
    const view = await loadCompanyHierarchyView(em, SCOPE, company('self'), { page: 1, pageSize: 20 })
    expect(view.ancestors.map((ref) => ref.id)).toEqual(['parent'])
  })

  it('skips the children query when the requested page is past the end', async () => {
    const { em } = makeEm({ chain: chainRows(['self']), count: 1 })
    const view = await loadCompanyHierarchyView(em, SCOPE, company('self'), { page: 3, pageSize: 20 })
    expect(view).toMatchObject({ parent: null, ancestors: [], children: [], total: 1 })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })
})

describe('listDirectChildCompanyIds', () => {
  beforeEach(() => mockFindWithDecryption.mockReset())

  it('returns nothing without a tenant or with an empty organization list', async () => {
    const { em } = makeEm()
    await expect(listDirectChildCompanyIds(em, { tenantId: null, organizationIds: null }, 'p')).resolves.toEqual([])
    await expect(listDirectChildCompanyIds(em, { tenantId: 't', organizationIds: [] }, 'p')).resolves.toEqual([])
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('confines the lookup to the visible organizations and returns entity ids', async () => {
    const { em } = makeEm()
    mockFindWithDecryption.mockResolvedValue([{ entity: 'c1' }, { entity: { id: 'c2' } }, { entity: null }])
    await expect(listDirectChildCompanyIds(em, { tenantId: 't', organizationIds: ['o1', 'o2'] }, 'p')).resolves.toEqual(['c1', 'c2'])
    expect(mockFindWithDecryption.mock.calls[0][2]).toEqual({ parentCompanyId: 'p', tenantId: 't', organizationId: { $in: ['o1', 'o2'] } })
  })
})
