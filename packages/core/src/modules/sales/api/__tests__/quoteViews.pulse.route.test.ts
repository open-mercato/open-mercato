/** @jest-environment node */

import { NextResponse } from 'next/server'

const mockEm: Record<string, unknown> = {}
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => (token === 'em' ? mockEm : null),
  })),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ratelimit/helpers'),
  checkRateLimit: jest.fn(async () => null),
  getClientIp: jest.fn(() => '203.0.113.7'),
}))

jest.mock('@open-mercato/core/bootstrap', () => ({
  getCachedRateLimiterService: jest.fn(() => ({ trustProxyDepth: 0 })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => ({ reportError: mockReportError })),
}))

jest.mock('@open-mercato/core/modules/sales/lib/quoteViewTracking', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/sales/lib/quoteViewTracking')
  return {
    ...actual,
    applyQuoteViewPulse: jest.fn(async () => true),
  }
})

import { POST as pulseVisit } from '@open-mercato/core/modules/sales/api/quote-views/[viewId]/pulse/route'
import { checkRateLimit } from '@open-mercato/shared/lib/ratelimit/helpers'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { applyQuoteViewPulse, hashQuoteViewSecret } from '@open-mercato/core/modules/sales/lib/quoteViewTracking'

const VIEW_ID = '44444444-4444-4444-8444-444444444444'
const SECRET = 'a'.repeat(43)
const pulseBody = { secret: SECRET, activeSeconds: 12, tabSeconds: 20, maxScrollPercent: 55 }

function pulse(viewId: string, body: Record<string, unknown> = pulseBody, headers: Record<string, string> = {}) {
  return pulseVisit(
    new Request(`http://localhost/api/sales/quote-views/${viewId}/pulse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
      body: JSON.stringify(body),
    }),
    { params: { viewId } },
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(applyQuoteViewPulse as jest.Mock).mockResolvedValue(true)
  ;(checkRateLimit as jest.Mock).mockResolvedValue(null)
  ;(getCachedRateLimiterService as jest.Mock).mockReturnValue({ trustProxyDepth: 0 })
})

describe('POST /api/sales/quote-views/[viewId]/pulse', () => {
  test('applies the pulse with the hashed secret and the reported counters', async () => {
    const response = await pulse(VIEW_ID, { ...pulseBody, printed: true })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ accepted: true })
    expect(applyQuoteViewPulse).toHaveBeenCalledWith(mockEm, {
      viewId: VIEW_ID,
      secretHash: hashQuoteViewSecret(SECRET),
      activeSeconds: 12,
      tabSeconds: 20,
      maxScrollPercent: 55,
      printed: true,
    })
  })

  test('answers accepted: false when the visit or secret does not match', async () => {
    ;(applyQuoteViewPulse as jest.Mock).mockResolvedValueOnce(false)
    const response = await pulse(VIEW_ID)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ accepted: false })
  })

  test('answers accepted: false for an invalid view id without rate limiting or writing', async () => {
    const response = await pulse('not-a-uuid')
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ accepted: false })
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(applyQuoteViewPulse).not.toHaveBeenCalled()
  })

  test('checks the per-visit and per-IP pulse limits, both failing open', async () => {
    await pulse(VIEW_ID)
    const calls = (checkRateLimit as jest.Mock).mock.calls
    expect(calls.map(([, config, key]) => [config.keyPrefix, key])).toEqual([
      ['sales_quote_view_pulse', VIEW_ID],
      ['sales_quote_view_pulse_ip', '203.0.113.7'],
    ])
    calls.forEach(([, , , , options]) => expect(options).toEqual({}))
  })

  test('returns the rate-limit response without writing when a limit is hit', async () => {
    ;(checkRateLimit as jest.Mock).mockResolvedValueOnce(
      NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
    )
    const response = await pulse(VIEW_ID)
    expect(response.status).toBe(429)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(applyQuoteViewPulse).not.toHaveBeenCalled()
  })

  test('still applies the pulse when no rate limiter is configured', async () => {
    ;(getCachedRateLimiterService as jest.Mock).mockReturnValueOnce(null)
    const response = await pulse(VIEW_ID)
    expect(response.status).toBe(200)
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(applyQuoteViewPulse).toHaveBeenCalledTimes(1)
  })

  test('answers 503 and reports the failure when the database write throws', async () => {
    const failure = new Error('connection reset')
    ;(applyQuoteViewPulse as jest.Mock).mockRejectedValueOnce(failure)
    const response = await pulse(VIEW_ID)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    await expect(response.json()).resolves.toEqual({ error: 'The visit could not be updated.' })
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'sales', code: 'sales.quote_view_pulse_failed' })
  })

  test('rejects cross-site requests and malformed bodies before touching the database', async () => {
    expect((await pulse(VIEW_ID, pulseBody, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await pulse(VIEW_ID, { ...pulseBody, secret: 'short' })).status).toBe(400)
    expect(applyQuoteViewPulse).not.toHaveBeenCalled()
  })
})
