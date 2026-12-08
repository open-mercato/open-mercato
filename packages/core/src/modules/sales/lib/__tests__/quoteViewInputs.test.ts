import { readBoundedJsonBody, QUOTE_VIEW_BODY_LIMIT_BYTES } from '../quoteViewBody'
import {
  discardRateLimitRules,
  enforceQuoteViewRateLimits,
  objectionRateLimitRules,
  portalUserRateLimitRules,
  pulseRateLimitRules,
  startRateLimitRules,
} from '../quoteViewRateLimits'
import {
  quoteCustomerSettingsUpdateSchema,
  quoteViewListQuerySchema,
  quoteViewStartSchema,
} from '../../data/validators'

const TOKEN = '66666666-6666-4666-8666-666666666666'
const QUOTE_ID = '33333333-3333-4333-8333-333333333333'
const VIEW_ID = '44444444-4444-4444-8444-444444444444'

function streamedRequest(chunks: string[], headers: Record<string, string> = {}): Request {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Request('http://localhost/api/sales/quote-views', {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
}

describe('bounded body reader', () => {
  test('rejects a declared Content-Length above the limit before reading', async () => {
    const request = new Request('http://localhost/x', {
      method: 'POST',
      headers: { 'content-length': String(QUOTE_VIEW_BODY_LIMIT_BYTES + 1) },
      body: '{}',
    })
    await expect(readBoundedJsonBody(request)).resolves.toEqual({ ok: false, reason: 'too_large' })
    expect(request.bodyUsed).toBe(false)
  })

  test('counts bytes of a chunked body and stops at the limit', async () => {
    const half = 'x'.repeat(QUOTE_VIEW_BODY_LIMIT_BYTES / 2)
    const request = streamedRequest([half, half, 'x'])
    await expect(readBoundedJsonBody(request)).resolves.toEqual({ ok: false, reason: 'too_large' })
  })

  test('parses a body at the limit and treats invalid JSON as undefined', async () => {
    await expect(readBoundedJsonBody(streamedRequest(['{"a":', '1}']))).resolves.toEqual({ ok: true, value: { a: 1 } })
    await expect(readBoundedJsonBody(streamedRequest(['{not json']))).resolves.toEqual({ ok: true, value: undefined })
  })
})

describe('rate limiter unavailable', () => {
  const translate = (_key: string, fallback?: string) => fallback ?? _key

  test('fail-closed rules answer 503 when no limiter service exists', async () => {
    const response = await enforceQuoteViewRateLimits(null, startRateLimitRules({ quoteId: QUOTE_ID, clientIp: null }), translate)
    expect(response?.status).toBe(503)
    expect(response?.headers.get('Cache-Control')).toBe('no-store')
  })

  test('fail-closed rules pass when rate limiting is disabled', async () => {
    const previous = process.env.RATE_LIMIT_ENABLED
    process.env.RATE_LIMIT_ENABLED = 'false'
    try {
      const response = await enforceQuoteViewRateLimits(null, startRateLimitRules({ quoteId: QUOTE_ID, clientIp: null }), translate)
      expect(response).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.RATE_LIMIT_ENABLED
      else process.env.RATE_LIMIT_ENABLED = previous
    }
  })

  test('fail-open rules pass when no limiter service exists', async () => {
    const response = await enforceQuoteViewRateLimits(null, pulseRateLimitRules({ viewId: VIEW_ID, clientIp: null }), translate)
    expect(response).toBeNull()
  })
})

describe('rate limit rule selection', () => {
  test('an unknown token is limited only by a known IP and never by a shared key', () => {
    expect(startRateLimitRules({ quoteId: null, clientIp: null })).toEqual([])
    const rules = startRateLimitRules({ quoteId: null, clientIp: '203.0.113.5' })
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({ key: '203.0.113.5', failClosed: true })
    expect(rules[0].config.keyPrefix).toBe('sales_quote_view_unknown_token_ip')
  })

  test('a resolved start is keyed by quote id, plus the IP when known, and fails closed', () => {
    expect(startRateLimitRules({ quoteId: QUOTE_ID, clientIp: null }).map((rule) => rule.key)).toEqual([QUOTE_ID])
    const rules = startRateLimitRules({ quoteId: QUOTE_ID, clientIp: '203.0.113.5' })
    expect(rules.map((rule) => [rule.config.keyPrefix, rule.key, rule.failClosed])).toEqual([
      ['sales_quote_view_start', QUOTE_ID, true],
      ['sales_quote_view_start_ip', '203.0.113.5', true],
    ])
    expect(rules[0].config).toMatchObject({ points: 10, duration: 60, blockDuration: 60 })
  })

  test('objections are keyed by quote id only', () => {
    const rules = objectionRateLimitRules({ quoteId: QUOTE_ID, clientIp: '203.0.113.5' })
    expect(rules.map((rule) => [rule.config.keyPrefix, rule.key, rule.failClosed])).toEqual([
      ['sales_quote_view_objection', QUOTE_ID, true],
    ])
  })

  test('discard of an unknown visit falls under the pulse IP ceiling, a known one under the objection limit', () => {
    expect(discardRateLimitRules({ quoteId: null, clientIp: null })).toEqual([])
    expect(
      discardRateLimitRules({ quoteId: null, clientIp: '203.0.113.5' }).map((rule) => [rule.config.keyPrefix, rule.failClosed]),
    ).toEqual([['sales_quote_view_pulse_ip', false]])
    expect(
      discardRateLimitRules({ quoteId: QUOTE_ID, clientIp: '203.0.113.5' }).map((rule) => [rule.config.keyPrefix, rule.key]),
    ).toEqual([['sales_quote_view_objection', QUOTE_ID]])
  })

  test('pulses fail open and are keyed by view id plus a known IP', () => {
    const rules = pulseRateLimitRules({ viewId: VIEW_ID, clientIp: '203.0.113.5' })
    expect(rules.map((rule) => [rule.config.keyPrefix, rule.key, rule.failClosed])).toEqual([
      ['sales_quote_view_pulse', VIEW_ID, false],
      ['sales_quote_view_pulse_ip', '203.0.113.5', false],
    ])
    expect(pulseRateLimitRules({ viewId: VIEW_ID, clientIp: null })).toHaveLength(1)
  })

  test('portal writes are capped per customer user with a generous fail-open limit', () => {
    const rules = portalUserRateLimitRules({ customerUserId: TOKEN })
    expect(rules.map((rule) => [rule.config.keyPrefix, rule.key, rule.failClosed])).toEqual([
      ['sales_quote_view_portal_user', TOKEN, false],
    ])
    expect(rules[0].config).toMatchObject({ points: 60, duration: 60 })
  })

  test('the portal user limit reads its env overrides', () => {
    const previous = {
      points: process.env.RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_POINTS,
      duration: process.env.RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_DURATION,
      blockDuration: process.env.RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_BLOCK_DURATION,
    }
    process.env.RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_POINTS = '5'
    process.env.RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_DURATION = '30'
    process.env.RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_BLOCK_DURATION = '120'
    try {
      expect(portalUserRateLimitRules({ customerUserId: TOKEN })[0].config).toMatchObject({
        points: 5,
        duration: 30,
        blockDuration: 120,
      })
    } finally {
      for (const [suffix, value] of [
        ['POINTS', previous.points],
        ['DURATION', previous.duration],
        ['BLOCK_DURATION', previous.blockDuration],
      ] as const) {
        const name = `RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_${suffix}`
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })

  test('the portal user limit passes when no limiter service exists', async () => {
    const translate = (_key: string, fallback?: string) => fallback ?? _key
    const response = await enforceQuoteViewRateLimits(null, portalUserRateLimitRules({ customerUserId: TOKEN }), translate)
    expect(response).toBeNull()
  })
})

describe('quote view validators', () => {
  test('start clamps long-open tabs instead of rejecting them', () => {
    const parsed = quoteViewStartSchema.parse({ token: TOKEN, activeSeconds: 9000, tabSeconds: 12000, maxScrollPercent: 30 })
    expect(parsed.activeSeconds).toBe(3600)
    expect(parsed.tabSeconds).toBe(3600)
  })

  test('start rejects negative counters and a scroll above 100', () => {
    expect(quoteViewStartSchema.safeParse({ token: TOKEN, activeSeconds: -1, tabSeconds: 0, maxScrollPercent: 0 }).success).toBe(false)
    expect(quoteViewStartSchema.safeParse({ token: TOKEN, activeSeconds: 0, tabSeconds: 0, maxScrollPercent: 101 }).success).toBe(false)
  })

  test('the list query accepts the document form and the access-request form', () => {
    expect(quoteViewListQuerySchema.parse({ documentKind: 'quote', documentId: QUOTE_ID })).toMatchObject({ page: 1, pageSize: 20 })
    expect(quoteViewListQuerySchema.parse({ customerUserId: VIEW_ID, pageSize: '50' })).toMatchObject({ pageSize: 50 })
    expect(quoteViewListQuerySchema.safeParse({ documentKind: 'quote' }).success).toBe(false)
    expect(quoteViewListQuerySchema.safeParse({ documentKind: 'quote', documentId: QUOTE_ID, pageSize: 101 }).success).toBe(false)
  })

  test('settings accept https privacy links only and turn an empty link into null', () => {
    const base = { trackingMode: 'notice', retentionDays: 180 }
    expect(quoteCustomerSettingsUpdateSchema.parse({ ...base, privacyPolicyUrl: '' }).privacyPolicyUrl).toBeNull()
    expect(quoteCustomerSettingsUpdateSchema.parse({ ...base, privacyPolicyUrl: 'https://example.com/privacy' }).privacyPolicyUrl).toBe(
      'https://example.com/privacy',
    )
    for (const invalid of ['http://example.com/privacy', 'javascript:alert(1)', 'https://user:pass@example.com', `https://example.com/${'a'.repeat(2048)}`]) {
      expect(quoteCustomerSettingsUpdateSchema.safeParse({ ...base, privacyPolicyUrl: invalid }).success).toBe(false)
    }
  })

  test('settings keep retention within 30..1095 days and accept portal links', () => {
    expect(quoteCustomerSettingsUpdateSchema.safeParse({ trackingMode: 'off', retentionDays: 29 }).success).toBe(false)
    expect(quoteCustomerSettingsUpdateSchema.safeParse({ trackingMode: 'off', retentionDays: 1096 }).success).toBe(false)
    expect(quoteCustomerSettingsUpdateSchema.safeParse({ trackingMode: 'off', retentionDays: 30 }).success).toBe(true)
    const portal = quoteCustomerSettingsUpdateSchema.safeParse({ trackingMode: 'off', retentionDays: 30, portalLinksEnabled: true })
    expect(portal.success).toBe(true)
    expect(quoteCustomerSettingsUpdateSchema.safeParse({ trackingMode: 'off', retentionDays: 30, portalLinksEnabled: false }).success).toBe(true)
  })
})
