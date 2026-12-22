/** @jest-environment node */

type CapturedCrudOptions = {
  metadata: Record<string, unknown>
  orm: Record<string, unknown>
  indexer: { entityType: string }
  list: {
    schema: { safeParse: (input: unknown) => { success: boolean } }
    disableListCache?: boolean
    buildFilters: (query: Record<string, unknown>, ctx?: unknown) => Promise<Record<string, unknown>>
    transformItem: (item: Record<string, unknown>) => Record<string, unknown>
  }
  hooks?: {
    afterList?: (payload: { items: Array<Record<string, unknown>> }, ctx: unknown) => Promise<void>
  }
  actions: Record<string, {
    commandId: string
    mapInput: (args: { raw?: unknown; parsed?: Record<string, unknown>; ctx: unknown }) => Promise<unknown>
    response: (args: { result?: Record<string, unknown> }) => unknown
    status?: number
  }>
}

const capturedCrudOptions: CapturedCrudOptions[] = []

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((opts: CapturedCrudOptions) => {
    capturedCrudOptions.push(opts)
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: jest.fn(),
}))

import { CustomerCompanyLink } from '../../data/entities'
import { MAX_COMPANY_LINKS } from '../../lib/companyLinks'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const TYPE_A = '33333333-3333-4333-8333-333333333333'
const TYPE_B = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_COMPANY_ID = '66666666-6666-4666-8666-666666666666'
const LINK_A = '77777777-7777-4777-8777-777777777777'
const LINK_B = '88888888-8888-4888-8888-888888888888'

async function loadOptions(routePath: '../company-link-types/route' | '../company-links/route'): Promise<CapturedCrudOptions> {
  capturedCrudOptions.length = 0
  await jest.isolateModulesAsync(async () => {
    await import(routePath)
  })
  const options = capturedCrudOptions[0]
  if (!options) throw new Error(`[internal] makeCrudRoute was not called for ${routePath}`)
  return options
}

function makeCtx(options: { tenantId?: string | null; execute?: jest.Mock } = {}) {
  const em = { execute: options.execute ?? jest.fn(async () => []) }
  return {
    ctx: {
      auth: options.tenantId === null ? null : { sub: 'user-1', tenantId: options.tenantId ?? TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
      organizationScope: null,
      container: { resolve: (token: string) => (token === 'em' ? em : null) },
    },
    em,
  }
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
})

describe.each(['../company-link-types/route', '../company-links/route'] as const)('paging of %s', (routePath) => {
  it.each([{ pageSize: '1.5' }, { page: '1.5' }, { pageSize: '0' }, { pageSize: '101' }])('rejects %o', async (query) => {
    const options = await loadOptions(routePath)
    expect(options.list.schema.safeParse(query).success).toBe(false)
  })

  it('accepts whole numbers', async () => {
    const options = await loadOptions(routePath)
    expect(options.list.schema.safeParse({ page: '2', pageSize: '100' }).success).toBe(true)
  })
})

