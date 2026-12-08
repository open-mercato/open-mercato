/** @jest-environment node */
import { NextResponse } from 'next/server'

const mockAuthResolution: { current: { status: string; auth: Record<string, unknown> | null } } = {
  current: { status: 'ok', auth: null },
}
const mockRequireCustomerFeature = jest.fn()
const mockRbac = { userHasAllFeatures: jest.fn() }
const mockCommandBus = { execute: jest.fn() }
const mockTransactional = jest.fn()
const mockEm: Record<string, unknown> = {}
const mockServices: { rbac: unknown } = { rbac: null }
const mockModuleEnabled = { registry: false, enabled: true }
const mockFindOne = jest.fn()
const mockFindMany = jest.fn()
const mockBuildFilter = jest.fn()
const mockResolveViewer = jest.fn()
const mockAcceptSentQuote = jest.fn()
const mockFinishAcceptance = jest.fn()
const mockRecordVisitStart = jest.fn()
const mockStoreObjection = jest.fn()
const mockEnforceRateLimits = jest.fn()
const mockCheckRateLimit = jest.fn()
const mockLock: { impl: ((fn: (txEm: unknown) => Promise<unknown>) => Promise<unknown>) | null } = { impl: null }

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  resolveCustomerAuthFromRequestDetailed: jest.fn(async () => mockAuthResolution.current),
  requireCustomerFeature: (...args: unknown[]) => mockRequireCustomerFeature(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return mockEm
      if (token === 'commandBus') return mockCommandBus
      if (token === 'customerRbacService' && mockServices.rbac) return mockServices.rbac
      const error = new Error(`Could not resolve '${token}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  })),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => mockModuleEnabled.registry,
  isModuleEnabled: () => mockModuleEnabled.enabled,
}))

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  runWithDatabaseExecutionContext: jest.fn(async (_context: unknown, work: () => Promise<unknown>) => work()),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFindMany(...args),
}))

jest.mock('@open-mercato/core/modules/sales/lib/portalQuoteVisibility', () => ({
  buildPortalQuoteFilter: (...args: unknown[]) => mockBuildFilter(...args),
  resolvePortalQuoteViewer: (...args: unknown[]) => mockResolveViewer(...args),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteAcceptance', () => ({
  acceptSentQuote: (...args: unknown[]) => mockAcceptSentQuote(...args),
  finishQuoteAcceptance: (...args: unknown[]) => mockFinishAcceptance(...args),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewStart', () => ({
  recordQuoteVisitStart: (...args: unknown[]) => mockRecordVisitStart(...args),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewTracking', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/sales/lib/quoteViewTracking')
  return {
    ...actual,
    storeObjectionAndDiscardOpenVisits: (...args: unknown[]) => mockStoreObjection(...args),
  }
})

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewRateLimits', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/sales/lib/quoteViewRateLimits')
  return {
    ...actual,
    enforceQuoteViewRateLimits: (...args: unknown[]) => mockEnforceRateLimits(...args),
    resolveQuoteViewClientIp: () => null,
  }
})

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers'),
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => ({ trustProxyDepth: 0 })),
}))

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/db/advisoryLock')
  return {
    ...actual,
    withAdvisoryXactLock: jest.fn(async (_em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) =>
      mockLock.impl ? mockLock.impl(fn) : fn(mockEm),
    ),
  }
})

import { createCapturingKysely } from '../../lib/__tests__/helpers/capturingKysely'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { GET as listQuotes } from '@open-mercato/core/modules/sales/api/portal/quotes/route'
import { GET as getQuote } from '@open-mercato/core/modules/sales/api/portal/quotes/[id]/route'
import { POST as acceptQuote } from '@open-mercato/core/modules/sales/api/portal/quotes/[id]/accept/route'
import { POST as startPortalVisit } from '@open-mercato/core/modules/sales/api/portal/quotes/[id]/views/route'
import { POST as objectPortalTracking } from '@open-mercato/core/modules/sales/api/portal/quotes/[id]/objections/route'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'
const VIEW_ID = '55555555-5555-4555-8555-555555555555'
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const auth = {
  sub: USER,
  sid: 'session',
  type: 'customer',
  tenantId: TENANT,
  orgId: ORG,
  email: 'buyer@example.com',
  displayName: 'Buyer',
  customerEntityId: 'company',
  personEntityId: 'person',
  resolvedFeatures: [],
}

const visibility = { tenantId: TENANT, organizationId: ORG, $or: [{ customerEntityId: 'person' }] }

const sentQuote = {
  id: QUOTE_ID,
  tenantId: TENANT,
  organizationId: ORG,
  quoteNumber: 'SQ-1',
  status: 'sent',
  sentAt: new Date('2026-12-01T10:00:00.000Z'),
  validUntil: new Date('2099-01-01T00:00:00.000Z'),
  grandTotalGrossAmount: '100.00',
  currencyCode: 'EUR',
}

const params = { params: Promise.resolve({ id: QUOTE_ID }) }

function getRequest(url: string, headers: Record<string, string> = {}) {
  return new Request(url, { method: 'GET', headers })
}

function postRequest(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'user-agent': CHROME, ...headers },
    body: JSON.stringify(body),
  })
}

const base = `http://localhost/api/sales/portal/quotes/${QUOTE_ID}`

type RouteCall = () => Promise<Response>

const routeCalls: Array<[string, RouteCall]> = [
  ['list', () => listQuotes(getRequest('http://localhost/api/sales/portal/quotes'))],
  ['detail', () => getQuote(getRequest(base), params)],
  ['accept', () => acceptQuote(postRequest(`${base}/accept`, {}), params)],
  ['views', () => startPortalVisit(postRequest(`${base}/views`, { activeSeconds: 2, tabSeconds: 3, maxScrollPercent: 10 }), params)],
  ['objections', () => objectPortalTracking(postRequest(`${base}/objections`, {}), params)],
]

beforeEach(() => {
  jest.clearAllMocks()
  mockAuthResolution.current = { status: 'ok', auth }
  mockServices.rbac = mockRbac
  mockModuleEnabled.registry = false
  mockModuleEnabled.enabled = true
  mockLock.impl = null
  mockRequireCustomerFeature.mockResolvedValue(undefined)
  mockRbac.userHasAllFeatures.mockResolvedValue(true)
  mockResolveViewer.mockResolvedValue({
    tenantId: TENANT,
    orgId: ORG,
    customerUserId: USER,
    personEntityId: 'person',
    customerEntityId: 'company',
    email: 'buyer@example.com',
    displayName: 'Buyer From DB',
  })
  mockBuildFilter.mockResolvedValue(visibility)
  mockFindOne.mockImplementation(async (_em: unknown, entity: { name?: string }) =>
    entity?.name === 'SalesQuote' ? sentQuote : null,
  )
  mockFindMany.mockResolvedValue([])
  mockEnforceRateLimits.mockResolvedValue(null)
  mockCheckRateLimit.mockResolvedValue(null)
  mockStoreObjection.mockResolvedValue(0)
  mockTransactional.mockImplementation(async (work: (trx: unknown) => Promise<unknown>) => work({ trx: true }))
  mockEm.fork = () => ({ transactional: mockTransactional })
  mockEm.count = jest.fn(async () => 1)
  mockAcceptSentQuote.mockResolvedValue({ quote: sentQuote, orderId: 'order-1' })
  mockFinishAcceptance.mockResolvedValue({ orderId: 'order-1', orderNumber: 'SO-1' })
  mockRecordVisitStart.mockResolvedValue(
    NextResponse.json({ viewId: VIEW_ID, secret: 's', pulseSeconds: 10 }, { status: 201 }),
  )
})

describe('portal quote routes: authentication and features', () => {
  test.each(routeCalls)('%s answers 401 without a customer session', async (_name, call) => {
    mockAuthResolution.current = { status: 'ok', auth: null }
    const response = await call()
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({ error: 'Sign in to the customer portal to continue.' })
  })

  test.each(routeCalls)('%s answers 503 when the session cannot be validated', async (_name, call) => {
    mockAuthResolution.current = { status: 'error', auth: null }
    expect((await call()).status).toBe(503)
  })

  test.each(routeCalls)('%s answers 403 without the portal feature', async (_name, call) => {
    mockRequireCustomerFeature.mockRejectedValue(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
    const response = await call()
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'You do not have permission to do this in the customer portal.',
    })
  })

  test.each(routeCalls)('%s answers 404 when customer_accounts is disabled', async (_name, call) => {
    mockModuleEnabled.registry = true
    mockModuleEnabled.enabled = false
    expect((await call()).status).toBe(404)
    expect(mockRequireCustomerFeature).not.toHaveBeenCalled()
  })

  test.each(routeCalls)('%s answers 503 when the customer RBAC service is not registered', async (_name, call) => {
    mockServices.rbac = null
    expect((await call()).status).toBe(503)
  })

  test('view routes require portal.quotes.view and accept requires portal.quotes.accept', async () => {
    for (const [name, call] of routeCalls) {
      mockRequireCustomerFeature.mockClear()
      await call()
      const expected = name === 'accept' ? ['portal.quotes.accept'] : ['portal.quotes.view']
      expect(mockRequireCustomerFeature).toHaveBeenCalledWith(auth, expected, mockRbac)
    }
  })
})

describe('GET /api/sales/portal/quotes', () => {
  test('passes an encryption outage through as a retryable 503', async () => {
    mockFindMany.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 20 }))
    const response = await listQuotes(getRequest('http://localhost/api/sales/portal/quotes'))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('20')
  })

  test('lists sent quotes visible to the user, newest first, scoped to tenant and organization', async () => {
    mockFindMany.mockResolvedValueOnce([sentQuote])
    const response = await listQuotes(getRequest('http://localhost/api/sales/portal/quotes?page=2&pageSize=5'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          id: QUOTE_ID,
          quoteNumber: 'SQ-1',
          status: 'sent',
          sentAt: '2026-12-01T10:00:00.000Z',
          validUntil: '2099-01-01T00:00:00.000Z',
          grandTotalGrossAmount: '100.00',
          currencyCode: 'EUR',
          isExpired: false,
        },
      ],
      total: 1,
      page: 2,
      pageSize: 5,
    })
    const [, , where, options, scope] = mockFindMany.mock.calls[0]
    expect(where).toEqual({
      $and: [{ tenantId: TENANT, organizationId: ORG, deletedAt: null, sentAt: { $ne: null } }, visibility],
    })
    expect(options).toEqual({
      fields: ['id', 'quoteNumber', 'status', 'sentAt', 'validUntil', 'grandTotalGrossAmount', 'currencyCode'],
      orderBy: { sentAt: 'desc', id: 'desc' },
      limit: 5,
      offset: 5,
    })
    expect(scope).toEqual({ tenantId: TENANT, organizationId: ORG })
  })

  test('a user with no visibility branch gets an empty list without a query', async () => {
    mockBuildFilter.mockResolvedValueOnce(null)
    const response = await listQuotes(getRequest('http://localhost/api/sales/portal/quotes'))
    await expect(response.json()).resolves.toEqual({ items: [], total: 0, page: 1, pageSize: 20 })
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  test('rejects a page size above the limit', async () => {
    const response = await listQuotes(getRequest('http://localhost/api/sales/portal/quotes?pageSize=500'))
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Invalid query parameters.' })
  })
})

