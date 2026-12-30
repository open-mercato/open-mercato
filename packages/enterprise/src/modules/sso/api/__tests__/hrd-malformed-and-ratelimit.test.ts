/** @jest-environment node */

import { describe, expect, it, jest, beforeEach } from '@jest/globals'
import { NextResponse } from 'next/server'

const mockFindVerified = jest.fn()
const mockFindActive = jest.fn()
const mockEnforceIpRateLimit = jest.fn(async (): Promise<NextResponse | null> => null)
const mockReportError = jest.fn()
const mockLogger = {
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  child: (): unknown => mockLogger,
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'hrdService') {
        return {
          findVerifiedConfigByEmailDomain: mockFindVerified,
          findActiveConfigByEmailDomain: mockFindActive,
        }
      }
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/ratelimit/helpers')>(
    '@open-mercato/shared/lib/ratelimit/helpers',
  ),
  enforceIpRateLimit: (...args: unknown[]) => mockEnforceIpRateLimit(...(args as [])),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => mockLogger,
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../services/hrdService', () => ({ HrdService: class {} }))

import { POST } from '../hrd/route'
import { RATE_LIMIT_FALLBACK_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'

describe('POST /api/sso/hrd malformed JSON and rate limiting (#13973)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEnforceIpRateLimit.mockResolvedValue(null)
  })

  it.each([
    '{invalid json',
    'not-json',
    '',
    '"foo"',
    '123',
    '[]',
    'null',
    '{"email":"a\\u0000b@example.com"}',
  ])('returns 400 for malformed, empty, or non-object JSON body %j without 500', async (raw) => {
    const req = new Request('https://app.example/api/sso/hrd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
    })

    const res = await POST(req)

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid request' })
    expect(mockFindVerified).not.toHaveBeenCalled()
    expect(mockFindActive).not.toHaveBeenCalled()
    expect(mockLogger.error).not.toHaveBeenCalled()
  })

  it('still rejects oversized payloads with 413', async () => {
    const req = new Request('https://app.example/api/sso/hrd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(1024 * 1024 + 64),
    })

    const res = await POST(req)

    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({ error: 'payload_too_large' })
    expect(mockFindVerified).not.toHaveBeenCalled()
  })

  it('enforces IP rate limiting before body parsing with a safe fallback key', async () => {
    mockEnforceIpRateLimit.mockResolvedValueOnce(
      NextResponse.json({ error: 'Too many requests' }, { status: 429 }),
    )

    const req = new Request('https://app.example/api/sso/hrd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid',
    })

    const res = await POST(req)

    expect(res.status).toBe(429)
    expect(mockEnforceIpRateLimit).toHaveBeenCalledWith(
      req,
      expect.objectContaining({ keyPrefix: 'sso-hrd' }),
      expect.objectContaining({
        fallbackKey: RATE_LIMIT_FALLBACK_KEY,
        telemetryModule: 'sso',
        telemetryCode: 'sso.hrd_rate_limit_failed',
      }),
    )
    expect(mockFindVerified).not.toHaveBeenCalled()
  })

  it('logs and reports unexpected service errors to telemetry while returning 500', async () => {
    const failure = new Error('database connection reset')
    mockFindVerified.mockRejectedValueOnce(failure)

    const req = new Request('https://app.example/api/sso/hrd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com' }),
    })

    const res = await POST(req)

    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body).toEqual({ error: 'Internal server error' })
    expect(JSON.stringify(body)).not.toContain('database connection reset')
    expect(mockLogger.error).toHaveBeenCalledWith('SSO HRD error', { err: failure })
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'sso',
      code: 'sso.hrd_failed',
    })
  })
})
