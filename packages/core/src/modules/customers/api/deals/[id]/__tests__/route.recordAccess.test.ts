/** @jest-environment node */

import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

const mockEm = { find: jest.fn(), findOne: jest.fn() }
let mockFixture: RecordAccessFixture | null = null

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return { userHasAllFeatures: async (_userId: string, [feature]: string[]) => feature !== 'customers.interactions.view' }
    if (token === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
    if (token === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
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

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
}))

jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({
  decryptEntitiesWithFallbackScope: jest.fn(async () => undefined),
}))

const DEAL_ID = '550e8400-e29b-41d4-a716-446655440000'
const DEAL_ENTITY = 'customers:customer_deal'
const CUSTOMER_ENTITY = 'customers:customer_entity'

function buildDeal() {
  const createdAt = new Date('2026-04-10T08:00:00.000Z')
  return {
    id: DEAL_ID,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    title: 'Expansion renewal',
    description: 'Confidential renewal terms',
    status: 'open',
    pipelineStage: null,
    pipelineId: null,
    pipelineStageId: null,
    valueAmount: '12000',
    valueCurrency: 'USD',
    valueMode: 'line_items',
    calculatedValue: { amount: '12000', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    probability: 50,
    expectedCloseAt: null,
    ownerUserId: null,
    source: null,
    closureOutcome: null,
    lossReasonId: null,
    lossNotes: null,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
  }
}

async function callDetail() {
  const { GET } = await import('../route')
  const response = await GET(
    new Request(`http://localhost/api/customers/deals/${DEAL_ID}`),
    { params: { id: DEAL_ID } },
  )
  return { status: response.status, body: await response.json() }
}

describe('GET /api/customers/deals/[id] — record access', () => {
  beforeEach(() => {
    jest.resetModules()
    mockFixture = null
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: false })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({ filterIds: ['org-1'], selectedId: 'org-1', tenantId: 'tenant-1', allowedIds: null })
    mockFindOneWithDecryption.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) =>
      entity?.name === 'CustomerDeal' ? buildDeal() : null,
    )
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerDealPersonLink') {
        return [{ person: { id: 'person-1', deletedAt: null, displayName: 'Ada Lovelace', personProfile: null } }]
      }
      if (entity?.name === 'CustomerDealCompanyLink') {
        return [{ company: { id: 'company-1', deletedAt: null, displayName: 'Brightside', companyProfile: null } }]
      }
      return []
    })
  })

  it('answers 404 when the provider denies the deal', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { [DEAL_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })

    const { status, body } = await callDetail()

    expect(status).toBe(404)
    expect(body).toEqual({ error: 'Deal not found' })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('drops unreadable linked people and companies and projects the deal', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: { [DEAL_ENTITY]: { kind: 'unrestricted' }, [CUSTOMER_ENTITY]: { kind: 'deny', reason: 'not-shared' } },
      fieldLevels: { [DEAL_ENTITY]: { description: 'hidden' } },
    })

    const { status, body } = await callDetail()

    expect(status).toBe(200)
    expect(body.people).toEqual([])
    expect(body.companies).toEqual([])
    expect(body.linkedPersonIds).toEqual([])
    expect(body.linkedCompanyIds).toEqual([])
    expect(body.counts).toEqual({ people: 0, companies: 0 })
    expect(body.deal.title).toBe('Expansion renewal')
    expect(body.deal).not.toHaveProperty('description')
  })

  it('hides the calculated value together with the amount', async () => {
    mockFixture = createRecordAccessFixture({
      decisions: { [DEAL_ENTITY]: { kind: 'unrestricted' } },
      fieldLevels: { [DEAL_ENTITY]: { valueAmount: 'masked' } },
    })

    const { status, body } = await callDetail()

    expect(status).toBe(200)
    expect(body.deal).toMatchObject({ valueAmount: '••••', calculatedValue: null })
  })

  it('keeps the payload unchanged without a provider', async () => {
    const { status, body } = await callDetail()

    expect(status).toBe(200)
    expect(body.people.map((entry: { id: string }) => entry.id)).toEqual(['person-1'])
    expect(body.companies.map((entry: { id: string }) => entry.id)).toEqual(['company-1'])
    expect(body.deal.description).toBe('Confidential renewal terms')
    expect(body.deal.calculatedValue).toEqual({ amount: '12000', currencyCode: 'USD' })
  })
})
