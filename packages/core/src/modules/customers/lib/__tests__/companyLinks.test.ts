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

import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  COMPANY_LINK_CYCLE_GUARD_HOPS,
  COMPANY_LINK_READ_BATCH_SIZE,
  MAX_COMPANY_LINKS,
  assertCompanyLinkInvariants,
  canonicalizeCompanyLinkPair,
  companyLinkError,
  countActiveLinksByType,
  loadCompanyLinksView,
  lockCompanyLinkTypes,
  lockCompanyRows,
  mapCompanyLinkWriteError,
  normalizeCompanyLinkTypeName,
  resolveCompanyLinkOrientation,
  seedDefaultCompanyLinkTypes,
  wouldCreateCompanyLinkCycle,
  type CompanyLinkTypeLabels,
} from '../companyLinks'
import {
  CustomerCompanyLink,
  CustomerCompanyLinkType,
  CustomerEntity,
  type CustomerCompanyLinkDependencyType,
} from '../../data/entities'

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const LOWER_ID = '1aaaaaaa-0000-4000-8000-000000000001'
const HIGHER_ID = 'bbbbbbbb-0000-4000-8000-000000000002'

async function captureError(promise: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise
  } catch (error) {
    if (isCrudHttpError(error)) return { status: error.status, body: error.body as Record<string, unknown> }
    throw error
  }
  throw new Error('expected the promise to reject')
}

function makeType(dependencyType: CustomerCompanyLinkDependencyType, overrides: Partial<CustomerCompanyLinkType> = {}): CustomerCompanyLinkType {
  return {
    id: 'type-1',
    tenantId: SCOPE.tenantId,
    organizationId: SCOPE.organizationId,
    name: dependencyType === 'equal' ? 'Partner' : 'Franchise',
    normalizedName: dependencyType === 'equal' ? 'partner' : 'franchise',
    dependencyType,
    parentLabel: dependencyType === 'equal' ? null : 'Franchisor',
    childLabel: dependencyType === 'equal' ? null : 'Franchisee',
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  } as CustomerCompanyLinkType
}

describe('companyLinkError', () => {
  it('returns a translated body with a stable code and the mapped status', async () => {
    const error = await companyLinkError('company_link_self')
    expect(error.status).toBe(409)
    expect(error.body).toEqual({ error: 'A company cannot be related to itself.', code: 'company_link_self' })
  })

  it('merges extra fields and interpolates params', async () => {
    const error = await companyLinkError('company_link_type_in_use', { count: 3 }, { count: 3 })
    expect(error.status).toBe(409)
    expect(error.body).toEqual({
      error: 'This relationship type is in use (relationships: 3). Remove them first.',
      code: 'company_link_type_in_use',
      count: 3,
    })
  })

  it.each([
    ['company_link_type_not_found', 404],
    ['company_link_company_not_found', 404],
    ['company_link_not_found', 404],
    ['company_link_type_labels_required', 400],
    ['company_link_direction_required', 400],
    ['company_link_pair_changed', 400],
    ['company_link_replay_conflict', 409],
    ['company_link_cardinality_limit', 409],
  ] as const)('maps %s to HTTP %i', async (code, status) => {
    const error = await companyLinkError(code)
    expect(error.status).toBe(status)
    expect((error.body as Record<string, unknown>).code).toBe(code)
  })
})

describe('lockCompanyLinkTypes', () => {
  it('locks the types with one statement in id order and re-reads them from the database', async () => {
    mockFindWithDecryption.mockReset()
    mockFindWithDecryption.mockResolvedValue([{ id: LOWER_ID }, { id: HIGHER_ID }])
    const locked = await lockCompanyLinkTypes({} as EntityManager, SCOPE, [HIGHER_ID, LOWER_ID.toUpperCase(), LOWER_ID])
    expect(Array.from(locked.keys())).toEqual([LOWER_ID, HIGHER_ID])
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    const [, entity, where, options] = mockFindWithDecryption.mock.calls[0]
    expect(entity).toBe(CustomerCompanyLinkType)
    expect(where).toEqual({ id: { $in: [LOWER_ID, HIGHER_ID] }, tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId })
    expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } })
  })
})

