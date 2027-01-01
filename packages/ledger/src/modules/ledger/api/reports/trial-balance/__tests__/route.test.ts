const mockGetTrialBalance = jest.fn()
const mockResolveScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: () => mockAuth() }))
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
jest.mock('../../../../lib/getTrialBalance', () => ({
  getTrialBalance: (...args: unknown[]) => mockGetTrialBalance(...args),
}))

import { GET, metadata } from '../route'

const PERIOD_ID = '33333333-3333-4333-8333-333333333333'
const call = (query: string) => GET(new Request(`http://localhost/api/ledger/reports/trial-balance${query}`))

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

describe('GET /api/ledger/reports/trial-balance', () => {
  it('requires ledger.reports.view', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['ledger.reports.view'] })
  })

  it('reads the selected organization with the caller as token principal and defaults page and size', async () => {
    mockGetTrialBalance.mockResolvedValue({ ok: true, value: { rows: [] } })
    const response = await call(`?periodId=${PERIOD_ID}`)
    expect(response.status).toBe(200)
    expect(mockGetTrialBalance).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'resolved-tenant',
      organizationId: 'selected-org',
      principal: 'user-1',
      periodId: PERIOD_ID,
      page: 1,
      pageSize: 100,
      reportVersion: undefined,
    })
  })

  it('passes page, size and version through', async () => {
    mockGetTrialBalance.mockResolvedValue({ ok: true, value: { rows: [] } })
    await call(`?periodId=${PERIOD_ID}&page=3&pageSize=25&reportVersion=abc.def`)
    expect(mockGetTrialBalance).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ page: 3, pageSize: 25, reportVersion: 'abc.def' }))
  })

  it.each([
    ['', 'invalidPeriodId'],
    ['?periodId=nope', 'invalidPeriodId'],
    [`?periodId=${PERIOD_ID}&page=0`, 'invalidPage'],
    [`?periodId=${PERIOD_ID}&page=1.5`, 'invalidPage'],
    [`?periodId=${PERIOD_ID}&pageSize=101`, 'invalidPageSize'],
    [`?periodId=${PERIOD_ID}&page=2`, 'reportVersionRequired'],
    [`?periodId=${PERIOD_ID}&reportVersion=${'x'.repeat(2049)}`, 'invalidReportVersion'],
  ])('rejects %s with a translated %s issue', async (query, key) => {
    const response = await call(query)
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('invalid_input')
    expect(body.details.map((detail: { message: string }) => detail.message.split('|')[0])).toContain(`ledger.reports.errors.${key}`)
    expect(mockGetTrialBalance).not.toHaveBeenCalled()
  })

  it('refuses "all organizations" instead of falling back to auth.orgId', async () => {
    mockResolveScope.mockResolvedValue({ selectedId: null, tenantId: 'resolved-tenant', filterIds: null, allowedIds: null })
    const response = await call(`?periodId=${PERIOD_ID}`)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'organization_required',
      code: 'organization_scope_required',
    })
  })

  it('returns 422 and clears om_selected_org cookie when selectionRejected is true', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: ['selected-org'],
      allowedIds: ['selected-org'],
      selectionRejected: true,
    })
    const response = await call(`?periodId=${PERIOD_ID}`)
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({
      error: 'organization_selection_invalid',
      code: 'organization_selection_invalid',
    })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockGetTrialBalance).not.toHaveBeenCalled()
  })

  it('returns 403 when organization scope is explicitly empty', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      tenantId: 'resolved-tenant',
      filterIds: [],
      allowedIds: [],
    })
    const response = await call(`?periodId=${PERIOD_ID}`)
    expect(response.status).toBe(403)
    expect(mockGetTrialBalance).not.toHaveBeenCalled()
  })

  it.each([
    ['reporting_not_activated', 503],
    ['period_not_found', 404],
    ['report_future_date_unsupported', 422],
    ['accounting_policy_unavailable', 422],
    ['fiscal_year_unavailable', 422],
    ['go_live_reporting_unsupported', 422],
    ['report_changed', 409],
    ['report_hierarchy_invalid', 503],
  ])('maps %s to %i without rows or totals', async (error, status) => {
    mockGetTrialBalance.mockResolvedValue({ ok: false, error })
    const response = await call(`?periodId=${PERIOD_ID}`)
    expect(response.status).toBe(status)
    const body = await response.json()
    expect(body.error).toBe(error)
    expect(body).not.toHaveProperty('rows')
    expect(body).not.toHaveProperty('totals')
  })

  it('hides internal failures behind a 500', async () => {
    mockGetTrialBalance.mockRejectedValue(new Error('boom'))
    const response = await call(`?periodId=${PERIOD_ID}`)
    expect(response.status).toBe(500)
  })
})
