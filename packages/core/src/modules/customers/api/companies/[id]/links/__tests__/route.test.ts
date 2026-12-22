/** @jest-environment node */

const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsOrganizationReadAccessAllowed = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockLoadCompanyLinksView = jest.fn()
const mockEm = {}
const mockReportError = jest.fn()
const mockCanRead = jest.fn()
const mockReadRows = jest.fn()

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  resolveRouteRecordReadGuard: () => ({
    canRead: (...args: unknown[]) => mockCanRead(...args),
    readRows: (...args: unknown[]) => mockReadRows(...args),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: (token: string) => (token === 'em' ? mockEm : null) })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: (...args: unknown[]) => mockIsOrganizationReadAccessAllowed(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))

jest.mock('../../../../../lib/companyLinks', () => ({
  ...jest.requireActual('../../../../../lib/companyLinks'),
  loadCompanyLinksView: (...args: unknown[]) => mockLoadCompanyLinksView(...args),
}))

import { GET, metadata, openApi } from '../route'

const COMPANY_ID = '2408107d-0000-4000-8000-0000000000aa'
const TYPE_ID = '2408107d-0000-4000-8000-0000000000bb'
const AUTH = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }
const VIEW = {
  items: [
    {
      id: '2408107d-0000-4000-8000-0000000000cc',
      updatedAt: '2026-12-01T10:00:00.000Z',
      role: 'peer',
      label: 'Partner',
      linkType: { id: TYPE_ID, name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null },
      relatedCompany: { id: '2408107d-0000-4000-8000-0000000000dd', displayName: 'Beta', deletedAt: null },
    },
  ],
  total: 1,
  page: 1,
  pageSize: 50,
  totalPages: 1,
}

async function call(options: { id?: string; query?: string; auth?: unknown } = {}) {
  const id = options.id ?? COMPANY_ID
  const response = await GET(
    new Request(`http://localhost/api/customers/companies/${id}/links${options.query ?? ''}`),
    { params: { id }, auth: (options.auth === undefined ? AUTH : options.auth) as never },
  )
  return { status: response.status, body: await response.json() }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockResolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' })
  mockIsOrganizationReadAccessAllowed.mockReturnValue(true)
  mockFindOneWithDecryption.mockResolvedValue({ id: COMPANY_ID, organizationId: 'org-1', tenantId: 'tenant-1' })
  mockLoadCompanyLinksView.mockResolvedValue(VIEW)
  mockCanRead.mockResolvedValue(true)
  mockReadRows.mockImplementation(async (_entityId: string, rows: unknown[]) => rows)
})

describe('GET /api/customers/companies/[id]/links', () => {
  it('requires the company view feature and documents the route', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customers.companies.view'] })
    expect(openApi.methods.GET).toBeDefined()
  })

  it('returns the oriented view for a visible company with default query values', async () => {
    const result = await call()
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ ...VIEW, organizationInScope: true })
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({ id: COMPANY_ID, kind: 'company', tenantId: 'tenant-1', deletedAt: null })
    expect(mockLoadCompanyLinksView).toHaveBeenCalledWith(
      mockEm,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      COMPANY_ID,
      { page: 1, pageSize: 50, search: null, linkTypeId: null, sort: 'name-asc' },
      expect.any(Function),
    )
  })

  it.each([
    { selection: 'another organization', filterIds: ['org-2'], expected: false },
    { selection: 'all organizations', filterIds: null, expected: true },
  ])('tells whether the company is inside the selection when it is $selection', async ({ filterIds, expected }) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: filterIds?.[0] ?? null, filterIds, allowedIds: null, tenantId: 'tenant-1' })
    const { status, body } = await call()
    expect(status).toBe(200)
    expect(body.organizationInScope).toBe(expected)
  })

  it('answers 404 when record access denies the viewed company', async () => {
    mockCanRead.mockResolvedValue(false)
    const result = await call()
    expect(result.status).toBe(404)
    expect(mockCanRead).toHaveBeenCalledWith('customers:customer_entity', COMPANY_ID)
    expect(mockLoadCompanyLinksView).not.toHaveBeenCalled()
  })

  it('reads related companies through record and field access before building the view', async () => {
    await call()
    const readCompanies = mockLoadCompanyLinksView.mock.calls[0][4] as (rows: Array<{ id: string }>) => Promise<unknown>
    const related = [{ id: 'company-a' }, { id: 'company-b' }]
    mockReadRows.mockResolvedValueOnce([related[1]])
    await expect(readCompanies(related)).resolves.toEqual([related[1]])
    expect(mockReadRows).toHaveBeenCalledWith('customers:customer_entity', related)
  })

  it('passes search, type filter, sort and paging through, lowercasing ids', async () => {
    await call({ id: COMPANY_ID.toUpperCase(), query: `?page=2&pageSize=10&search=%20acme%20&linkTypeId=${TYPE_ID.toUpperCase()}&sort=name-desc` })
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toMatchObject({ id: COMPANY_ID })
    expect(mockLoadCompanyLinksView.mock.calls[0][3]).toEqual({ page: 2, pageSize: 10, search: 'acme', linkTypeId: TYPE_ID, sort: 'name-desc' })
  })

  it.each(['?pageSize=101', '?page=0', '?page=1.5', '?pageSize=1.5', '?sort=newest', '?linkTypeId=nope'])('rejects an invalid query %s with 400', async (query) => {
    expect((await call({ query })).status).toBe(400)
    expect(mockLoadCompanyLinksView).not.toHaveBeenCalled()
  })

  it('rejects a malformed id with 400', async () => {
    expect((await call({ id: 'not-a-uuid' })).status).toBe(400)
  })

  it('rejects a caller without a tenant with 401', async () => {
    expect((await call({ auth: null })).status).toBe(401)
  })

  it('answers 404 for a missing company', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)
    expect((await call()).status).toBe(404)
  })

  it('answers the same 404 for a company in an organization outside the caller scope', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: COMPANY_ID, organizationId: 'org-foreign', tenantId: 'tenant-1' })
    mockIsOrganizationReadAccessAllowed.mockReturnValue(false)
    const result = await call()
    expect(result.status).toBe(404)
    expect(mockLoadCompanyLinksView).not.toHaveBeenCalled()
  })

  it('hides unexpected failures behind a translated 500', async () => {
    mockLoadCompanyLinksView.mockRejectedValue(new Error('db down'))
    const result = await call()
    expect(result.status).toBe(500)
    expect(result.body).toEqual({ error: 'Failed to load the company relationships.' })
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customers',
      code: 'customers.company_links_load_failed',
    })
  })
})
