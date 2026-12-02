/** @jest-environment node */

type FeatureScope = { tenantId: string | null; organizationId: string | null }
type FeatureCheck = (features: string[], scope: FeatureScope) => boolean

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const DOCUMENT_ORG_ID = '55555555-5555-4555-8555-555555555555'
const DOCUMENT_ID = '33333333-3333-4333-8333-333333333333'

const mockFeatureCheck: { impl: FeatureCheck } = { impl: () => true }
const mockUserHasAllFeatures = jest.fn(async (_subject: string, features: string[], scope: FeatureScope) =>
  mockFeatureCheck.impl(features, scope),
)
const mockNativeDelete = jest.fn(async () => 2)
const mockEm = {
  count: jest.fn(async () => 0),
  transactional: jest.fn(async (run: (txEm: unknown) => Promise<unknown>) => run({ nativeDelete: mockNativeDelete })),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return mockEm
      if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: null,
    filterIds: ['22222222-2222-4222-8222-222222222222', '55555555-5555-4555-8555-555555555555'],
    allowedIds: ['22222222-2222-4222-8222-222222222222', '55555555-5555-4555-8555-555555555555'],
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({
    id: '33333333-3333-4333-8333-333333333333',
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '55555555-5555-4555-8555-555555555555',
  })),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined })),
}))

jest.mock('@open-mercato/shared/lib/di/tryResolve', () => ({
  tryResolve: jest.fn(() => undefined),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => null),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewRetention', () => ({
  maybeEnqueueQuoteViewPurge: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewTracking', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/sales/lib/quoteViewTracking')
  return {
    ...actual,
    loadQuoteCustomerSettings: jest.fn(async () => ({ trackingMode: 'notice' })),
    loadQuoteViewSummary: jest.fn(async () => ({
      visitCount: 0,
      firstViewedAt: null,
      lastViewedAt: null,
      totalActiveSeconds: 0,
      totalTabSeconds: 0,
      maxScrollPercent: 0,
      printedCount: 0,
      viewingNow: false,
      objectionCount: 0,
    })),
  }
})

import { DELETE as eraseVisits, GET as listVisits } from '@open-mercato/core/modules/sales/api/quote-views/route'
import { DELETE as allowAgain } from '@open-mercato/core/modules/sales/api/quote-views/objections/route'

const auth = { sub: 'staff-user', tenantId: TENANT_ID, orgId: HOME_ORG_ID }

function grantManageOnlyIn(organizationId: string): FeatureCheck {
  return (features, scope) =>
    features.every((feature) => feature.endsWith('.view')) || scope.organizationId === organizationId
}

function listRequest(documentKind: 'quote' | 'order') {
  const query = new URLSearchParams({ documentKind, documentId: DOCUMENT_ID })
  return listVisits(new Request(`http://localhost/api/sales/quote-views?${query.toString()}`), { auth })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFeatureCheck.impl = () => true
})

describe('GET /api/sales/quote-views (document form) capabilities', () => {
  test('checks erase and allow-again in the document organization, not the home organization', async () => {
    mockFeatureCheck.impl = grantManageOnlyIn(DOCUMENT_ORG_ID)
    const response = await listRequest('quote')
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.capabilities).toEqual({ canErase: true, canAllowAgain: true })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'staff-user',
      ['sales.quote_views.manage', 'sales.quotes.manage'],
      { tenantId: TENANT_ID, organizationId: DOCUMENT_ORG_ID },
    )
  })

  test('reports no capability when the manage features are missing in the document organization', async () => {
    mockFeatureCheck.impl = grantManageOnlyIn(HOME_ORG_ID)
    const body = await (await listRequest('quote')).json()
    expect(body.capabilities).toEqual({ canErase: false, canAllowAgain: false })
  })

  test('never offers allow-again for an order', async () => {
    const body = await (await listRequest('order')).json()
    expect(body.capabilities).toEqual({ canErase: true, canAllowAgain: false })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'staff-user',
      ['sales.quote_views.manage', 'sales.orders.manage'],
      { tenantId: TENANT_ID, organizationId: DOCUMENT_ORG_ID },
    )
  })

  test('answers 401 without the dispatcher auth context', async () => {
    const query = new URLSearchParams({ documentKind: 'quote', documentId: DOCUMENT_ID })
    const response = await listVisits(new Request(`http://localhost/api/sales/quote-views?${query.toString()}`))
    expect(response.status).toBe(401)
  })
})

describe('staff DELETE routes check features in the document organization', () => {
  const eraseUrl = `http://localhost/api/sales/quote-views?documentKind=quote&documentId=${DOCUMENT_ID}`
  const allowUrl = `http://localhost/api/sales/quote-views/objections?documentKind=quote&documentId=${DOCUMENT_ID}`

  test('erases when the features are granted in the document organization', async () => {
    mockFeatureCheck.impl = grantManageOnlyIn(DOCUMENT_ORG_ID)
    const response = await eraseVisits(new Request(eraseUrl, { method: 'DELETE' }), { auth })
    expect(response.status).toBe(200)
    expect(mockNativeDelete).toHaveBeenCalledTimes(1)
  })

  test('answers 403 for erase when the features are granted only in another organization', async () => {
    mockFeatureCheck.impl = grantManageOnlyIn(HOME_ORG_ID)
    const response = await eraseVisits(new Request(eraseUrl, { method: 'DELETE' }), { auth })
    expect(response.status).toBe(403)
    expect(mockNativeDelete).not.toHaveBeenCalled()
  })

  test('allows recording again only with the features in the quote organization', async () => {
    mockFeatureCheck.impl = grantManageOnlyIn(HOME_ORG_ID)
    expect((await allowAgain(new Request(allowUrl, { method: 'DELETE' }), { auth })).status).toBe(403)
    mockFeatureCheck.impl = grantManageOnlyIn(DOCUMENT_ORG_ID)
    expect((await allowAgain(new Request(allowUrl, { method: 'DELETE' }), { auth })).status).toBe(200)
    expect(mockNativeDelete).toHaveBeenCalledTimes(1)
  })
})
