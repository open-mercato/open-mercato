/** @jest-environment node */

const mockEm: Record<string, unknown> = {}
const mockQuote: { current: Record<string, unknown> | null } = { current: null }
const mockSettings: { current: Record<string, unknown> | null } = { current: null }
const mockLock: { impl: ((fn: (txEm: unknown) => Promise<unknown>) => Promise<unknown>) | null } = { impl: null }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'em' ? mockEm : null),
  })),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers'),
  checkRateLimit: jest.fn(async () => null),
  getClientIp: jest.fn(() => null),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => ({ trustProxyDepth: 0 })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: { name?: string }, where?: { deletedAt?: unknown }) => {
    if (entity?.name === 'SalesQuote') {
      const quote = mockQuote.current as { deletedAt?: Date | null } | null
      if (quote && where && 'deletedAt' in where && where.deletedAt === null && quote.deletedAt) return null
      return mockQuote.current
    }
    if (entity?.name === 'SalesQuoteCustomerSettings') return mockSettings.current
    return null
  }),
  findWithDecryption: jest.fn(async () => []),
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

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewRetention', () => ({
  maybeEnqueueQuoteViewPurge: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/sales/events', () => ({
  emitSalesEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewTracking', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/sales/lib/quoteViewTracking')
  return {
    ...actual,
    startQuoteVisit: jest.fn(),
    storeObjectionAndDiscardOpenVisits: jest.fn(async () => 0),
    findQuoteViewForDiscard: jest.fn(async () => null),
  }
})

import { z } from 'zod'
import { POST as startVisit, openApi as quoteViewsOpenApi } from '@open-mercato/core/modules/sales/api/quote-views/route'
import { POST as objectToTracking } from '@open-mercato/core/modules/sales/api/quote-views/objections/route'
import { POST as discardVisit } from '@open-mercato/core/modules/sales/api/quote-views/[viewId]/discard/route'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { emitSalesEvent } from '@open-mercato/core/modules/sales/events'
import { maybeEnqueueQuoteViewPurge } from '@open-mercato/core/modules/sales/lib/quoteViewRetention'
import {
  findQuoteViewForDiscard,
  hashQuoteViewSecret,
  startQuoteVisit,
  storeObjectionAndDiscardOpenVisits,
} from '@open-mercato/core/modules/sales/lib/quoteViewTracking'

const TOKEN = '66666666-6666-4666-8666-666666666666'
const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
const VIEW_ID = '44444444-4444-4444-8444-444444444444'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET = 'a'.repeat(43)
const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function request(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'user-agent': CHROME, ...headers },
    body: JSON.stringify(body),
  })
}

const startBody = { token: TOKEN, activeSeconds: 4, tabSeconds: 6, maxScrollPercent: 30 }

function startRequest(body: Record<string, unknown> = startBody, headers: Record<string, string> = {}) {
  return startVisit(request('http://localhost/api/sales/quote-views', body, headers))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLock.impl = null
  mockQuote.current = {
    id: QUOTE_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    sentAt: new Date('2026-12-01T10:00:00.000Z'),
    deletedAt: null,
  }
  mockSettings.current = { id: 'settings', trackingMode: 'notice', retentionDays: 180, privacyPolicyUrl: null }
  ;(startQuoteVisit as jest.Mock).mockResolvedValue({ outcome: 'created', viewId: VIEW_ID, secret: SECRET, isFirstView: true })
})

