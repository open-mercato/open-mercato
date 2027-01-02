/** @jest-environment node */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import type { Module, ModuleApiRouteFile } from '@open-mercato/shared/modules/registry'

const mockHandleOidcCallback = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const mockEmitSsoEvent = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined)
const mockLogger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  child: (): unknown => mockLogger,
}

jest.mock('@open-mercato/shared/lib/webhooks/body', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/webhooks/body')>(
    '@open-mercato/shared/lib/webhooks/body',
  ),
  readBoundedRequestBytes: jest.fn(
    jest.requireActual<typeof import('@open-mercato/shared/lib/webhooks/body')>(
      '@open-mercato/shared/lib/webhooks/body',
    ).readBoundedRequestBytes,
  ),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'ssoService') return { handleOidcCallback: mockHandleOidcCallback }
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => mockLogger,
}))

jest.mock('../../../../events', () => ({
  emitSsoEvent: (...args: unknown[]) => mockEmitSsoEvent(...args),
}))

import { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { RATE_LIMIT_FALLBACK_KEY, setRateLimiterResolver } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readBoundedRequestBytes } from '@open-mercato/shared/lib/webhooks/body'
import { createFlowState, encryptStateCookie } from '../../../../lib/state-cookie'
import {
  GET,
  MAX_OIDC_CALLBACK_FORM_BYTES,
  MAX_SSO_STATE_COOKIE_LENGTH,
  openApi,
  parseUrlEncodedFormParams,
  POST,
  resolveOidcCallbackRateLimitKey,
} from '../route'

const ENV_KEYS = [
  'SSO_STATE_SECRET',
  'OM_INTEGRATION_TEST',
  'OM_TEST_MODE',
  'OM_TEST_IP_RATE_LIMIT_MODE',
  'RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS',
  'RATE_LIMIT_SSO_OIDC_CALLBACK_DURATION',
  'RATE_LIMIT_SSO_OIDC_CALLBACK_BLOCK_DURATION',
] as const

function buildEncryptedStateCookie(overrides?: {
  configId?: string
  returnUrl?: string
  expiresAt?: number
}): { cookie: string; state: string } {
  const { state } = createFlowState({
    configId: overrides?.configId ?? 'cfg-1',
    returnUrl: overrides?.returnUrl ?? '/backend',
  })
  if (overrides?.expiresAt !== undefined) {
    state.expiresAt = overrides.expiresAt
  }
  return {
    cookie: encryptStateCookie(state),
    state: state.state,
  }
}