describe('/api/customers/company-link-types', () => {
  it('guards reads with companies.view and writes with settings.manage, with soft delete and indexing', async () => {
    const options = await loadOptions('../company-link-types/route')
    expect(options.metadata).toEqual({
      GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
      POST: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
      PUT: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
      DELETE: { requireAuth: true, requireFeatures: ['customers.settings.manage'] },
    })
    expect(options.orm).toMatchObject({ softDeleteField: 'deletedAt', orgField: 'organizationId', tenantField: 'tenantId' })
    expect(options.indexer.entityType).toBe('customers:customer_company_link_type')
    expect(options.actions.create.commandId).toBe('customers.company_link_types.create')
    expect(options.actions.update.commandId).toBe('customers.company_link_types.update')
    expect(options.actions.delete.commandId).toBe('customers.company_link_types.delete')
  })

  it('searches the name with an escaped ilike pattern', async () => {
    const options = await loadOptions('../company-link-types/route')
    await expect(options.list.buildFilters({ search: '  50%_off ' })).resolves.toEqual({ name: { $ilike: '%50\\%\\_off%' } })
    await expect(options.list.buildFilters({ search: '   ' })).resolves.toEqual({})
  })

  it('narrows the list to one organization when asked', async () => {
    const options = await loadOptions('../company-link-types/route')
    expect(options.list.schema.safeParse({ organizationId: 'not-a-uuid' }).success).toBe(false)
    await expect(options.list.buildFilters({ organizationId: ORG_ID })).resolves.toEqual({
      organization_id: { $eq: ORG_ID },
    })
  })

  it('never caches the list, because usageCount changes with relationship writes', async () => {
    const options = await loadOptions('../company-link-types/route')
    expect(options.list.disableListCache).toBe(true)
  })

  it('maps snake_case list rows to the camelCase item shape with a zero usage count', async () => {
    const options = await loadOptions('../company-link-types/route')
    expect(
      options.list.transformItem({
        id: TYPE_A,
        name: 'Franchise',
        dependency_type: 'parent_child',
        parent_label: 'Franchisor',
        child_label: 'Franchisee',
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        updated_at: '2026-12-01T10:00:00.000Z',
      }),
    ).toEqual({
      id: TYPE_A,
      name: 'Franchise',
      dependencyType: 'parent_child',
      parentLabel: 'Franchisor',
      childLabel: 'Franchisee',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      updatedAt: '2026-12-01T10:00:00.000Z',
      usageCount: 0,
    })
  })

  it('fills usageCount from active relationship counts in afterList', async () => {
    const options = await loadOptions('../company-link-types/route')
    const execute = jest.fn(async () => [{ link_type_id: TYPE_A, count: '3' }])
    const { ctx } = makeCtx({ execute })
    const items: Array<Record<string, unknown>> = [
      { id: TYPE_A.toUpperCase(), usageCount: 0 },
      { id: TYPE_B, usageCount: 0 },
    ]
    await options.hooks!.afterList!({ items }, ctx)
    expect(items.map((item) => item.usageCount)).toEqual([3, 0])
    const [sql, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toMatch(/deleted_at is null/)
    expect(params).toEqual([TENANT_ID, TYPE_A, TYPE_B])
  })

  it('skips the usage query without items or a tenant', async () => {
    const options = await loadOptions('../company-link-types/route')
    const withoutTenant = makeCtx({ tenantId: null })
    await options.hooks!.afterList!({ items: [{ id: TYPE_A }] }, withoutTenant.ctx)
    expect(withoutTenant.em.execute).not.toHaveBeenCalled()
    const empty = makeCtx()
    await options.hooks!.afterList!({ items: [] }, empty.ctx)
    expect(empty.em.execute).not.toHaveBeenCalled()
  })

  it('scopes and validates the create payload and answers 201 with the id', async () => {
    const options = await loadOptions('../company-link-types/route')
    const { ctx } = makeCtx()
    await expect(
      options.actions.create.mapInput({ raw: { name: ' Partner ', dependencyType: 'equal', parentLabel: 'x' }, ctx }),
    ).resolves.toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null })
    await expect(options.actions.create.mapInput({ raw: { name: 'Franchise', dependencyType: 'parent_child' }, ctx })).rejects.toBeDefined()
    expect(options.actions.create.status).toBe(201)
    expect(options.actions.create.response({ result: { linkTypeId: TYPE_A } })).toEqual({ id: TYPE_A })
  })

  it('reads the delete id from the body, query or url and rejects a missing one with 400', async () => {
    const options = await loadOptions('../company-link-types/route')
    const { ctx } = makeCtx()
    await expect(options.actions.delete.mapInput({ parsed: { body: { id: TYPE_A } }, ctx })).resolves.toEqual({ id: TYPE_A })
    await expect(options.actions.delete.mapInput({ parsed: { query: { id: TYPE_B } }, ctx })).resolves.toEqual({ id: TYPE_B })
    const withUrl = { ...ctx, request: new Request(`http://localhost/api/customers/company-link-types?id=${TYPE_A}`) }
    await expect(options.actions.delete.mapInput({ parsed: {}, ctx: withUrl })).resolves.toEqual({ id: TYPE_A })
    await expect(options.actions.delete.mapInput({ parsed: {}, ctx })).rejects.toMatchObject({ status: 400 })
  })
})

