const mockSettingsGet = jest.fn()
const mockSettingsPut = jest.fn()
const mockAccountsGet = jest.fn()

jest.mock('../../settings/route', () => ({
  GET: (req: Request) => mockSettingsGet(req),
  PUT: (req: Request) => mockSettingsPut(req),
  openApi: { tag: 'Sales Invoice GL Posting', summary: 'Settings', methods: { GET: { summary: 'Read' }, PUT: { summary: 'Save' } } },
}))

jest.mock('../../settings/accounts/route', () => ({
  GET: (req: Request) => mockAccountsGet(req),
  openApi: { tag: 'Sales Invoice GL Posting', summary: 'Accounts', methods: { GET: { summary: 'List' } } },
}))

beforeEach(() => {
  jest.resetAllMocks()
  mockSettingsGet.mockImplementation(async () => Response.json({ postingEnabled: true }))
  mockSettingsPut.mockImplementation(async () => Response.json({ postingEnabled: false }, { status: 409 }))
  mockAccountsGet.mockImplementation(async () => Response.json({ items: [] }))
})

describe('legacy /api/sales_invoices_gl_posting routes', () => {
  it('keep the legacy paths and require the renamed feature', async () => {
    const settings = await import('../settings/route')
    const accounts = await import('../settings/accounts/route')
    expect(settings.metadata).toEqual({
      path: '/sales_invoices_gl_posting/settings',
      GET: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] },
      PUT: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] },
    })
    expect(accounts.metadata).toEqual({
      path: '/sales_invoices_gl_posting/settings/accounts',
      GET: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] },
    })
  })

  it('delegate to the current handlers and mark the response deprecated', async () => {
    const settings = await import('../settings/route')
    const request = new Request('http://localhost/api/sales_invoices_gl_posting/settings')
    const response = await settings.GET(request)
    expect(mockSettingsGet).toHaveBeenCalledWith(request)
    expect(await response.json()).toEqual({ postingEnabled: true })
    expect(response.headers.get('Deprecation')).toBe('true')
    expect(response.headers.get('Link')).toBe('</api/ledger_invoices/settings>; rel="successor-version"')

    const conflict = await settings.PUT(new Request('http://localhost/api/sales_invoices_gl_posting/settings', { method: 'PUT' }))
    expect(conflict.status).toBe(409)
    expect(conflict.headers.get('Deprecation')).toBe('true')

    const accounts = await import('../settings/accounts/route')
    const listed = await accounts.GET(new Request('http://localhost/api/sales_invoices_gl_posting/settings/accounts'))
    expect(listed.headers.get('Link')).toBe('</api/ledger_invoices/settings/accounts>; rel="successor-version"')
  })

  it('documents the legacy operations as deprecated', async () => {
    const settings = await import('../settings/route')
    expect(settings.openApi.methods.GET?.deprecated).toBe(true)
    expect(settings.openApi.methods.PUT?.deprecated).toBe(true)
  })
})