describe('lockCompanyRows', () => {
  function makeLockEm(found: string[]) {
    const statements: Array<{ sql: string; parameters: readonly unknown[] }> = []
    const database = new Kysely<unknown>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => ({
          ...new DummyDriver(),
          init: async () => undefined,
          acquireConnection: async () => ({
            executeQuery: async (query) => {
              statements.push({ sql: query.sql, parameters: query.parameters })
              return { rows: found.map((id) => ({ id })) as never[] }
            },
            streamQuery: () => { throw new Error('[internal] streaming is not supported') },
          }),
          releaseConnection: async () => undefined,
        }) as unknown as DummyDriver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    return { em: { getKysely: () => database } as unknown as EntityManager, statements }
  }

  it('locks the live company rows with one statement in id order and leaves their keys shareable', async () => {
    const { em, statements } = makeLockEm([LOWER_ID, HIGHER_ID])
    const locked = await lockCompanyRows(em, SCOPE, [HIGHER_ID, LOWER_ID.toUpperCase(), LOWER_ID])
    expect(Array.from(locked)).toEqual([LOWER_ID, HIGHER_ID])
    expect(statements).toHaveLength(1)
    expect(statements[0].sql).toMatch(/"deleted_at" is null.* order by "id" for no key update$/)
    expect(statements[0].parameters).toEqual([LOWER_ID, HIGHER_ID, 'company', SCOPE.tenantId, SCOPE.organizationId])
  })

  it('leaves out companies that are missing or deleted', async () => {
    const { em } = makeLockEm([LOWER_ID])
    expect(Array.from(await lockCompanyRows(em, SCOPE, [LOWER_ID, HIGHER_ID]))).toEqual([LOWER_ID])
  })
})

describe('normalizeCompanyLinkTypeName', () => {
  it('trims and lowercases the name', () => {
    expect(normalizeCompanyLinkTypeName('  Strategic PARTNER ')).toBe('strategic partner')
  })
})

describe('canonicalizeCompanyLinkPair', () => {
  it('stores equal pairs with the lower id first, lowercased', () => {
    expect(canonicalizeCompanyLinkPair('equal', HIGHER_ID.toUpperCase(), LOWER_ID.toUpperCase())).toEqual({
      sourceCompanyId: LOWER_ID,
      targetCompanyId: HIGHER_ID,
    })
    expect(canonicalizeCompanyLinkPair('equal', LOWER_ID, HIGHER_ID)).toEqual({
      sourceCompanyId: LOWER_ID,
      targetCompanyId: HIGHER_ID,
    })
  })

  it('keeps the caller order for parent_child pairs and only lowercases', () => {
    expect(canonicalizeCompanyLinkPair('parent_child', HIGHER_ID.toUpperCase(), LOWER_ID)).toEqual({
      sourceCompanyId: HIGHER_ID,
      targetCompanyId: LOWER_ID,
    })
  })
})

