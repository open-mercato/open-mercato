const mockGetAccountBalance = jest.fn()
const mockResolveScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: () => mockAuth(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({}) }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: () => mockResolveScope(),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback: string) => `${key}|${fallback}` }),
}))

jest.mock('../../../../../lib/getAccountBalance', () => ({
  getAccountBalance: (...args: unknown[]) => mockGetAccountBalance(...args),
}))

import { GET, metadata, openApi } from '../route'

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'
const CURRENCY_ID = '22222222-2222-4222-8222-222222222222'

const call = (query = '', id = ACCOUNT_ID) =>
  GET(new Request(`http://localhost/api/ledger/accounts/${id}/balance${query}`), { params: Promise.resolve({ id }) })

beforeEach(() => {
  jest.resetAllMocks()
  mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  mockAuth.mockResolvedValue({ sub: 'user-1', tenantId: 'resolved-tenant', orgId: 'home-org' })
  mockResolveScope.mockResolvedValue({
    selectedId: 'selected-org',
    tenantId: 'resolved-tenant',
    filterIds: ['selected-org'],
    allowedIds: ['selected-org'],
  })
})

describe('GET /api/ledger/accounts/:id/balance', () => {
  it('requires ledger.reports.view and documents the route', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['ledger.reports.view'] })
    expect(openApi.methods.GET?.responses?.[0]?.status).toBe(200)
  })

  it('reads the balance in the selected organization, not the home organization', async () => {
    const value = {
      accountId: ACCOUNT_ID,
      asOf: '2026-03-31',
      balance: { amount: '10.5000', currencyCode: 'PLN' },
      currencyId: CURRENCY_ID,
      currency: null,
      balanceInAccountCurrency: null,
    }
    mockGetAccountBalance.mockResolvedValue({ ok: true, value })

    const response = await call('?asOf=2026-03-31')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(value)
    expect(mockGetAccountBalance).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'resolved-tenant',
      organizationId: 'selected-org',
      accountId: ACCOUNT_ID,
      asOf: '2026-03-31',
    })
  })

  it('passes no asOf when the client omits it so the snapshot day applies', async () => {
    mockGetAccountBalance.mockResolvedValue({ ok: false, error: 'account_not_found' })
    await call()
    expect(mockGetAccountBalance).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ asOf: undefined }))
  })

  it('refuses a request without one selected organization instead of falling back to auth.orgId', async () => {
    mockResolveScope.mockResolvedValue({ selectedId: null, tenantId: 'resolved-tenant', filterIds: null, allowedIds: null })

    const response = await call()

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'organization_required',
      code: 'organization_scope_required',
    })
    expect(mockGetAccountBalance).not.toHaveBeenCalled()
  })

  it('returns 422 and clears om_selected_org cookie when selectionRejected is true', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: ['selected-org'],
      allowedIds: ['selected-org'],
      selectionRejected: true,
    })

    const response = await call()

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: 'organization_selection_invalid',
      code: 'organization_selection_invalid',
    })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockGetAccountBalance).not.toHaveBeenCalled()
  })

  it('returns 403 when organization scope is explicitly empty or non-superadmin tenant mismatches', async () => {
    mockResolveScope.mockResolvedValueOnce({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: [],
      allowedIds: [],
    })
    expect((await call()).status).toBe(403)

    mockAuth.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'home-tenant', orgId: 'home-org' })
    mockResolveScope.mockResolvedValueOnce({
      selectedId: 'selected-org',
      tenantId: 'other-tenant',
      filterIds: ['selected-org'],
      allowedIds: ['selected-org'],
    })
    expect((await call()).status).toBe(403)
    expect(mockGetAccountBalance).not.toHaveBeenCalled()
  })

  it('answers 404 without querying when the selected organization is outside the allowed scope', async () => {
    mockResolveScope.mockResolvedValue({ selectedId: 'other-org', tenantId: 'resolved-tenant', filterIds: ['selected-org'] })

    const response = await call()

    expect(response.status).toBe(404)
    expect(mockGetAccountBalance).not.toHaveBeenCalled()
  })

  it.each([
    ['?asOf=2026-02-30', ACCOUNT_ID],
    ['?asOf=yesterday', ACCOUNT_ID],
    ['', 'not-a-uuid'],
  ])('rejects malformed input %s %s with translated details', async (query, id) => {
    const response = await call(query, id)

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('invalid_input')
    expect(body.message).toContain('ledger.reports.errors.invalidInput')
    expect(body.details[0].message).toMatch(/^ledger\.reports\.errors\.(invalidAsOf|invalidAccountId)\|/)
    expect(mockGetAccountBalance).not.toHaveBeenCalled()
  })

  it.each([
    ['reporting_not_activated', 503],
    ['account_not_found', 404],
    ['report_future_date_unsupported', 422],
    ['accounting_policy_unavailable', 422],
    ['report_hierarchy_invalid', 503],
  ])('maps %s to %i without figures', async (error, status) => {
    mockGetAccountBalance.mockResolvedValue({ ok: false, error })

    const response = await call()

    expect(response.status).toBe(status)
    const body = await response.json()
    expect(body.error).toBe(error)
    expect(body).not.toHaveProperty('balance')
  })

  it('returns 401 without a tenant-bound session', async () => {
    mockAuth.mockResolvedValue(null)
    const response = await call()
    expect(response.status).toBe(401)
  })

  it('hides internal failures behind a 500', async () => {
    mockGetAccountBalance.mockRejectedValue(new Error('boom'))
    const response = await call()
    expect(response.status).toBe(500)
    expect((await response.json()).error).toBe('internal_error')
  })
})