describe('OIDC callback DoS hardening (#14951)', () => {
  const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}
  let activeLimiter: RateLimiterService | null = null

  const useLimiter = async (trustProxyDepth: number): Promise<RateLimiterService> => {
    if (activeLimiter) {
      await activeLimiter.destroy()
      activeLimiter = null
    }
    activeLimiter = new RateLimiterService({
      enabled: true,
      strategy: 'memory',
      keyPrefix: 'test-oidc-callback',
      trustProxyDepth,
    })
    setRateLimiterResolver(() => activeLimiter)
    return activeLimiter
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      originalEnv[key] = process.env[key]
      delete process.env[key]
    }
    process.env.SSO_STATE_SECRET = 'test-oidc-callback-state-secret-32-chars'
    setRateLimiterResolver(null)
    jest.clearAllMocks()
    mockHandleOidcCallback.mockResolvedValue({
      redirectUrl: '/backend',
      token: 'auth-token',
      sessionToken: 'session-token',
      sessionExpiresAt: new Date('2030-01-01T00:00:00Z'),
    })
  })

  afterEach(async () => {
    setRateLimiterResolver(null)
    if (activeLimiter) {
      await activeLimiter.destroy()
      activeLimiter = null
    }
    for (const key of ENV_KEYS) {
      const value = originalEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  describe('missing sso_state cookie fast reject', () => {
    it('redirects POST without sso_state cookie before reading or parsing the body', async () => {
      let bodyRead = false
      const bodyStream = new ReadableStream<Uint8Array>(
        {
          pull() {
            bodyRead = true
            throw new Error('request body should not have been read when sso_state cookie is missing')
          },
        },
        { highWaterMark: 0 },
      )

      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': String(64 * 1024),
        },
        body: bodyStream,
        // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
        duplex: 'half',
      })

      const res = await POST(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_state_missing')
      expect(bodyRead).toBe(false)
      expect(req.bodyUsed).toBe(false)
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('redirects POST with malformed percent-encoding in sso_state cookie before reading body', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=%E0%A4%A',
        },
        body: 'a&'.repeat(32 * 1024),
      })

      const res = await POST(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_state_missing')
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
      expect(mockLogger.error).not.toHaveBeenCalled()
    })

    it('redirects POST with whitespace-only sso_state cookie before reading body', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'other=1; sso_state=   ',
        },
        body: 'a&'.repeat(32 * 1024),
      })

      const res = await POST(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_state_missing')
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
    })

    it('redirects GET without sso_state cookie immediately', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc?code=abc&state=xyz')

      const res = await GET(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_state_missing')
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })
  })

  describe('form_post body size limit (16 KiB)', () => {
    it('rejects a 64 KiB form body with 413 when sso_state cookie is present', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=encrypted-state',
        },
        body: 'a&'.repeat(32 * 1024),
      })

      const res = await POST(req)

      expect(res.status).toBe(413)
      expect(await res.json()).toEqual({ error: 'payload_too_large' })
      expect(readBoundedRequestBytes).toHaveBeenCalledWith(
        req,
        expect.objectContaining({ maxBytes: MAX_OIDC_CALLBACK_FORM_BYTES }),
      )
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('rejects a body 1 byte above the 16 KiB limit with 413', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=encrypted-state',
        },
        body: 'x'.repeat(MAX_OIDC_CALLBACK_FORM_BYTES + 1),
      })

      const res = await POST(req)

      expect(res.status).toBe(413)
      expect(await res.json()).toEqual({ error: 'payload_too_large' })
    })

    it('does not read POST body when content-type spoofs form-urlencoded in parameters', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain; x=application/x-www-form-urlencoded',
          cookie: 'sso_state=encrypted-state',
        },
        body: 'code=abc&state=xyz',
      })

      const res = await POST(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_missing_params')
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('accepts a valid form_post body within 16 KiB and decodes params accurately', async () => {
      const req = new Request('https://app.example/api/sso/callback/oidc?state=from-query&extra=1', {
        method: 'POST',
        headers: {
          'content-type': 'Application/X-WWW-Form-Urlencoded; charset=UTF-8',
          cookie: 'sso_state=encrypted-state',
        },
        body: 'code=abc%3D%3D&state=from+form&note=%C5%82%C3%B3d%C5%BA&__proto__=polluted&constructor=bad&prototype=bad',
      })

      const res = await POST(req)

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/backend')
      expect(mockHandleOidcCallback).toHaveBeenCalledWith(
        {
          extra: '1',
          code: 'abc==',
          state: 'from form',
          note: 'łódź',
        },
        'encrypted-state',
        'https://app.example/api/sso/callback/oidc',
        { mfaAdmission: null },
      )
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })
  })

  describe('strict linear O(N) urlencoded parser regression', () => {
    it('handles an exact 16 KiB "="-less POST body rapidly without blocking', async () => {
      const payload = 'a&'.repeat(MAX_OIDC_CALLBACK_FORM_BYTES / 2)
      expect(Buffer.byteLength(payload)).toBe(MAX_OIDC_CALLBACK_FORM_BYTES)

      const start = performance.now()
      const res = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=encrypted-state',
        },
        body: payload,
      }))
      const elapsedMs = performance.now() - start

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_missing_params')
      expect(elapsedMs).toBeLessThan(250)
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('parses a 512 KiB "="-less payload in linear time (regression against quadratic formData/URLSearchParams)', () => {
      const payload = 'a&'.repeat(256 * 1024)
      const start = performance.now()
      const parsed = parseUrlEncodedFormParams(payload)
      const elapsedMs = performance.now() - start

      expect(parsed).toEqual({ a: '' })
      // Node's quadratic formData()/URLSearchParams takes >1,000 ms for 512 KiB; O(N) takes <20 ms.
      expect(elapsedMs).toBeLessThan(250)
    })

    it('handles GET with a large "="-less query string linearly without blocking', async () => {
      const qs = 'a&'.repeat(32 * 1024)
      const start = performance.now()
      const res = await GET(new Request(`https://app.example/api/sso/callback/oidc?${qs}`, {
        headers: { cookie: 'sso_state=encrypted-state' },
      }))
      const elapsedMs = performance.now() - start

      expect(res.status).toBe(307)
      expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_missing_params')
      expect(elapsedMs).toBeLessThan(250)
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('handles malformed percent-encoding, embedded "=", empty segments, BOM, and percent-encoded prototype keys without throwing', () => {
      const parsed = parseUrlEncodedFormParams(
        '&code=a=b=c&&bad=%E0%A4%A&pct=%ZZ&trailing=%&bom=%EF%BB%BFhello%ZZ&space=hello+world&bare&end=&__proto__=x&%5f%5fproto%5f%5f=polluted&%63onstructor=y&%70rototype=z&',
      )

      expect(parsed.code).toBe('a=b=c')
      expect(parsed.bad).toBe('\uFFFD%A')
      expect(parsed.pct).toBe('%ZZ')
      expect(parsed.trailing).toBe('%')
      expect(parsed.bom).toBe('\uFEFFhello%ZZ')
      expect(parsed.space).toBe('hello world')
      expect(parsed.bare).toBe('')
      expect(parsed.end).toBe('')
      expect(Object.hasOwn(parsed, '__proto__')).toBe(false)
      expect(Object.hasOwn(parsed, 'constructor')).toBe(false)
      expect(Object.hasOwn(parsed, 'prototype')).toBe(false)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })
  })

  describe('rate limiting and quota isolation', () => {
    it('builds isolated bucket keys for verified flows vs unverified traffic', () => {
      expect(resolveOidcCallbackRateLimitKey(null, null)).toBe(`unverified:${RATE_LIMIT_FALLBACK_KEY}`)
      expect(resolveOidcCallbackRateLimitKey(null, '203.0.113.5')).toBe('unverified:203.0.113.5')
      expect(resolveOidcCallbackRateLimitKey({ state: 'secret-state-token' }, '203.0.113.5')).toBe('verified:203.0.113.5')

      const flowKey = resolveOidcCallbackRateLimitKey({ state: 'secret-state-token' }, null)
      expect(flowKey).toMatch(/^flow:[a-f0-9]{64}$/)
      expect(flowKey).not.toContain('secret-state-token')
    })

    it.each([
      ['GET', GET],
      ['POST', POST],
    ] as const)('enforces rate limiting before body reading on %s when exhausted', async (method, handler) => {
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = '2'
      await useLimiter(0)

      for (let i = 0; i < 2; i += 1) {
        const res = await handler(new Request('https://app.example/api/sso/callback/oidc', {
          method,
          headers: method === 'POST'
            ? { 'content-type': 'application/x-www-form-urlencoded' }
            : undefined,
          body: method === 'POST' ? 'a&'.repeat(16) : undefined,
        }))
        expect(res.status).toBe(307)
      }

      const limited = await handler(new Request('https://app.example/api/sso/callback/oidc', {
        method,
        headers: method === 'POST'
          ? { 'content-type': 'application/x-www-form-urlencoded' }
          : undefined,
        body: method === 'POST' ? 'a&'.repeat(32 * 1024) : undefined,
      }))

      expect(limited.status).toBe(429)
      expect(limited.headers.get('x-ratelimit-limit')).toBe('2')
      expect(limited.headers.get('x-ratelimit-remaining')).toBe('0')
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('isolates legitimate server-validated SSO flows from anonymous floods at default proxy depth (0)', async () => {
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = '2'
      const limiter = await useLimiter(0)
      const consumeSpy = jest.spyOn(limiter, 'consume')

      // Anonymous flood with rotating spoofed IPs exhausts the shared unverified:global bucket.
      for (let i = 0; i < 2; i += 1) {
        const res = await POST(new Request('https://app.example/api/sso/callback/oidc', {
          method: 'POST',
          headers: {
            'x-forwarded-for': `198.51.100.${i + 1}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: 'a&'.repeat(32 * 1024),
        }))
        expect(res.status).toBe(307)
        expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_state_missing')
      }

      // Additional anonymous, forged, expired, and oversized state cookies all hit 429 on unverified:global.
      const blockedAnon = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '203.0.113.99',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'code=x&state=y',
      }))
      expect(blockedAnon.status).toBe(429)

      const blockedForged = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=forged-or-tampered-state-cookie-value-that-is-long-enough',
        },
        body: 'code=x&state=y',
      }))
      expect(blockedForged.status).toBe(429)

      const expired = buildEncryptedStateCookie({ expiresAt: Date.now() - 10_000 })
      const blockedExpired = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `sso_state=${expired.cookie}`,
        },
        body: `code=auth-code&state=${encodeURIComponent(expired.state)}`,
      }))
      expect(blockedExpired.status).toBe(429)

      const blockedOversizedCookie = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `sso_state=${'A'.repeat(MAX_SSO_STATE_COOKIE_LENGTH + 1)}`,
        },
        body: 'code=x&state=y',
      }))
      expect(blockedOversizedCookie.status).toBe(429)
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()

      // Legitimate user A (Tenant 1) with a server-encrypted sso_state cookie STILL succeeds.
      const flowA = buildEncryptedStateCookie({ configId: 'tenant-1-cfg' })
      const okA = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `sso_state=${flowA.cookie}`,
        },
        body: `code=valid-code-a&state=${encodeURIComponent(flowA.state)}`,
      }))
      expect(okA.status).toBe(307)
      expect(okA.headers.get('location')).toBe('https://app.example/backend')
      expect(mockHandleOidcCallback).toHaveBeenCalledTimes(1)

      // Exhausting flow A's own bucket returns 429 for flow A, while Tenant 2's flow B STILL succeeds.
      const okA2 = await GET(new Request(`https://app.example/api/sso/callback/oidc?code=c2&state=${encodeURIComponent(flowA.state)}`, {
        headers: { cookie: `sso_state=${flowA.cookie}` },
      }))
      expect(okA2.status).toBe(307)

      const limitedA = await GET(new Request(`https://app.example/api/sso/callback/oidc?code=c3&state=${encodeURIComponent(flowA.state)}`, {
        headers: { cookie: `sso_state=${flowA.cookie}` },
      }))
      expect(limitedA.status).toBe(429)

      const flowB = buildEncryptedStateCookie({ configId: 'tenant-2-cfg' })
      const okB = await GET(new Request(`https://app.example/api/sso/callback/oidc?code=valid-code-b&state=${encodeURIComponent(flowB.state)}`, {
        headers: { cookie: `sso_state=${flowB.cookie}` },
      }))
      expect(okB.status).toBe(307)
      expect(okB.headers.get('location')).toBe('https://app.example/backend')

      const usedKeys = consumeSpy.mock.calls.map(([key]) => key)
      expect(usedKeys).toContain(`unverified:${RATE_LIMIT_FALLBACK_KEY}`)
      expect(usedKeys.every((key) => !key.includes(flowA.cookie) && !key.includes(flowA.state))).toBe(true)
      expect(usedKeys.every((key) => !key.includes(flowB.cookie) && !key.includes(flowB.state))).toBe(true)
    })

    it('isolates forged-cookie exhaustion from legitimate flows at default proxy depth (0)', async () => {
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = '2'
      await useLimiter(0)

      for (let i = 0; i < 2; i += 1) {
        const res = await POST(new Request('https://app.example/api/sso/callback/oidc', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            cookie: `sso_state=invalid-cookie-${i}`,
          },
          body: 'a&'.repeat(32 * 1024),
        }))
        expect(res.status).toBe(413)
      }

      const blockedForged = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=invalid-cookie-3',
        },
        body: 'code=a&state=b',
      }))
      expect(blockedForged.status).toBe(429)

      const validFlow = buildEncryptedStateCookie({ configId: 'cfg-valid' })
      const ok = await POST(new Request('https://app.example/api/sso/callback/oidc', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `sso_state=${validFlow.cookie}`,
        },
        body: `code=valid-code&state=${encodeURIComponent(validFlow.state)}`,
      }))
      expect(ok.status).toBe(307)
      expect(ok.headers.get('location')).toBe('https://app.example/backend')
    })

    it('isolates unverified and verified buckets per trusted client IP at proxy depth 1', async () => {
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = '2'
      const limiter = await useLimiter(1)
      const consumeSpy = jest.spyOn(limiter, 'consume')

      // Exhaust unverified quota for IP 198.51.100.10.
      for (let i = 0; i < 2; i += 1) {
        const res = await GET(new Request('https://app.example/api/sso/callback/oidc', {
          headers: { 'x-forwarded-for': '198.51.100.10' },
        }))
        expect(res.status).toBe(307)
      }
      expect((await GET(new Request('https://app.example/api/sso/callback/oidc', {
        headers: { 'x-forwarded-for': '198.51.100.10' },
      }))).status).toBe(429)

      // Another IP retains its own unverified quota.
      expect((await GET(new Request('https://app.example/api/sso/callback/oidc', {
        headers: { 'x-forwarded-for': '198.51.100.20' },
      }))).status).toBe(307)

      // Legitimate server-validated callbacks from 198.51.100.10 use verified:198.51.100.10 and succeed up to IP cap.
      const flow1 = buildEncryptedStateCookie({ configId: 'cfg-1' })
      const flow2 = buildEncryptedStateCookie({ configId: 'cfg-2' })
      const flow3 = buildEncryptedStateCookie({ configId: 'cfg-3' })
      expect((await GET(new Request(`https://app.example/api/sso/callback/oidc?code=c1&state=${encodeURIComponent(flow1.state)}`, {
        headers: { 'x-forwarded-for': '198.51.100.10', cookie: `sso_state=${flow1.cookie}` },
      }))).status).toBe(307)
      expect((await GET(new Request(`https://app.example/api/sso/callback/oidc?code=c2&state=${encodeURIComponent(flow2.state)}`, {
        headers: { 'x-forwarded-for': '198.51.100.10', cookie: `sso_state=${flow2.cookie}` },
      }))).status).toBe(307)

      // Third verified callback from 198.51.100.10 hits verified:198.51.100.10 cap (prevents flow-minting bypass).
      expect((await GET(new Request(`https://app.example/api/sso/callback/oidc?code=c3&state=${encodeURIComponent(flow3.state)}`, {
        headers: { 'x-forwarded-for': '198.51.100.10', cookie: `sso_state=${flow3.cookie}` },
      }))).status).toBe(429)

      // Another IP's verified callback still succeeds.
      expect((await GET(new Request(`https://app.example/api/sso/callback/oidc?code=c3&state=${encodeURIComponent(flow3.state)}`, {
        headers: { 'x-forwarded-for': '198.51.100.20', cookie: `sso_state=${flow3.cookie}` },
      }))).status).toBe(307)

      const keys = [...new Set(consumeSpy.mock.calls.map(([key]) => key))]
      expect(keys).toEqual(expect.arrayContaining([
        'unverified:198.51.100.10',
        'unverified:198.51.100.20',
        'verified:198.51.100.10',
        'verified:198.51.100.20',
      ]))
    })

    it('reads RATE_LIMIT_SSO_OIDC_CALLBACK_* overrides from environment', async () => {
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = '15'
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_DURATION = '120'
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_BLOCK_DURATION = '180'
      const limiter = await useLimiter(0)
      const consumeSpy = jest.spyOn(limiter, 'consume')

      await GET(new Request('https://app.example/api/sso/callback/oidc'))

      expect(consumeSpy).toHaveBeenCalledWith(
        `unverified:${RATE_LIMIT_FALLBACK_KEY}`,
        expect.objectContaining({
          points: 15,
          duration: 120,
          blockDuration: 180,
          keyPrefix: 'sso-oidc-callback',
        }),
      )
    })
  })

  describe('OpenAPI documentation', () => {
    it('declares 429 on GET and 413/429 on POST', () => {
      const api: ModuleApiRouteFile = {
        path: '/api/sso/callback/oidc',
        handlers: { GET, POST },
        docs: openApi,
      }
      const mod: Module = { id: 'sso', apis: [api] }
      const doc = buildOpenApiDocument([mod])

      expect(doc.paths['/api/sso/callback/oidc']?.get?.responses['429']).toBeDefined()
      expect(doc.paths['/api/sso/callback/oidc']?.post?.responses['429']).toBeDefined()
      expect(doc.paths['/api/sso/callback/oidc']?.post?.responses['413']).toBeDefined()
    })
  })
})
