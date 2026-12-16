const mockAuth = jest.fn()
const mockScope = jest.fn()
const mockList = jest.fn()
const mockReportError = jest.fn()
const em = { name: 'em' }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`[internal] unexpected ${name}`)
    },
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockScope(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('../../../../lib/settingsAccounts', () => ({
  listSettingsAccountOptions: (...args: unknown[]) => mockList(...args),
}))

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PARENT_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHILD_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OUTSIDE_ORG = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ITEM = { id: '11111111-1111-4111-8111-111111111111', number: '200', description: 'Rozrachunki z odbiorcami' }

function get(query = '') {
  return new Request(`http://localhost/api/sales_invoices_gl_posting/settings/accounts${query}`)
}

beforeEach(() => {
  jest.resetAllMocks()
  mockAuth.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: PARENT_ORG })
  mockScope.mockResolvedValue({ selectedId: PARENT_ORG, filterIds: [PARENT_ORG, CHILD_ORG], allowedIds: [PARENT_ORG, CHILD_ORG], tenantId: TENANT })
  mockList.mockResolvedValue([ITEM])
})

describe('GET /api/sales_invoices_gl_posting/settings/accounts', () => {
  it('requires the settings feature, not a ledger feature', async () => {
    const { metadata } = await import('../route')
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['sales_invoices_gl_posting.settings.manage'] })
  })

  it('lists the accounts of the selected organization only, even when the caller may see its child organizations', async () => {
    const { GET } = await import('../route')
    const response = await GET(get('?search=20'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [ITEM] })
    expect(mockList).toHaveBeenCalledWith(em, { tenantId: TENANT, organizationId: PARENT_ORG }, '20', undefined)
  })

  it('follows the organization selected in the scope switcher', async () => {
    mockScope.mockResolvedValue({ selectedId: CHILD_ORG, filterIds: [PARENT_ORG, CHILD_ORG], allowedIds: [PARENT_ORG, CHILD_ORG], tenantId: TENANT })
    const { GET } = await import('../route')
    await GET(get())
    expect(mockList).toHaveBeenCalledWith(em, { tenantId: TENANT, organizationId: CHILD_ORG }, undefined, undefined)
  })

  it('forwards an explicit id filter for resolving a saved account beyond the first page', async () => {
    const { GET } = await import('../route')
    const response = await GET(get(`?id=${ITEM.id}`))
    expect(response.status).toBe(200)
    expect(mockList).toHaveBeenCalledWith(em, { tenantId: TENANT, organizationId: PARENT_ORG }, undefined, ITEM.id)
  })

  it('answers 403 for an organization outside the caller filter and 422 without an organization', async () => {
    const { GET } = await import('../route')
    mockScope.mockResolvedValueOnce({ selectedId: OUTSIDE_ORG, filterIds: [PARENT_ORG], allowedIds: [PARENT_ORG], tenantId: TENANT })
    expect((await GET(get())).status).toBe(403)
    mockAuth.mockResolvedValueOnce({ sub: 'user-1', tenantId: TENANT, orgId: null })
    mockScope.mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
    const missing = await GET(get())
    expect(missing.status).toBe(422)
    expect(await missing.json()).toMatchObject({ code: 'ORGANIZATION_REQUIRED' })
    expect(mockList).not.toHaveBeenCalled()
  })

  it('reports an unexpected failure to telemetry and answers a translated 500', async () => {
    mockList.mockRejectedValueOnce(new Error('connection reset'))
    const { GET } = await import('../route')
    const response = await GET(get())
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal server error' })
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'sales_invoices_gl_posting',
      code: 'sales_invoices_gl_posting.settings_route_failed',
      attributes: { route: 'sales_invoices_gl_posting.settings.accounts.GET', errorName: 'Error' },
    })
  })
})