describe('GET /api/sales/portal/quotes/[id]', () => {
  test('answers 404 for a quote not addressed to the user', async () => {
    mockFindOne.mockResolvedValue(null)
    const response = await getQuote(getRequest(base), params)
    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toEqual({ error: 'Quote not found.' })
  })

  test('returns the quote with canAccept and the portal tracking block for this user', async () => {
    const { db, queries } = createCapturingKysely(() => [
      { tracking_mode: 'notice', retention_days: 90, privacy_policy_url: null, objected: false },
    ])
    mockEm.getKysely = () => db
    const response = await getQuote(getRequest(base), params)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ id: QUOTE_ID, canAccept: true, isExpired: false, quote: { quoteNumber: 'SQ-1' } })
    expect(body.viewTracking).toEqual({ mode: 'off', controllerName: '', privacyPolicyUrl: null, retentionDays: 90, objected: false })
    expect(queries[0].parameters).toContain(USER)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(USER, ['portal.quotes.accept'], { tenantId: TENANT, organizationId: ORG })
  })

  test('passes an encryption outage through as a retryable 503', async () => {
    mockFindOne.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 20 }))
    const response = await getQuote(getRequest(base), params)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('20')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual(expect.objectContaining({ code: 'ENCRYPTION_UNAVAILABLE' }))
  })

  test('answers any other typed error with the generic failure', async () => {
    mockFindOne.mockRejectedValueOnce(new CrudHttpError(409, { error: 'internal detail' }))
    const response = await getQuote(getRequest(base), params)
    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Failed to load quote.' })
  })

  test('canAccept is false without portal.quotes.accept or for an expired quote', async () => {
    const { db } = createCapturingKysely(() => [])
    mockEm.getKysely = () => db
    mockRbac.userHasAllFeatures.mockResolvedValueOnce(false)
    expect((await (await getQuote(getRequest(base), params)).json()).canAccept).toBe(false)
    mockFindOne.mockImplementation(async (_em: unknown, entity: { name?: string }) =>
      entity?.name === 'SalesQuote' ? { ...sentQuote, validUntil: new Date('2020-01-01T00:00:00.000Z') } : null,
    )
    const expired = await (await getQuote(getRequest(base), params)).json()
    expect(expired.canAccept).toBe(false)
    expect(expired.isExpired).toBe(true)
  })

  test('answers 404 when the user has no visibility branch', async () => {
    mockBuildFilter.mockResolvedValueOnce(null)
    expect((await getQuote(getRequest(base), params)).status).toBe(404)
  })

  test('answers 404 for a malformed id', async () => {
    const response = await getQuote(getRequest(base), { params: Promise.resolve({ id: 'nope' }) })
    expect(response.status).toBe(404)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  test('looks the quote up inside the visibility filter', async () => {
    await getQuote(getRequest(base), params)
    const quoteCall = mockFindOne.mock.calls.find(([, entity]) => (entity as { name?: string })?.name === 'SalesQuote')
    expect(quoteCall?.[2]).toEqual({
      $and: [{ id: QUOTE_ID, tenantId: TENANT, organizationId: ORG, deletedAt: null, sentAt: { $ne: null } }, visibility],
    })
    expect(quoteCall?.[4]).toEqual({ tenantId: TENANT, organizationId: ORG })
  })
})

