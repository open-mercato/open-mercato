/** @jest-environment node */

// Regression for issue #4667: `activeDeals` / `wonDeals` tested for `won` / `lost` / `closed`,
// a vocabulary no writer persists. A deal closed through useDealClosure (`win` / `lost`) was
// therefore still reported as active, and completedDealsCount / ltvValue read 0.

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockResolveCustomerInteractionFeatureFlags = jest.fn()
const mockLoadCustomFieldValues = jest.fn()
const mockResolveCompanyCustomFieldRouting = jest.fn()
const mockMergeCompanyCustomFieldValues = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockGetGrantedFeatures = jest.fn()
const mockGetConfigRecord = jest.fn()

const mockEm = {
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  createQueryBuilder: jest.fn(() => ({
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
  })),
}

const mockBaseCurrencyService = {
  resolveBaseCurrency: jest.fn(),
}

let mockBaseCurrencyRegistered = false

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { userHasAllFeatures: async () => false, getGrantedFeatures: mockGetGrantedFeatures }
    if (token === 'moduleConfigService') return { getRecord: mockGetConfigRecord }
    if (token === 'baseCurrencyService') {
      if (!mockBaseCurrencyRegistered) throw new Error('[internal] baseCurrencyService is not registered')
      return mockBaseCurrencyService
    }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
}))

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn((...args: unknown[]) => mockResolveCustomerInteractionFeatureFlags(...args)),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn((args: unknown) => mockLoadCustomFieldValues(args)),
}))

jest.mock('../../../../lib/customFieldRouting', () => ({
  resolveCompanyCustomFieldRouting: jest.fn((...args: unknown[]) => mockResolveCompanyCustomFieldRouting(...args)),
  mergeCompanyCustomFieldValues: jest.fn((...args: unknown[]) => mockMergeCompanyCustomFieldValues(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('../../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async () => []),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_entity: 'customer_entity',
      customer_company_profile: 'customer_company_profile',
    },
  },
}), { virtual: true })

const COMPANY_ID = '2408107d-0000-4000-8000-000000004667'

type DealRow = {
  id: string
  status: string | null
  valueAmount: string | null
  valueCurrency: string | null
  closureOutcome?: string | null
}

function buildDeal(row: DealRow) {
  return {
    ...row,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    deletedAt: null,
    createdAt: new Date('2026-01-10T10:00:00.000Z'),
  }
}

function mockCompany() {
  mockFindOneWithDecryption
    .mockResolvedValueOnce({
      id: COMPANY_ID,
      kind: 'company',
      deletedAt: null,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      companyProfile: null,
      displayName: 'Acme Corp',
      description: null,
      ownerUserId: null,
      primaryEmail: null,
      primaryPhone: null,
      status: null,
      lifecycleStage: null,
      source: null,
      nextInteractionAt: null,
      nextInteractionName: null,
      nextInteractionRefId: null,
      nextInteractionIcon: null,
      nextInteractionColor: null,
      isActive: true,
      createdAt: new Date('2026-01-01T08:00:00.000Z'),
      updatedAt: new Date('2026-01-01T08:00:00.000Z'),
    })
    .mockResolvedValueOnce(null)
}

function mockDealLinks(deals: DealRow[]) {
  mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
    if (entity?.name === 'CustomerDealCompanyLink') {
      return deals.map((deal, index) => ({ id: `link-${index}`, deal: buildDeal(deal) }))
    }
    return []
  })
}

async function fetchKpis() {
  const { GET } = await import('../route')
  const response = await GET(
    new Request(`http://localhost/api/customers/companies/${COMPANY_ID}`),
    { params: { id: COMPANY_ID } },
  )
  const body = await response.json()
  expect(response.status).toBe(200)
  return body.kpis
}