describe('resolveCompanyLinkOrientation', () => {
  const link = { sourceCompanyEntityId: LOWER_ID, targetCompanyEntityId: HIGHER_ID }
  const parentChild: CompanyLinkTypeLabels = {
    name: 'Franchise',
    dependencyType: 'parent_child',
    parentLabel: 'Franchisor',
    childLabel: 'Franchisee',
  }

  it('shows the child to the parent (source) side with the child label', () => {
    expect(resolveCompanyLinkOrientation(link, LOWER_ID, parentChild)).toEqual({
      role: 'child',
      label: 'Franchisee',
      relatedCompanyId: HIGHER_ID,
    })
  })

  it('shows the parent to the child (target) side with the parent label, matching ids case-insensitively', () => {
    expect(resolveCompanyLinkOrientation(link, HIGHER_ID.toUpperCase(), parentChild)).toEqual({
      role: 'parent',
      label: 'Franchisor',
      relatedCompanyId: LOWER_ID,
    })
  })

  it('falls back to the type name when a side label is missing', () => {
    const unlabeled = { ...parentChild, parentLabel: null, childLabel: '' }
    expect(resolveCompanyLinkOrientation(link, LOWER_ID, unlabeled)).toMatchObject({ role: 'child', label: 'Franchise' })
    expect(resolveCompanyLinkOrientation(link, HIGHER_ID, unlabeled)).toMatchObject({ role: 'parent', label: 'Franchise' })
  })

  it('makes both sides of an equal link peers labelled with the type name', () => {
    const equal: CompanyLinkTypeLabels = { name: 'Partner', dependencyType: 'equal' }
    expect(resolveCompanyLinkOrientation(link, LOWER_ID, equal)).toEqual({ role: 'peer', label: 'Partner', relatedCompanyId: HIGHER_ID })
    expect(resolveCompanyLinkOrientation(link, HIGHER_ID, equal)).toEqual({ role: 'peer', label: 'Partner', relatedCompanyId: LOWER_ID })
  })
})

describe('mapCompanyLinkWriteError', () => {
  it.each([
    ['customer_company_links_single_parent_uq', 'company_link_parent_exists'],
    ['customer_company_links_pair_uq', 'company_link_duplicate'],
    ['customer_company_link_types_name_uq', 'company_link_type_duplicate_name'],
  ])('maps a unique violation on %s to %s', async (constraint, code) => {
    const mapped = await mapCompanyLinkWriteError(Object.assign(new Error('duplicate key'), { code: '23505', constraint }))
    expect(isCrudHttpError(mapped)).toBe(true)
    expect(mapped).toMatchObject({ status: 409, body: { code } })
  })

  it('reads the constraint from the driver message and through a wrapper', async () => {
    const driverError = new Error('duplicate key value violates unique constraint "customer_company_links_pair_uq"')
    const mapped = await mapCompanyLinkWriteError({ name: 'DriverException', previous: driverError })
    expect(mapped).toMatchObject({ status: 409, body: { code: 'company_link_duplicate' } })
  })

  it('passes through other unique violations and unrelated errors untouched', async () => {
    const otherUnique = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'some_other_uq' })
    const unrelated = new Error('boom')
    await expect(mapCompanyLinkWriteError(otherUnique)).resolves.toBe(otherUnique)
    await expect(mapCompanyLinkWriteError(unrelated)).resolves.toBe(unrelated)
  })
})

type InvariantEmOptions = {
  duplicates?: number
  activeLinks?: Record<string, number>
  cycleRow?: { reaches_child: boolean | null; max_depth: number | string | null }
}

function makeInvariantEm(options: InvariantEmOptions = {}) {
  const count = jest.fn(async (_ctor: unknown, _where: Record<string, unknown>) => options.duplicates ?? 0)
  const execute = jest.fn(async (sql: string, _params: unknown[]): Promise<unknown[]> =>
    sql.includes('as company_id')
      ? Object.entries(options.activeLinks ?? {}).map(([companyId, links]) => ({ company_id: companyId, count: String(links) }))
      : [options.cycleRow ?? { reaches_child: null, max_depth: null }],
  )
  return { em: { count, execute } as unknown as EntityManager, count, execute }
}