describe('POST /api/sales/portal/quotes/[id]/accept', () => {
  test('converts the quote through the shared acceptance path with the portal locator', async () => {
    const response = await acceptQuote(postRequest(`${base}/accept`, {}), params)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ orderId: 'order-1', orderNumber: 'SO-1' })
    expect(mockAcceptSentQuote).toHaveBeenCalledWith(
      { trx: true },
      { kind: 'portal', quoteId: QUOTE_ID, auth },
      { tenantId: TENANT, organizationId: ORG },
      expect.objectContaining({ commandBus: mockCommandBus }),
    )
    expect(mockFinishAcceptance).toHaveBeenCalledWith(expect.anything(), { quote: sentQuote, orderId: 'order-1' })
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ keyPrefix: 'sales_quote_portal_accept' }),
      USER,
      expect.any(String),
    )
  })

  test('rejects a cross-site request before authentication', async () => {
    const response = await acceptQuote(postRequest(`${base}/accept`, {}, { 'sec-fetch-site': 'cross-site' }), params)
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Cross-site quote acceptance is not allowed.' })
    expect(mockAcceptSentQuote).not.toHaveBeenCalled()
  })

  test('passes acceptance errors through with their status', async () => {
    mockAcceptSentQuote.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Quote not found.' }))
    const response = await acceptQuote(postRequest(`${base}/accept`, {}), params)
    expect(response.status).toBe(404)
    mockAcceptSentQuote.mockRejectedValueOnce(new CrudHttpError(400, { error: 'This quote has expired.' }))
    expect((await acceptQuote(postRequest(`${base}/accept`, {}), params)).status).toBe(400)
  })

  test('passes an encryption outage through with Retry-After and no-store', async () => {
    mockAcceptSentQuote.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 20 }))
    const response = await acceptQuote(postRequest(`${base}/accept`, {}), params)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('20')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  test('a rate-limited user gets the limiter response', async () => {
    mockCheckRateLimit.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests.' }, { status: 429 }))
    expect((await acceptQuote(postRequest(`${base}/accept`, {}), params)).status).toBe(429)
    expect(mockAcceptSentQuote).not.toHaveBeenCalled()
  })
})