describe('GET /api/customers/companies/[id] — deal KPI status vocabulary (#4667)', () => {
  beforeEach(() => {
    jest.resetModules()
    mockGetAuthFromRequest.mockReset()
    mockResolveOrganizationScopeForRequest.mockReset()
    mockResolveCustomerInteractionFeatureFlags.mockReset()
    mockLoadCustomFieldValues.mockReset()
    mockResolveCompanyCustomFieldRouting.mockReset()
    mockMergeCompanyCustomFieldValues.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockEm.findOne.mockReset()
    mockEm.find.mockReset()
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockContainer.resolve.mockClear()
    mockGetGrantedFeatures.mockReset().mockResolvedValue(['customers.*'])
    mockGetConfigRecord.mockReset().mockResolvedValue(null)
    mockBaseCurrencyRegistered = false
    mockBaseCurrencyService.resolveBaseCurrency.mockReset()

    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isApiKey: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      filterIds: ['org-1'],
      selectedId: 'org-1',
      tenantId: 'tenant-1',
    })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolveCompanyCustomFieldRouting.mockResolvedValue({})
    mockMergeCompanyCustomFieldValues.mockReturnValue({})
    mockEm.find.mockResolvedValue([])
  })

  it('reports a deal closed through useDealClosure as won, not active', async () => {
    mockCompany()
    mockDealLinks([
      { id: 'deal-won', status: 'win', valueAmount: '4000', valueCurrency: 'PLN' },
      { id: 'deal-lost', status: 'loose', valueAmount: '2500', valueCurrency: 'PLN' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(0)
    expect(kpis.activeDealsValue).toBeNull()
    expect(kpis.completedDealsCount).toBe(1)
    expect(kpis.ltvValue).toBe(4000)
  })

  it('also recognises the won/lost spelling the AI stage tool persists', async () => {
    mockCompany()
    mockDealLinks([
      { id: 'deal-won', status: 'won', valueAmount: '1200', valueCurrency: 'PLN' },
      { id: 'deal-lost', status: 'lost', valueAmount: '800', valueCurrency: 'PLN' },
      { id: 'deal-closed', status: 'closed', valueAmount: '300', valueCurrency: 'PLN' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(0)
    expect(kpis.completedDealsCount).toBe(1)
    expect(kpis.ltvValue).toBe(1200)
  })

  it('keeps open and tenant-specific statuses in the active pipeline', async () => {
    mockCompany()
    mockDealLinks([
      { id: 'deal-open', status: 'negotiations', valueAmount: '1000', valueCurrency: 'PLN' },
      { id: 'deal-tenant-stage', status: 'awaiting_legal_signoff', valueAmount: '700', valueCurrency: 'PLN' },
      { id: 'deal-no-status', status: null, valueAmount: '300', valueCurrency: 'PLN' },
      { id: 'deal-won', status: 'win', valueAmount: '4000', valueCurrency: 'PLN' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(3)
    expect(kpis.activeDealsValue).toBe(2000)
    expect(kpis.completedDealsCount).toBe(1)
    expect(kpis.ltvValue).toBe(4000)
  })

  it('leaves ltv null when nothing has been won yet', async () => {
    mockCompany()
    mockDealLinks([
      { id: 'deal-open', status: 'open', valueAmount: '500', valueCurrency: 'PLN' },
      { id: 'deal-lost', status: 'loose', valueAmount: '900', valueCurrency: 'PLN' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(1)
    expect(kpis.completedDealsCount).toBe(0)
    expect(kpis.ltvValue).toBeNull()
  })

  it('classifies company KPIs with the owning tenant vocabulary', async () => {
    mockGetConfigRecord.mockResolvedValue({
      source: 'tenant', tenantId: 'tenant-1',
      value: { won: ['contract_signed'], lost: ['declined'], closed: ['archived'] },
    })
    mockCompany()
    mockDealLinks([
      { id: 'deal-won', status: 'contract_signed', valueAmount: '4000', valueCurrency: 'PLN' },
      { id: 'deal-lost', status: 'declined', valueAmount: '2500', valueCurrency: 'PLN' },
      { id: 'deal-open', status: 'negotiations', valueAmount: '700', valueCurrency: 'PLN' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(1)
    expect(kpis.activeDealsValue).toBe(700)
    expect(kpis.completedDealsCount).toBe(1)
    expect(kpis.ltvValue).toBe(4000)
    expect(mockGetConfigRecord).toHaveBeenCalledWith('customers', 'dealStatusVocabulary', { tenantId: 'tenant-1' })
  })

  it('omits deal KPIs and never loads deal links without deal viewing permission', async () => {
    mockGetGrantedFeatures.mockResolvedValue(['customers.companies.view'])
    mockCompany()
    mockDealLinks([
      { id: 'deal-won', status: 'win', valueAmount: '4000', valueCurrency: 'PLN' },
    ])

    const kpis = await fetchKpis()

    for (const field of ['activeDealsCount', 'activeDealsValue', 'completedDealsCount', 'ltvValue', 'dealCurrency']) {
      expect(kpis).not.toHaveProperty(field)
    }
    expect(mockFindWithDecryption.mock.calls.some((call) => call[1]?.name === 'CustomerDealCompanyLink')).toBe(false)
  })
})

// Regression for issue #8242: with no deal to read a currency from, the KPI bar fell back to a
// hard-coded PLN. The route now reports the organization's base currency instead.
describe('GET /api/customers/companies/[id] — deal KPI currency fallback (#8242)', () => {
  beforeEach(() => {
    jest.resetModules()
    mockGetGrantedFeatures.mockReset().mockResolvedValue(['customers.*'])
    mockGetConfigRecord.mockReset().mockResolvedValue(null)
    mockGetAuthFromRequest.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockEm.count.mockReset()
    mockEm.count.mockResolvedValue(0)
    mockEm.find.mockReset()
    mockEm.find.mockResolvedValue([])
    mockBaseCurrencyRegistered = false
    mockBaseCurrencyService.resolveBaseCurrency.mockReset()

    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ filterIds: ['org-1'], selectedId: 'org-1', tenantId: 'tenant-1' })
    mockResolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified: false })
    mockLoadCustomFieldValues.mockResolvedValue({})
    mockResolveCompanyCustomFieldRouting.mockResolvedValue({})
    mockMergeCompanyCustomFieldValues.mockReturnValue({})
  })

  it('falls back to the company organization base currency when the company has no deals', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(0)
    expect(kpis.dealCurrency).toBe('USD')
    expect(mockBaseCurrencyService.resolveBaseCurrency).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationIds: ['org-1'],
    })
  })

  it('keeps the deal currency ahead of the base currency', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([{ id: 'deal-open', status: 'open', valueAmount: '500', valueCurrency: 'EUR' }])

    const kpis = await fetchKpis()

    expect(kpis.dealCurrency).toBe('EUR')
  })

  it('reports no currency when the base currency cannot be resolved', async () => {
    mockCompany()
    mockDealLinks([])

    const kpis = await fetchKpis()

    expect(kpis.dealCurrency).toBeNull()
  })

  it('skips a currencyless active deal and uses the next active deal currency', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([
      { id: 'deal-no-currency', status: 'open', valueAmount: '500', valueCurrency: null },
      { id: 'deal-eur', status: 'open', valueAmount: '700', valueCurrency: 'EUR' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.activeDealsCount).toBe(2)
    expect(kpis.dealCurrency).toBe('EUR')
    expect(mockBaseCurrencyService.resolveBaseCurrency).not.toHaveBeenCalled()
  })

  it('leaves currencyless open amounts out of all monetary totals', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([
      { id: 'deal-open-no-currency', status: 'open', valueAmount: '500', valueCurrency: null },
      { id: 'deal-won-blank', status: 'win', valueAmount: '300', valueCurrency: '  ' },
      { id: 'deal-won-gbp', status: 'win', valueAmount: '900', valueCurrency: 'GBP' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.dealCurrency).toBeNull()
    expect(kpis.activeDealsValue).toBeNull()
    expect(kpis.activeDealsBreakdown).toEqual({ totals: [], missingCurrencyCount: 1 })
    expect(kpis.ltvValue).toBeNull()
    expect(kpis.ltvBreakdown).toEqual({ totals: [{ currencyCode: 'GBP', amount: '900' }], missingCurrencyCount: 1 })
    expect(mockBaseCurrencyService.resolveBaseCurrency).not.toHaveBeenCalled()
  })

  it('reports a blank deal currency as missing', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([{ id: 'deal-blank', status: 'open', valueAmount: '500', valueCurrency: '' }])

    const kpis = await fetchKpis()

    expect(kpis.dealCurrency).toBeNull()
    expect(kpis.activeDealsValue).toBeNull()
    expect(kpis.activeDealsBreakdown.missingCurrencyCount).toBe(1)
    expect(mockBaseCurrencyService.resolveBaseCurrency).not.toHaveBeenCalled()
  })

  it('labels the won total with the won deal currency, not the active deals currency', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([
      { id: 'deal-won-gbp', status: 'win', valueAmount: '4000', valueCurrency: 'GBP' },
      { id: 'deal-open-no-currency', status: 'open', valueAmount: '500', valueCurrency: null },
      { id: 'deal-open-eur', status: 'open', valueAmount: '700', valueCurrency: 'EUR' },
    ])

    const kpis = await fetchKpis()

    expect(kpis.dealCurrency).toBe('EUR')
    expect(kpis.ltvValue).toBe(4000)
    expect(kpis.ltvCurrency).toBe('GBP')
    expect(mockBaseCurrencyService.resolveBaseCurrency).not.toHaveBeenCalled()
  })

  it('does not infer a base currency for wins with unknown currency', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([
      { id: 'deal-open-eur', status: 'open', valueAmount: '700', valueCurrency: 'EUR' },
      { id: 'deal-won-no-currency', status: 'win', valueAmount: '900', valueCurrency: null },
    ])

    const kpis = await fetchKpis()

    expect(kpis.dealCurrency).toBe('EUR')
    expect(kpis.ltvCurrency).toBeNull()
    expect(kpis.ltvValue).toBeNull()
    expect(kpis.ltvBreakdown).toEqual({ totals: [], missingCurrencyCount: 1 })
    expect(mockBaseCurrencyService.resolveBaseCurrency).not.toHaveBeenCalled()
  })

  it('separates active and won currency totals, respecting explicit outcomes and exact decimal amounts', async () => {
    mockCompany()
    mockDealLinks([
      { id: 'usd', status: 'open', valueAmount: '1200', valueCurrency: 'USD' },
      { id: 'first-eur', status: 'open', valueAmount: '0.1', valueCurrency: 'eur ' },
      { id: 'second-eur', status: 'open', valueAmount: '0.2', valueCurrency: 'EUR' },
      { id: 'won-eur', status: 'win', valueAmount: '900', valueCurrency: 'EUR' },
      { id: 'won-gbp', status: 'lost', closureOutcome: 'won', valueAmount: '800', valueCurrency: 'GBP' },
      { id: 'lost', status: 'win', closureOutcome: 'lost', valueAmount: '500', valueCurrency: 'EUR' },
    ])

    const kpis = await fetchKpis()
    expect(kpis).toMatchObject({
      activeDealsCount: 3, completedDealsCount: 2,
      activeDealsValue: null, dealCurrency: null, ltvValue: null, ltvCurrency: null,
      activeDealsBreakdown: {
        totals: [{ currencyCode: 'EUR', amount: '0.3' }, { currencyCode: 'USD', amount: '1200' }],
        missingCurrencyCount: 0,
      },
      ltvBreakdown: {
        totals: [{ currencyCode: 'EUR', amount: '900' }, { currencyCode: 'GBP', amount: '800' }],
        missingCurrencyCount: 0,
      },
    })
  })

  it('reports no won-total currency without a base lookup when nothing has been won', async () => {
    mockBaseCurrencyRegistered = true
    mockBaseCurrencyService.resolveBaseCurrency.mockResolvedValue({ status: 'resolved', code: 'USD' })
    mockCompany()
    mockDealLinks([{ id: 'deal-open-eur', status: 'open', valueAmount: '700', valueCurrency: 'EUR' }])

    const kpis = await fetchKpis()

    expect(kpis.ltvValue).toBeNull()
    expect(kpis.ltvCurrency).toBeNull()
    expect(mockBaseCurrencyService.resolveBaseCurrency).not.toHaveBeenCalled()
  })
})

