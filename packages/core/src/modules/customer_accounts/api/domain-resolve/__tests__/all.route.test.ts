/** @jest-environment node */
import { NextResponse } from 'next/server'

const mockEnforceIpRateLimit = jest.fn()
const mockResolveAll = jest.fn()

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  enforceIpRateLimit: (...args: unknown[]) => mockEnforceIpRateLimit(...args),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  rateLimitErrorSchema: { _def: {} },
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'domainMappingService') return { resolveAll: mockResolveAll }
      throw new Error(`Unexpected dependency: ${name}`)
    },
  }),
}))

import { GET } from '../all'

describe('GET /api/customer_accounts/domain-resolve/all', () => {
  const originalEnv = process.env

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, DOMAIN_RESOLVE_SECRET: 'test-secret' }
    mockEnforceIpRateLimit.mockResolvedValue(null)
    mockResolveAll.mockResolvedValue([
      {
        hostname: 'shop.example.com',
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        orgSlug: 'shop',
        status: 'active',
      },
    ])
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('calls enforceIpRateLimit before comparing the secret and returns 429 when rate limited', async () => {
    mockEnforceIpRateLimit.mockResolvedValueOnce(
      NextResponse.json({ error: 'Too many requests.' }, { status: 429 }),
    )

    const res = await GET(new Request('http://localhost/api/customer_accounts/domain-resolve/all', {
      headers: { 'x-domain-resolve-secret': 'wrong-secret' },
    }))

    expect(res.status).toBe(429)
    expect(res.headers.get('X-Open-Mercato-Origin')).toBe('1')
    expect(mockEnforceIpRateLimit).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ points: 30, duration: 60, keyPrefix: 'domain-resolve-all' }),
      {
        fallbackKey: 'global',
        telemetryModule: 'customer_accounts',
        telemetryCode: 'customer_accounts.domain_resolve_rate_limit_failed',
      },
    )
    expect(mockResolveAll).not.toHaveBeenCalled()
  })

  it('returns active domains when allowed and secret matches', async () => {
    const res = await GET(new Request('http://localhost/api/customer_accounts/domain-resolve/all', {
      headers: { 'x-domain-resolve-secret': 'test-secret' },
    }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ ok: true, domains: [{ hostname: 'shop.example.com' }] })
  })
})
