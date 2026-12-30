/** @jest-environment node */

import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import { NextResponse } from 'next/server'
import { buildOpenApiDocument } from '@open-mercato/shared/lib/openapi/generator'
import type { Module, ModuleApiRouteFile } from '@open-mercato/shared/modules/registry'

const mockHandleOidcCallback = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const mockEnforceIpRateLimit = jest.fn<(...args: unknown[]) => Promise<NextResponse | null>>(async () => null)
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

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>(
    '@open-mercato/shared/lib/ratelimit/helpers',
  ),
  enforceIpRateLimit: (...args: unknown[]) => mockEnforceIpRateLimit(...args),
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

import { readBoundedRequestBytes } from '@open-mercato/shared/lib/webhooks/body'
import { RATE_LIMIT_FALLBACK_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  GET,
  MAX_OIDC_CALLBACK_FORM_BYTES,
  openApi,
  parseUrlEncodedFormParams,
  POST,
} from '../route'

describe('OIDC callback DoS hardening (#14951)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEnforceIpRateLimit.mockResolvedValue(null)
    mockHandleOidcCallback.mockResolvedValue({
      redirectUrl: '/backend',
      token: 'auth-token',
      sessionToken: 'session-token',
      sessionExpiresAt: new Date('2030-01-01T00:00:00Z'),
    })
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

  describe('rate limiting', () => {
    it.each([
      ['GET', GET],
      ['POST', POST],
    ] as const)('enforces IP rate limiting before cookie/body handling on %s', async (method, handler) => {
      mockEnforceIpRateLimit.mockResolvedValueOnce(
        NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
      )

      const req = new Request('https://app.example/api/sso/callback/oidc', {
        method,
        headers: method === 'POST'
          ? { 'content-type': 'application/x-www-form-urlencoded' }
          : undefined,
        body: method === 'POST' ? 'a&'.repeat(32 * 1024) : undefined,
      })

      const res = await handler(req)

      expect(res.status).toBe(429)
      expect(mockEnforceIpRateLimit).toHaveBeenCalledWith(
        req,
        expect.objectContaining({
          points: 60,
          duration: 60,
          blockDuration: 60,
          keyPrefix: 'sso-oidc-callback',
        }),
        expect.objectContaining({
          fallbackKey: RATE_LIMIT_FALLBACK_KEY,
          telemetryModule: 'sso',
          telemetryCode: 'sso.oidc_callback_rate_limit_failed',
        }),
      )
      expect(readBoundedRequestBytes).not.toHaveBeenCalled()
      expect(mockHandleOidcCallback).not.toHaveBeenCalled()
    })

    it('reads RATE_LIMIT_SSO_OIDC_CALLBACK_* overrides from environment', async () => {
      const prevPoints = process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS
      const prevDuration = process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_DURATION
      const prevBlock = process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_BLOCK_DURATION
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = '15'
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_DURATION = '120'
      process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_BLOCK_DURATION = '180'
      try {
        await GET(new Request('https://app.example/api/sso/callback/oidc'))
        expect(mockEnforceIpRateLimit).toHaveBeenCalledWith(
          expect.any(Request),
          expect.objectContaining({
            points: 15,
            duration: 120,
            blockDuration: 180,
            keyPrefix: 'sso-oidc-callback',
          }),
          expect.any(Object),
        )
      } finally {
        if (prevPoints === undefined) delete process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS
        else process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS = prevPoints
        if (prevDuration === undefined) delete process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_DURATION
        else process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_DURATION = prevDuration
        if (prevBlock === undefined) delete process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_BLOCK_DURATION
        else process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_BLOCK_DURATION = prevBlock
      }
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