describe('assertCompanyLinkInvariants', () => {
  beforeEach(() => {
    mockFindOneWithDecryption.mockReset()
    mockFindOneWithDecryption.mockResolvedValue(null)
  })

  const baseInput = (type: CustomerCompanyLinkType, overrides: Record<string, unknown> = {}) => ({
    scope: SCOPE,
    type,
    sourceCompanyId: LOWER_ID,
    targetCompanyId: HIGHER_ID,
    checkCardinality: true,
    ...overrides,
  })

  it('rejects a self relation before touching the database', async () => {
    const { em, count } = makeInvariantEm()
    const error = await captureError(assertCompanyLinkInvariants(em, baseInput(makeType('equal'), { targetCompanyId: LOWER_ID })))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_self' } })
    expect(count).not.toHaveBeenCalled()
  })

  it('rejects a duplicate pair of the same type', async () => {
    const { em, count } = makeInvariantEm({ duplicates: 1 })
    const error = await captureError(assertCompanyLinkInvariants(em, baseInput(makeType('equal'))))
    expect(error.body.code).toBe('company_link_duplicate')
    expect(count.mock.calls[0][0]).toBe(CustomerCompanyLink)
    expect(count.mock.calls[0][1]).toMatchObject({
      linkTypeId: 'type-1',
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      deletedAt: null,
      sourceCompanyEntityId: LOWER_ID,
      targetCompanyEntityId: HIGHER_ID,
    })
  })

  it('excludes the row being updated from the duplicate check', async () => {
    const { em, count } = makeInvariantEm()
    await assertCompanyLinkInvariants(em, baseInput(makeType('equal'), { excludeLinkId: 'link-9', checkCardinality: false }))
    expect(count.mock.calls[0][1]).toMatchObject({ id: { $ne: 'link-9' } })
  })

  it('rejects a second parent without naming the existing one', async () => {
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, ctor: unknown) => {
      if (ctor === CustomerCompanyLink) return { id: 'link-1', sourceCompanyEntityId: 'existing-parent', targetCompanyEntityId: HIGHER_ID }
      return null
    })
    const { em, execute } = makeInvariantEm()
    const error = await captureError(assertCompanyLinkInvariants(em, baseInput(makeType('parent_child'))))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_parent_exists' } })
    expect(error.body).not.toHaveProperty('existingParent')
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toMatchObject({ targetCompanyEntityId: HIGHER_ID, deletedAt: null })
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects a link that would close a cycle', async () => {
    const { em, execute } = makeInvariantEm({ cycleRow: { reaches_child: true, max_depth: 3 } })
    const error = await captureError(assertCompanyLinkInvariants(em, baseInput(makeType('parent_child'))))
    expect(error.body.code).toBe('company_link_cycle')
    const params = (execute.mock.calls[0] as unknown[])[1] as unknown[]
    expect(params[0]).toBe(LOWER_ID)
    expect(params[params.length - 1]).toBe(HIGHER_ID)
  })

  it('skips the single-parent and cycle checks for equal types', async () => {
    const { em, execute } = makeInvariantEm()
    await assertCompanyLinkInvariants(em, baseInput(makeType('equal'), { checkCardinality: false }))
    expect(execute).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it.each([LOWER_ID, HIGHER_ID])('rejects when company %s already holds the maximum number of links', async (fullCompany) => {
    const { em } = makeInvariantEm({ activeLinks: { [fullCompany]: MAX_COMPANY_LINKS } })
    const error = await captureError(assertCompanyLinkInvariants(em, baseInput(makeType('equal'))))
    expect(error).toMatchObject({
      status: 409,
      body: { code: 'company_link_cardinality_limit', limit: MAX_COMPANY_LINKS, error: `A company can have at most ${MAX_COMPANY_LINKS} relationships.` },
    })
  })

  it('accepts a company one below the cap and skips the cap when told to', async () => {
    const below = makeInvariantEm({ activeLinks: { [LOWER_ID]: MAX_COMPANY_LINKS - 1 } })
    await expect(assertCompanyLinkInvariants(below.em, baseInput(makeType('equal')))).resolves.toBeUndefined()
    const full = makeInvariantEm({ activeLinks: { [LOWER_ID]: MAX_COMPANY_LINKS } })
    await expect(assertCompanyLinkInvariants(full.em, baseInput(makeType('equal'), { checkCardinality: false }))).resolves.toBeUndefined()
    expect(full.count).toHaveBeenCalledTimes(1)
  })
})