describe('POST /api/sales/quote-views (start)', () => {
  test('records a human visit, emits sales.quote.viewed and returns the visit secret', async () => {
    const response = await startRequest()
    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ viewId: VIEW_ID, secret: SECRET, pulseSeconds: 10 })
    expect(startQuoteVisit).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ channel: 'public_link', recordingMode: 'notice', printed: false }),
    )
    expect(emitSalesEvent).toHaveBeenCalledWith(
      'sales.quote.viewed',
      { quoteId: QUOTE_ID, viewId: VIEW_ID, channel: 'public_link', isFirstView: true, organizationId: ORG_ID, tenantId: TENANT_ID },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(maybeEnqueueQuoteViewPurge).toHaveBeenCalledTimes(1)
  })

  test.each<[string, () => void, Record<string, unknown>, Record<string, string>]>([
    ['tracking is off', () => { mockSettings.current = null }, startBody, {}],
    ['consent mode without consent', () => { mockSettings.current = { trackingMode: 'consent', retentionDays: 180 } }, startBody, {}],
    ['a bot user agent', () => undefined, startBody, { 'user-agent': 'Googlebot/2.1' }],
    ['the webdriver flag', () => undefined, { ...startBody, webdriver: true }, {}],
    ['a quote that was never sent', () => { mockQuote.current = { ...mockQuote.current, sentAt: null } }, startBody, {}],
  ])('answers 204 without recording for %s', async (_label, arrange, body, headers) => {
    arrange()
    const response = await startRequest(body, headers)
    expect(response.status).toBe(204)
    expect(startQuoteVisit).not.toHaveBeenCalled()
    expect(emitSalesEvent).not.toHaveBeenCalled()
    expect(maybeEnqueueQuoteViewPurge).toHaveBeenCalledTimes(1)
  })

  test('consent mode records with consent', async () => {
    mockSettings.current = { trackingMode: 'consent', retentionDays: 180 }
    const response = await startRequest({ ...startBody, consent: true, printed: true })
    expect(response.status).toBe(201)
    expect(startQuoteVisit).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({ recordingMode: 'consent', printed: true }),
    )
  })

  test('answers 204 and emits nothing when the cap is reached or an objection exists', async () => {
    ;(startQuoteVisit as jest.Mock).mockResolvedValueOnce({ outcome: 'cap_reached' })
    expect((await startRequest()).status).toBe(204)
    ;(startQuoteVisit as jest.Mock).mockResolvedValueOnce({ outcome: 'objected' })
    expect((await startRequest()).status).toBe(204)
    expect(emitSalesEvent).not.toHaveBeenCalled()
  })

  test('answers 204 without a purge claim when the advisory lock is unavailable', async () => {
    mockLock.impl = async () => {
      throw new AdvisoryLockUnavailableError('commit_unknown', `sales_quote_view:${QUOTE_ID}`)
    }
    const response = await startRequest()
    expect(response.status).toBe(204)
    expect(emitSalesEvent).not.toHaveBeenCalled()
    expect(maybeEnqueueQuoteViewPurge).not.toHaveBeenCalled()
  })

  test('passes an encryption outage through as a retryable 503', async () => {
    ;(startQuoteVisit as jest.Mock).mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 30 }))
    const response = await startRequest()
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual(expect.objectContaining({ code: 'ENCRYPTION_UNAVAILABLE' }))
  })

  test('any other typed error still answers the generic 500', async () => {
    ;(startQuoteVisit as jest.Mock).mockRejectedValueOnce(new CrudHttpError(409, { error: 'internal detail' }))
    const response = await startRequest()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'The visit could not be recorded.' })
  })

  test('answers 404 for a deleted quote, like the public quote page', async () => {
    mockQuote.current = { ...mockQuote.current, deletedAt: new Date() }
    expect((await startRequest()).status).toBe(404)
    expect(startQuoteVisit).not.toHaveBeenCalled()
  })

  test('answers 404 for an unknown token, 403 cross-site and 413 for an oversized body', async () => {
    mockQuote.current = null
    expect((await startRequest()).status).toBe(404)
    expect((await startRequest(startBody, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    const oversized = await startVisit(
      new Request('http://localhost/api/sales/quote-views', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin', 'content-length': '9000' },
        body: '{}',
      }),
    )
    expect(oversized.status).toBe(413)
  })
})

