/** @jest-environment node */

import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const selectedOrganizationId = '77777777-7777-4777-8777-777777777777'
const personId = '33333333-3333-4333-8333-333333333333'
const companyId = '44444444-4444-4444-8444-444444444444'

const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockGetGrantedFeatures = jest.fn()

let mockFixture: RecordAccessFixture | null = null

const em = {
  fork: jest.fn(),
}

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'moduleConfigService') return undefined
    if (token === 'em') return em
    if (token === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
    if (token === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
    if (token === 'rbacService') return { getGrantedFeatures: mockGetGrantedFeatures }
    throw new Error(`[internal] Unexpected container token: ${token}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: '55555555-5555-4555-8555-555555555555',
    tenantId,
    orgId: selectedOrganizationId,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ ...container })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId,
    selectedId: selectedOrganizationId,
    filterIds: [selectedOrganizationId, organizationId],
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn(() => true),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../../../lib/personCompanyLinkTable', () => ({
  withActiveCustomerPersonCompanyLinkFilter: jest.fn(async () => ({ active: true })),
  filterActivePersonCompanyLinks: jest.fn((links: unknown[]) => links),
}))

jest.mock('../../../../../../lib/interactionRecency', () => ({
  LAST_CONTACT_REQUIRED_FEATURE: 'customers.interactions.view',
  resolveLastContactAccess: jest.fn(async () => ({
    allowedOrganizationIds: [organizationId],
    viewerUserId: '55555555-5555-4555-8555-555555555555',
    accessPredicate: null,
    sharedChannelRelation: null,
  })),
  loadLastContactedAt: jest.fn(async () => new Map()),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: jest.fn(() => {
    const logger = { error: jest.fn(), warn: jest.fn(), child: jest.fn() }
    logger.child.mockReturnValue(logger)
    return logger
  }),
}))

import { GET } from '../route'
import { CustomerDealCompanyLink } from '../../../../../../data/entities'

const getEnrichedCompanies = () => GET(
  new Request(`http://localhost/api/customers/people/${personId}/companies/enriched`),
  { params: { id: personId } },
)

function buildDeal(
  id: string,
  status: string,
  valueAmount: string,
  createdAt: string,
) {
  return {
    id,
    status,
    title: id,
    valueAmount,
    valueCurrency: 'PLN',
    deletedAt: null,
    createdAt: new Date(createdAt),
  }
}

describe('GET /api/customers/people/[id]/companies/enriched deal status vocabulary', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFixture = null
    mockFindWithDecryption.mockReset()
    mockGetGrantedFeatures.mockResolvedValue(['customers.*'])
    em.fork.mockReturnValue(em)

    const person = {
      id: personId,
      kind: 'person',
      tenantId,
      organizationId,
    }
    const company = {
      id: companyId,
      displayName: 'Acme Corp',
      status: null,
      lifecycleStage: null,
      temperature: null,
      renewalQuarter: null,
    }
    const personCompanyLinks = [{ id: 'link-1', isPrimary: true, company }]
    const dealLinks = [
      { company, deal: buildDeal('won-by-ui', 'win', '200', '2026-01-10T00:00:00.000Z') },
      { company, deal: buildDeal('won-by-ai', 'won', '500', '2026-01-11T00:00:00.000Z') },
      { company, deal: buildDeal('lost-by-ui', 'loose', '300', '2026-01-12T00:00:00.000Z') },
      { company, deal: buildDeal('lost-by-ai', 'lost', '400', '2026-01-13T00:00:00.000Z') },
      { company, deal: buildDeal('closed', 'closed', '600', '2026-01-14T00:00:00.000Z') },
      { company, deal: buildDeal('tenant-stage', 'awaiting_legal_signoff', '100', '2026-01-09T00:00:00.000Z') },
    ]

    mockFindOneWithDecryption.mockResolvedValue(person)
    mockFindWithDecryption
      .mockResolvedValueOnce(personCompanyLinks)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(dealLinks)
  })

  it('excludes every closed spelling from activeDeal and includes both won spellings in CLV', async () => {
    const response = await getEnrichedCompanies()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items).toHaveLength(1)
    expect(body.items[0].activeDeal).toEqual({
      title: 'tenant-stage',
      valueAmount: '100',
      valueCurrency: 'PLN',
    })
    expect(body.items[0].clv).toEqual({ amount: 700, currency: 'PLN' })
  })

  it('masks the active deal value and withholds the CLV when deal values are not readable', async () => {
    mockFixture = createRecordAccessFixture({ fieldLevels: { 'customers:customer_deal': { value_amount: 'masked', valueAmount: 'masked' } } })
    const response = await getEnrichedCompanies()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items[0].activeDeal).toEqual({ title: 'tenant-stage', valueAmount: '••••', valueCurrency: 'PLN' })
    expect(body.items[0].clv).toBeNull()
  })

  it('requires company view access in the person’s organization before loading linked records', async () => {
    mockGetGrantedFeatures.mockResolvedValue(['customers.people.view', 'customers.deals.view'])

    const response = await getEnrichedCompanies()

    expect(response.status).toBe(403)
    expect(mockGetGrantedFeatures).toHaveBeenCalledWith('55555555-5555-4555-8555-555555555555', {
      tenantId, organizationId,
    })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('returns company rows without loading or returning deal data when deal access is missing', async () => {
    mockGetGrantedFeatures.mockResolvedValue(['customers.people.view', 'customers.companies.view'])
    mockFindWithDecryption.mockReset()
    mockFindWithDecryption.mockResolvedValueOnce([{ id: 'link-1', company: { id: companyId, displayName: 'Acme Corp' } }])
    mockFindWithDecryption.mockResolvedValue([])

    const response = await getEnrichedCompanies()

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [{ companyId, displayName: 'Acme Corp', activeDeal: null, clv: null }],
      total: 1,
    })
    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === CustomerDealCompanyLink)).toBe(false)
  })
})