describe('wouldCreateCompanyLinkCycle', () => {
  it('fails closed when the walk reaches the hop guard', async () => {
    const { em } = makeInvariantEm({ cycleRow: { reaches_child: false, max_depth: String(COMPANY_LINK_CYCLE_GUARD_HOPS) } })
    await expect(wouldCreateCompanyLinkCycle(em, SCOPE, { linkTypeId: 'type-1', parentId: 'a', childId: 'b' })).resolves.toBe(true)
  })

  it('reports no cycle for a short chain without the child', async () => {
    const { em, execute } = makeInvariantEm({ cycleRow: { reaches_child: false, max_depth: 2 } })
    await expect(wouldCreateCompanyLinkCycle(em, SCOPE, { linkTypeId: 'type-1', parentId: 'a', childId: 'b', excludeLinkId: 'link-1' })).resolves.toBe(false)
    const params = (execute.mock.calls[0] as unknown[])[1] as unknown[]
    expect(params).toContain('link-1')
  })
})

describe('countActiveLinksByType', () => {
  it('returns an empty map without querying when no ids are given', async () => {
    const { em, execute } = makeInvariantEm()
    await expect(countActiveLinksByType(em, 'tenant-1', null, [])).resolves.toEqual(new Map())
    expect(execute).not.toHaveBeenCalled()
  })

  it('groups counts by lowercased type id', async () => {
    const execute = jest.fn(async () => [{ link_type_id: 'TYPE-A', count: '4' }])
    const em = { execute } as unknown as EntityManager
    const counts = await countActiveLinksByType(em, 'tenant-1', null, ['TYPE-A', 'type-a', 'type-b'])
    expect(counts).toEqual(new Map([['type-a', 4]]))
    expect((execute.mock.calls[0] as unknown[])[1]).toEqual(['tenant-1', 'type-a', 'type-b'])
  })

  it('restricts the count to the caller organizations', async () => {
    const execute = jest.fn(async () => [])
    const em = { execute } as unknown as EntityManager
    await countActiveLinksByType(em, 'tenant-1', ['org-1', 'org-2'], ['type-a'])
    const [sql, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toContain('organization_id in (?, ?)')
    expect(params).toEqual(['tenant-1', 'type-a', 'org-1', 'org-2'])
  })

  it('returns no counts for a caller without visible organizations', async () => {
    const execute = jest.fn(async () => [])
    const em = { execute } as unknown as EntityManager
    await expect(countActiveLinksByType(em, 'tenant-1', [], ['type-a'])).resolves.toEqual(new Map())
    expect(execute).not.toHaveBeenCalled()
  })
})

type FakeLink = { id: string; linkTypeId: string; sourceCompanyEntityId: string; targetCompanyEntityId: string; updatedAt: Date }

const VIEWED_ID = 'company-self'

function setupLinksView(options: { links: FakeLink[]; companies: Array<{ id: string; displayName: string }>; types: CustomerCompanyLinkType[] }) {
  mockFindWithDecryption.mockReset()
  mockFindWithDecryption.mockImplementation(async (_em: unknown, ctor: unknown, where: Record<string, unknown>, findOptions?: { limit?: number }) => {
    if (ctor === CustomerCompanyLink) {
      const after = (where.id as { $gt?: string } | undefined)?.$gt ?? null
      return options.links
        .filter((link) => !where.linkTypeId || link.linkTypeId === where.linkTypeId)
        .filter((link) => link.sourceCompanyEntityId === VIEWED_ID || link.targetCompanyEntityId === VIEWED_ID)
        .filter((link) => after === null || link.id > after)
        .sort((left, right) => left.id.localeCompare(right.id))
        .slice(0, findOptions?.limit ?? Number.MAX_SAFE_INTEGER)
    }
    if (ctor === CustomerEntity) {
      const ids = new Set((where.id as { $in: string[] }).$in)
      return options.companies.filter((company) => ids.has(company.id))
    }
    if (ctor === CustomerCompanyLinkType) {
      const ids = new Set((where.id as { $in: string[] }).$in)
      return options.types.filter((type) => ids.has(type.id))
    }
    return []
  })
}

function linkCalls() {
  return mockFindWithDecryption.mock.calls.filter((call) => call[1] === CustomerCompanyLink)
}

describe('loadCompanyLinksView', () => {
  const em = {} as EntityManager
  const updatedAt = new Date('2026-12-01T10:00:00.000Z')
  const partner = makeType('equal', { id: 'type-partner', name: 'Partner' })
  const franchise = makeType('parent_child', { id: 'type-franchise', name: 'Franchise' })
  const defaultQuery = { page: 1, pageSize: 50, sort: 'name-asc' as const }

  it('orients each row from the viewed company and shapes the item', async () => {
    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-partner', sourceCompanyEntityId: 'company-a', targetCompanyEntityId: VIEWED_ID, updatedAt },
      ],
      companies: [{ id: 'company-a', displayName: 'Alpha' }],
      types: [partner],
    })
    const view = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, defaultQuery)
    const companyCalls = mockFindWithDecryption.mock.calls.filter((call) => call[1] === CustomerEntity)
    expect(companyCalls).toHaveLength(1)
    expect(companyCalls[0][3]).toEqual({ fields: ['id', 'displayName', 'tenantId', 'organizationId'] })
    expect(view).toEqual({
      items: [
        {
          id: 'link-1',
          updatedAt: updatedAt.toISOString(),
          role: 'peer',
          label: 'Partner',
          linkType: { id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null },
          relatedCompany: { id: 'company-a', displayName: 'Alpha', deletedAt: null },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })
    expect(linkCalls()[0][2]).toMatchObject({
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      deletedAt: null,
      $or: [{ sourceCompanyEntityId: VIEWED_ID }, { targetCompanyEntityId: VIEWED_ID }],
    })
  })

  it('leaves out relationships to companies the readable filter drops, before counting', async () => {
    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-a', updatedAt },
        { id: 'link-2', linkTypeId: 'type-partner', sourceCompanyEntityId: 'company-b', targetCompanyEntityId: VIEWED_ID, updatedAt },
      ],
      companies: [
        { id: 'company-a', displayName: 'Alpha' },
        { id: 'company-b', displayName: 'Beta' },
      ],
      types: [partner],
    })
    const filterReadable = jest.fn(async (companies: Array<{ id: string }>) => companies.filter((company) => company.id !== 'company-a'))
    const view = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, defaultQuery, filterReadable as never)
    expect(view.items.map((item) => item.relatedCompany.id)).toEqual(['company-b'])
    expect(view.total).toBe(1)
    expect(filterReadable).toHaveBeenCalledTimes(1)
  })

  it('searches and returns only the names field access leaves visible', async () => {
    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-a', updatedAt },
        { id: 'link-2', linkTypeId: 'type-partner', sourceCompanyEntityId: 'company-b', targetCompanyEntityId: VIEWED_ID, updatedAt },
      ],
      companies: [
        { id: 'company-a', displayName: 'Alpha' },
        { id: 'company-b', displayName: 'Beta' },
      ],
      types: [partner],
    })
    const readCompanies = async (companies: Array<{ id: string; displayName?: string | null; organizationId: string }>) =>
      companies.map(({ displayName, ...company }) => (company.id === 'company-a' ? company : { ...company, displayName }))
    const all = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, defaultQuery, readCompanies)
    expect(all.items.map((item) => item.relatedCompany.displayName)).toEqual(['', 'Beta'])
    const search = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, { ...defaultQuery, search: 'alpha' }, readCompanies)
    expect(search.total).toBe(0)
  })

  it('sorts by related name in the requested direction, then type name, and searches case-insensitively', async () => {
    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-b', updatedAt },
        { id: 'link-2', linkTypeId: 'type-partner', sourceCompanyEntityId: 'company-a', targetCompanyEntityId: VIEWED_ID, updatedAt },
        { id: 'link-3', linkTypeId: 'type-partner', sourceCompanyEntityId: 'company-c', targetCompanyEntityId: VIEWED_ID, updatedAt },
        { id: 'link-4', linkTypeId: 'type-franchise', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-c', updatedAt },
      ],
      companies: [
        { id: 'company-a', displayName: 'alpha Corp' },
        { id: 'company-b', displayName: 'Beta Corp' },
        { id: 'company-c', displayName: 'Gamma Ltd' },
      ],
      types: [partner, franchise],
    })
    const ascending = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, defaultQuery)
    expect(ascending.items.map((item) => item.relatedCompany.displayName)).toEqual(['alpha Corp', 'Beta Corp', 'Gamma Ltd', 'Gamma Ltd'])
    expect(ascending.items.map((item) => item.linkType.name)).toEqual(['Partner', 'Partner', 'Franchise', 'Partner'])
    expect(ascending.items[2]).toMatchObject({ role: 'child', label: 'Franchisee' })
    const descending = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, { ...defaultQuery, sort: 'name-desc' })
    expect(descending.items.map((item) => item.relatedCompany.displayName)).toEqual(['Gamma Ltd', 'Gamma Ltd', 'Beta Corp', 'alpha Corp'])
    expect(descending.items.map((item) => item.linkType.name)).toEqual(['Franchise', 'Partner', 'Partner', 'Partner'])
    const searched = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, { ...defaultQuery, search: '  CORP ' })
    expect(searched.items.map((item) => item.relatedCompany.displayName)).toEqual(['alpha Corp', 'Beta Corp'])
    expect(searched.total).toBe(2)
  })

  it('applies the type filter in the query and drops rows whose type or related company is not visible', async () => {
    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-a', updatedAt },
        { id: 'link-2', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-hidden', updatedAt },
        { id: 'link-3', linkTypeId: 'type-franchise', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-b', updatedAt },
      ],
      companies: [
        { id: 'company-a', displayName: 'Alpha' },
        { id: 'company-b', displayName: 'Beta' },
      ],
      types: [partner, franchise],
    })
    const filtered = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, { ...defaultQuery, linkTypeId: 'type-partner' })
    expect(linkCalls()[0][2]).toMatchObject({ linkTypeId: 'type-partner' })
    expect(filtered.items.map((item) => item.id)).toEqual(['link-1'])
    expect(filtered.total).toBe(1)

    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-gone', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-a', updatedAt },
      ],
      companies: [{ id: 'company-a', displayName: 'Alpha' }],
      types: [],
    })
    await expect(loadCompanyLinksView(em, SCOPE, VIEWED_ID, defaultQuery)).resolves.toMatchObject({ items: [], total: 0, totalPages: 1 })
  })

  it('reads a candidate set larger than one batch completely and pages it in memory', async () => {
    const total = COMPANY_LINK_READ_BATCH_SIZE * 2 + 101
    const links: FakeLink[] = []
    const companies: Array<{ id: string; displayName: string }> = []
    for (let index = 0; index < total; index += 1) {
      const suffix = String(index).padStart(4, '0')
      links.push({ id: `link-${suffix}`, linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: `company-${suffix}`, updatedAt })
      companies.push({ id: `company-${suffix}`, displayName: `Company ${suffix}` })
    }
    setupLinksView({ links, companies, types: [partner] })
    const view = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, { page: 7, pageSize: 100, sort: 'name-asc' })
    expect(linkCalls()).toHaveLength(3)
    expect(linkCalls().map((call) => (call[2] as { id?: { $gt: string } }).id?.$gt ?? null)).toEqual([
      null,
      `link-${String(COMPANY_LINK_READ_BATCH_SIZE - 1).padStart(4, '0')}`,
      `link-${String(COMPANY_LINK_READ_BATCH_SIZE * 2 - 1).padStart(4, '0')}`,
    ])
    expect(linkCalls().every((call) => (call[3] as { limit: number }).limit === COMPANY_LINK_READ_BATCH_SIZE)).toBe(true)
    expect(view.total).toBe(total)
    expect(view.totalPages).toBe(7)
    expect(view.page).toBe(7)
    expect(view.items).toHaveLength(1)
    expect(view.items[0].relatedCompany.displayName).toBe(`Company ${String(total - 1).padStart(4, '0')}`)
  })

  it('takes one extra empty batch when the set is an exact multiple of the batch size', async () => {
    const links: FakeLink[] = []
    const companies: Array<{ id: string; displayName: string }> = []
    for (let index = 0; index < COMPANY_LINK_READ_BATCH_SIZE; index += 1) {
      const suffix = String(index).padStart(4, '0')
      links.push({ id: `link-${suffix}`, linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: `company-${suffix}`, updatedAt })
      companies.push({ id: `company-${suffix}`, displayName: `Company ${suffix}` })
    }
    setupLinksView({ links, companies, types: [partner] })
    const view = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, defaultQuery)
    expect(linkCalls()).toHaveLength(2)
    expect(view.total).toBe(COMPANY_LINK_READ_BATCH_SIZE)
  })

  it('clamps an out-of-range page to the last page and reports one page for an empty set', async () => {
    setupLinksView({
      links: [
        { id: 'link-1', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-a', updatedAt },
        { id: 'link-2', linkTypeId: 'type-partner', sourceCompanyEntityId: VIEWED_ID, targetCompanyEntityId: 'company-b', updatedAt },
      ],
      companies: [
        { id: 'company-a', displayName: 'Alpha' },
        { id: 'company-b', displayName: 'Beta' },
      ],
      types: [partner],
    })
    const clamped = await loadCompanyLinksView(em, SCOPE, VIEWED_ID, { page: 9, pageSize: 1, sort: 'name-asc' })
    expect(clamped).toMatchObject({ page: 2, totalPages: 2, total: 2 })
    expect(clamped.items.map((item) => item.relatedCompany.displayName)).toEqual(['Beta'])

    setupLinksView({ links: [], companies: [], types: [] })
    await expect(loadCompanyLinksView(em, SCOPE, VIEWED_ID, { page: 3, pageSize: 10, sort: 'name-asc' })).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 10,
      totalPages: 1,
    })
    expect(mockFindWithDecryption.mock.calls.filter((call) => call[1] === CustomerCompanyLinkType)).toHaveLength(0)
  })
})