describe('POST /api/sales/quote-views/objections', () => {
  test('stores a public-link objection under the per-quote lock', async () => {
    const response = await objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }))
    expect(response.status).toBe(204)
    expect(storeObjectionAndDiscardOpenVisits).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteId: QUOTE_ID,
      channel: 'public_link',
      customerUserId: null,
    })
  })

  test('answers 404 for an unknown token', async () => {
    mockQuote.current = null
    const response = await objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }))
    expect(response.status).toBe(404)
    expect(storeObjectionAndDiscardOpenVisits).not.toHaveBeenCalled()
  })

  test('answers 404 without storing an objection for a session of another tenant', async () => {
    const response = await objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }), {
      auth: {
        sub: 'foreign-user',
        tenantId: '99999999-9999-4999-8999-999999999999',
        orgId: '88888888-8888-4888-8888-888888888888',
      },
    })
    expect(response.status).toBe(404)
    expect(storeObjectionAndDiscardOpenVisits).not.toHaveBeenCalled()
  })

  test('stores the objection for a session of the quote tenant', async () => {
    const response = await objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }), {
      auth: { sub: 'own-user', tenantId: TENANT_ID, orgId: ORG_ID },
    })
    expect(response.status).toBe(204)
    expect(storeObjectionAndDiscardOpenVisits).toHaveBeenCalledTimes(1)
  })

  test('answers 503 when the advisory lock is unavailable', async () => {
    mockLock.impl = async () => {
      throw new AdvisoryLockUnavailableError('deadline', `sales_quote_view:${QUOTE_ID}`)
    }
    const response = await objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }))
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  test('passes an encryption outage through with Retry-After', async () => {
    ;(storeObjectionAndDiscardOpenVisits as jest.Mock).mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 15 }))
    const response = await objectToTracking(request('http://localhost/api/sales/quote-views/objections', { token: TOKEN }))
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('15')
    expect(await response.json()).toEqual(expect.objectContaining({ code: 'ENCRYPTION_UNAVAILABLE' }))
  })
})

describe('POST /api/sales/quote-views/[viewId]/discard', () => {
  const visit = {
    id: VIEW_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    quoteId: QUOTE_ID,
    channel: 'public_link',
    customerUserId: null,
    secretHash: hashQuoteViewSecret(SECRET),
  }

  function discard(secret: string) {
    return discardVisit(request(`http://localhost/api/sales/quote-views/${VIEW_ID}/discard`, { secret }), {
      params: { viewId: VIEW_ID },
    })
  }

  test('stores the objection for the visit quote and channel when the secret matches', async () => {
    ;(findQuoteViewForDiscard as jest.Mock).mockResolvedValueOnce(visit)
    expect((await discard(SECRET)).status).toBe(204)
    expect(storeObjectionAndDiscardOpenVisits).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      quoteId: QUOTE_ID,
      channel: 'public_link',
      customerUserId: null,
    })
  })

  test('a wrong secret for a known visit answers 204 without writing', async () => {
    ;(findQuoteViewForDiscard as jest.Mock).mockResolvedValueOnce(visit)
    expect((await discard('b'.repeat(43))).status).toBe(204)
    expect(storeObjectionAndDiscardOpenVisits).not.toHaveBeenCalled()
  })

  test('an unknown visit answers 404 without writing', async () => {
    const response = await discard(SECRET)
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(storeObjectionAndDiscardOpenVisits).not.toHaveBeenCalled()
  })

  test('a malformed visit id answers 404 without a lookup', async () => {
    const response = await discardVisit(
      request('http://localhost/api/sales/quote-views/not-a-uuid/discard', { secret: SECRET }),
      { params: { viewId: 'not-a-uuid' } },
    )
    expect(response.status).toBe(404)
    expect(findQuoteViewForDiscard).not.toHaveBeenCalled()
    expect(storeObjectionAndDiscardOpenVisits).not.toHaveBeenCalled()
  })

  test('answers 503 when the advisory lock is unavailable', async () => {
    ;(findQuoteViewForDiscard as jest.Mock).mockResolvedValueOnce(visit)
    mockLock.impl = async () => {
      throw new AdvisoryLockUnavailableError('transient_db', `sales_quote_view:${QUOTE_ID}`)
    }
    expect((await discard(SECRET)).status).toBe(503)
  })

  test('passes an encryption outage through with Retry-After', async () => {
    ;(findQuoteViewForDiscard as jest.Mock).mockResolvedValueOnce(visit)
    ;(storeObjectionAndDiscardOpenVisits as jest.Mock).mockRejectedValueOnce(new EncryptionUnavailableError({ retryAfterSeconds: 12 }))
    const response = await discard(SECRET)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('12')
  })
})

describe('GET /api/sales/quote-views OpenAPI doc', () => {
  test('documents the query as a flat object listing both forms', () => {
    const query = quoteViewsOpenApi.methods.GET?.query
    expect(query).toBeInstanceOf(z.ZodObject)
    const shape = (query as z.ZodObject).shape as Record<string, z.ZodType>
    expect(Object.keys(shape).sort()).toEqual(['customerUserId', 'documentId', 'documentKind', 'page', 'pageSize'])
    Object.values(shape).forEach((field) => {
      expect(field.isOptional()).toBe(true)
      expect(field.description).toEqual(expect.any(String))
    })
  })
})
