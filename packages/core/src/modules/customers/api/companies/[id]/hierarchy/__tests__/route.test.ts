/** @jest-environment node */

const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsOrganizationReadAccessAllowed = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockLoadCompanyHierarchyView = jest.fn()
const mockEm = {}
const mockReportError = jest.fn()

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

jest.mock('../../../../../lib/companyHierarchy', () => ({
  ...jest.requireActual('../../../../../lib/companyHierarchy'),
  loadCompanyHierarchyView: (...args: unknown[]) => mockLoadCompanyHierarchyView(...args),
}))

import { GET, metadata, openApi } from '../route'

const COMPANY_ID = '2408107d-0000-4000-8000-0000000000aa'
const AUTH = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }

async function call(options: { id?: string; query?: string; auth?: unknown } = {}) {
  const id = options.id ?? COMPANY_ID
  const response = await GET(
    new Request(`http://localhost/api/customers/companies/${id}/hierarchy${options.query ?? ''}`),
    { params: { id }, auth: (options.auth === undefined ? AUTH : options.auth) as never },
  )
  return { status: response.status, body: await response.json() }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockResolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' })
  mockIsOrganizationReadAccessAllowed.mockReturnValue(true)
  mockFindOneWithDecryption.mockResolvedValue({ id: COMPANY_ID, organizationId: 'org-1', tenantId: 'tenant-1' })
  mockLoadCompanyHierarchyView.mockResolvedValue({ parent: null, ancestors: [], children: [], page: 1, pageSize: 20, total: 0 })
})

describe('GET /api/customers/companies/[id]/hierarchy', () => {
  it('requires the company view feature and documents the route', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customers.companies.view'] })
    expect(openApi.methods.GET).toBeDefined()
  })

  it('returns the hierarchy view for a visible company with default paging', async () => {
    const result = await call()
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ parent: null, ancestors: [], children: [], page: 1, pageSize: 20, total: 0 })
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({ id: COMPANY_ID, kind: 'company', tenantId: 'tenant-1', deletedAt: null })
    expect(mockLoadCompanyHierarchyView).toHaveBeenCalledWith(
      mockEm,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      expect.objectContaining({ id: COMPANY_ID }),
      { page: 1, pageSize: 20 },
    )
  })

  it('passes explicit paging through', async () => {
    await call({ query: '?page=3&pageSize=50' })
    expect(mockLoadCompanyHierarchyView.mock.calls[0][3]).toEqual({ page: 3, pageSize: 50 })
  })

  it.each(['?pageSize=101', '?page=0', '?pageSize=abc'])('rejects invalid paging %s with 400', async (query) => {
    expect((await call({ query })).status).toBe(400)
    expect(mockLoadCompanyHierarchyView).not.toHaveBeenCalled()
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
    expect(mockLoadCompanyHierarchyView).not.toHaveBeenCalled()
  })

  it('hides unexpected failures behind a translated 500', async () => {
    mockLoadCompanyHierarchyView.mockRejectedValue(new Error('db down'))
    const result = await call()
    expect(result.status).toBe(500)
    expect(result.body).toEqual({ error: 'Failed to load the company hierarchy.' })
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customers',
      code: 'customers.company_hierarchy_load_failed',
    })
  })
})