describe('POST /api/sales/portal/quotes/[id]/views', () => {
  const startBody = { activeSeconds: 2, tabSeconds: 3, maxScrollPercent: 10 }

  test('records the visit on the portal channel with the portal user and the stored display name', async () => {
    const response = await startPortalVisit(postRequest(`${base}/views`, startBody), params)
    expect(response.status).toBe(201)
    expect(mockRecordVisitStart).toHaveBeenCalledWith(
      expect.objectContaining({
        quote: sentQuote,
        channel: 'portal',
        customerUserId: USER,
        viewerLabel: 'Buyer From DB',
        viewerPersonEntityId: 'person',
        viewerClass: 'human',
      }),
    )
  })

  test('answers 404 for a quote not addressed to the user', async () => {
    mockFindOne.mockResolvedValue(null)
    expect((await startPortalVisit(postRequest(`${base}/views`, startBody), params)).status).toBe(404)
    expect(mockRecordVisitStart).not.toHaveBeenCalled()
  })

  test('rejects an invalid payload', async () => {
    const response = await startPortalVisit(postRequest(`${base}/views`, { ...startBody, maxScrollPercent: 500 }), params)
    expect(response.status).toBe(400)
    expect(mockRecordVisitStart).not.toHaveBeenCalled()
  })

  test('rejects a cross-site request', async () => {
    const response = await startPortalVisit(postRequest(`${base}/views`, startBody, { 'sec-fetch-site': 'cross-site' }), params)
    expect(response.status).toBe(403)
  })
})