describe('/api/customers/company-links', () => {
  it('guards reads with companies.view and writes with companies.manage', async () => {
    const options = await loadOptions('../company-links/route')
    expect(options.metadata).toEqual({
      GET: { requireAuth: true, requireFeatures: ['customers.companies.view'] },
      POST: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
      PUT: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
      DELETE: { requireAuth: true, requireFeatures: ['customers.companies.manage'] },
    })
    expect(options.indexer.entityType).toBe('customers:customer_company_link')
    expect(options.actions.create.commandId).toBe('customers.company_links.create')
  })

  it('narrows the list to the relationships where the company is either side', async () => {
    const options = await loadOptions('../company-links/route')
    mockFindWithDecryption.mockResolvedValue([{ id: LINK_A }, { id: LINK_B }])
    const { ctx, em } = makeCtx()
    const filters = await options.list.buildFilters({ companyId: COMPANY_ID.toUpperCase(), linkTypeId: TYPE_A.toUpperCase() }, ctx)
    expect(filters).toEqual({ link_type_id: { $eq: TYPE_A }, id: { $in: [LINK_A, LINK_B] } })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em,
      expect.any(Function),
      {
        tenantId: TENANT_ID,
        deletedAt: null,
        $or: [{ sourceCompanyEntityId: COMPANY_ID }, { targetCompanyEntityId: COMPANY_ID }],
      },
      { fields: ['id'], limit: MAX_COMPANY_LINKS, orderBy: { id: 'asc' } },
      { tenantId: TENANT_ID, organizationId: null },
    )
    expect((mockFindWithDecryption.mock.calls[0][1] as { name: string }).name).toBe(CustomerCompanyLink.name)
  })

  it('intersects an explicit id with the company narrowing', async () => {
    const options = await loadOptions('../company-links/route')
    mockFindWithDecryption.mockResolvedValue([{ id: LINK_A }])
    const { ctx } = makeCtx()
    await expect(options.list.buildFilters({ companyId: COMPANY_ID, id: LINK_A }, ctx)).resolves.toEqual({ id: { $eq: LINK_A } })
    await expect(options.list.buildFilters({ companyId: COMPANY_ID, id: LINK_B }, ctx)).resolves.toEqual({
      id: { $eq: '00000000-0000-0000-0000-000000000000' },
    })
  })

  it('matches nothing for a company without relationships or a caller without a tenant', async () => {
    const options = await loadOptions('../company-links/route')
    mockFindWithDecryption.mockResolvedValue([])
    const noMatch = { id: { $eq: '00000000-0000-0000-0000-000000000000' } }
    await expect(options.list.buildFilters({ companyId: OTHER_COMPANY_ID }, makeCtx().ctx)).resolves.toEqual(noMatch)
    mockFindWithDecryption.mockClear()
    await expect(options.list.buildFilters({ companyId: OTHER_COMPANY_ID }, makeCtx({ tenantId: null }).ctx)).resolves.toEqual(noMatch)
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('validates list query ids', async () => {
    const options = await loadOptions('../company-links/route')
    expect(options.list.schema.safeParse({ companyId: 'nope' }).success).toBe(false)
    expect(options.list.schema.safeParse({ companyId: COMPANY_ID, linkTypeId: TYPE_A }).success).toBe(true)
  })

  it('maps list rows to the documented item shape', async () => {
    const options = await loadOptions('../company-links/route')
    expect(
      options.list.transformItem({
        id: LINK_A,
        link_type_id: TYPE_A,
        dependency_type: 'parent_child',
        source_company_entity_id: COMPANY_ID,
        target_company_entity_id: OTHER_COMPANY_ID,
        organization_id: ORG_ID,
        tenant_id: TENANT_ID,
        created_at: '2026-12-01T09:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      }),
    ).toEqual({
      id: LINK_A,
      linkTypeId: TYPE_A,
      dependencyType: 'parent_child',
      sourceCompanyId: COMPANY_ID,
      targetCompanyId: OTHER_COMPANY_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    })
  })

  it('scopes the create payload, passes updates through validation and requires a delete id', async () => {
    const options = await loadOptions('../company-links/route')
    const { ctx } = makeCtx()
    await expect(
      options.actions.create.mapInput({ raw: { linkTypeId: TYPE_A, sourceCompanyId: COMPANY_ID, targetCompanyId: OTHER_COMPANY_ID }, ctx }),
    ).resolves.toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, linkTypeId: TYPE_A, sourceCompanyId: COMPANY_ID, targetCompanyId: OTHER_COMPANY_ID })
    expect(options.actions.create.response({ result: { linkId: LINK_A } })).toEqual({ id: LINK_A })
    await expect(options.actions.update.mapInput({ raw: { id: LINK_A, linkTypeId: TYPE_B }, ctx })).resolves.toEqual({ id: LINK_A, linkTypeId: TYPE_B })
    await expect(options.actions.update.mapInput({ raw: { id: 'nope' }, ctx })).rejects.toBeDefined()
    await expect(options.actions.delete.mapInput({ parsed: {}, ctx })).rejects.toMatchObject({ status: 400 })
  })
})
