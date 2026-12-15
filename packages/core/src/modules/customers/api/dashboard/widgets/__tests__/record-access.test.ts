import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const mockFind = jest.fn()
let mockFixture: RecordAccessFixture | null = null

jest.mock('../utils', () => ({
  resolveWidgetScope: async () => ({
    container: {
      resolve: (name: string) => {
        if (name === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
        if (name === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        return null
      },
    },
    em: { find: mockFind },
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationIds: ['22222222-2222-4222-8222-222222222222'],
    auth: { sub: 'user-1', tenantId: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' },
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const createdAt = new Date('2026-01-01T00:00:00.000Z')

async function loadRoutes() {
  jest.resetModules()
  const newDeals = await import('../new-deals/route')
  const newCustomers = await import('../new-customers/route')
  const nextInteractions = await import('../next-interactions/route')
  return { newDeals: newDeals.GET, newCustomers: newCustomers.GET, nextInteractions: nextInteractions.GET }
}

describe('customers dashboard widgets — record access', () => {
  beforeEach(() => {
    mockFind.mockReset()
    mockFixture = null
  })

  it('new-deals hides denied deals', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { 'customers:customer_deal': { kind: 'deny', reason: 'not-shared' } } })
    mockFind.mockResolvedValueOnce([{ id: 'deal-1', title: 'Deal', status: 'open', organizationId: 'org', createdAt }])
    const { newDeals } = await loadRoutes()

    const response = await newDeals(new Request('http://localhost/api?limit=5'))

    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([])
  })

  it('new-customers projects governed fields', async () => {
    mockFixture = createRecordAccessFixture({ fieldLevels: { 'customers:customer_entity': { ownerUserId: 'hidden' } } })
    mockFind.mockResolvedValueOnce([{ id: 'person-1', displayName: 'Ada', kind: 'person', organizationId: 'org', createdAt, ownerUserId: 'owner-1' }])
    const { newCustomers } = await loadRoutes()

    const response = await newCustomers(new Request('http://localhost/api?limit=5'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.items).toEqual([expect.objectContaining({ id: 'person-1', displayName: 'Ada' })])
    expect(body.items[0]).not.toHaveProperty('ownerUserId')
  })

  it('customer-todos applies the customer_interaction decision before listing', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { 'customers:customer_interaction': { kind: 'deny', reason: 'not-shared' } } })
    jest.resetModules()
    jest.doMock('../../../../lib/interactionFeatureFlags', () => ({
      resolveCustomerInteractionFeatureFlags: async () => ({ unified: true, legacyAdapters: true }),
    }))
    const { GET } = await import('../customer-todos/route')

    const response = await GET(new Request('http://localhost/api?limit=5'))

    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([])
    expect(mockFind).not.toHaveBeenCalled()
    jest.dontMock('../../../../lib/interactionFeatureFlags')
  })

  it('next-interactions hides denied customers', async () => {
    mockFixture = createRecordAccessFixture({ decisions: { 'customers:customer_entity': { kind: 'deny', reason: 'not-shared' } } })
    mockFind.mockResolvedValueOnce([{ id: 'person-1', displayName: 'Ada', kind: 'person', organizationId: 'org', nextInteractionAt: createdAt }])
    const { nextInteractions } = await loadRoutes()

    const response = await nextInteractions(new Request('http://localhost/api?limit=5'))

    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([])
  })
})