describe('portal quote tracking writes: per-user limit', () => {
  const startBody = { activeSeconds: 2, tabSeconds: 3, maxScrollPercent: 10 }
  const trackingCalls: Array<[string, RouteCall]> = [
    ['views', () => startPortalVisit(postRequest(`${base}/views`, startBody), params)],
    ['objections', () => objectPortalTracking(postRequest(`${base}/objections`, {}), params)],
  ]

  test.each(trackingCalls)('%s applies the per-user limit keyed by auth.sub first', async (_name, call) => {
    await call()
    const [, firstRules] = mockEnforceRateLimits.mock.calls[0] as [unknown, Array<{ key: string; failClosed: boolean; config: { keyPrefix: string } }>]
    expect(firstRules.map((rule) => [rule.config.keyPrefix, rule.key, rule.failClosed])).toEqual([
      ['sales_quote_view_portal_user', USER, false],
    ])
  })

  test.each(trackingCalls)('%s stops before any database lookup when the user is limited', async (_name, call) => {
    mockEnforceRateLimits.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests.' }, { status: 429 }))
    expect((await call()).status).toBe(429)
    expect(mockResolveViewer).not.toHaveBeenCalled()
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(mockRecordVisitStart).not.toHaveBeenCalled()
    expect(mockStoreObjection).not.toHaveBeenCalled()
  })
})

describe('POST /api/sales/portal/quotes/[id]/objections', () => {
  test('stores a portal objection for the signed-in user and answers 204', async () => {
    const response = await objectPortalTracking(postRequest(`${base}/objections`, {}), params)
    expect(response.status).toBe(204)
    expect(mockStoreObjection).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT,
      organizationId: ORG,
      quoteId: QUOTE_ID,
      channel: 'portal',
      customerUserId: USER,
    })
  })

  test('answers 404 for a quote not addressed to the user', async () => {
    mockFindOne.mockResolvedValue(null)
    expect((await objectPortalTracking(postRequest(`${base}/objections`, {}), params)).status).toBe(404)
    expect(mockStoreObjection).not.toHaveBeenCalled()
  })

  test('answers 503 when the lock is unavailable or the write fails', async () => {
    mockLock.impl = async () => {
      throw new AdvisoryLockUnavailableError('deadline', 'sales:quote-view')
    }
    expect((await objectPortalTracking(postRequest(`${base}/objections`, {}), params)).status).toBe(503)
    mockLock.impl = null
    mockStoreObjection.mockRejectedValueOnce(new Error('db down'))
    expect((await objectPortalTracking(postRequest(`${base}/objections`, {}), params)).status).toBe(503)
  })

  test('passes an encryption outage through with Retry-After', async () => {
    mockStoreObjection.mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 20 }))
    const response = await objectPortalTracking(postRequest(`${base}/objections`, {}), params)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('20')
  })
})