describe('seedDefaultCompanyLinkTypes', () => {
  function makeSeedEm(existing: number) {
    const persisted: Array<Record<string, unknown>> = []
    const em = {
      count: jest.fn(async () => existing),
      create: jest.fn((_ctor: unknown, values: Record<string, unknown>) => ({ ...values })),
      persist: jest.fn((row: Record<string, unknown>) => {
        persisted.push(row)
      }),
      flush: jest.fn(async () => undefined),
    }
    return { em, persisted }
  }

  it('creates only the equal "Partner" type', async () => {
    const { em, persisted } = makeSeedEm(0)
    await expect(seedDefaultCompanyLinkTypes(em as unknown as EntityManager, SCOPE)).resolves.toBe(1)
    expect(em.create).toHaveBeenCalledWith(CustomerCompanyLinkType, expect.anything())
    expect(persisted).toEqual([
      {
        tenantId: SCOPE.tenantId,
        organizationId: SCOPE.organizationId,
        name: 'Partner',
        normalizedName: 'partner',
        dependencyType: 'equal',
        parentLabel: null,
        childLabel: null,
      },
    ])
    expect(persisted.some((row) => row.dependencyType === 'parent_child')).toBe(false)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('leaves an organization alone once it has had any relationship type, deleted ones included', async () => {
    const { em, persisted } = makeSeedEm(1)
    await expect(seedDefaultCompanyLinkTypes(em as unknown as EntityManager, SCOPE)).resolves.toBe(0)
    expect(persisted).toEqual([])
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.count).toHaveBeenCalledWith(CustomerCompanyLinkType, {
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
    })
  })
})
