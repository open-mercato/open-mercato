import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'

/**
 * TC-CACC-RATELIMIT-001: Live HTTP verification of GET /api/customer_accounts/domain-resolve/all
 *
 * Verifies the live Next.js route wiring for `enforceIpRateLimit` (via `setRateLimiterResolver`)
 * and `X-Open-Mercato-Origin: 1` preservation across misconfigured, unauthorized, and rate-limited
 * outcomes. When `OM_TEST_RATE_LIMIT_MODE=enabled` and `DOMAIN_RESOLVE_SECRET` is configured,
 * proves exhausting the per-IP quota returns 429 with rate-limit headers before secret comparison
 * while a separate IP remains allowed.
 */
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'

function uniqueIp(seed: number): string {
  const third = (Math.floor(seed / 250) % 250) + 1
  const fourth = (seed % 250) + 1
  return `203.0.${third}.${fourth}`
}

test.describe('TC-CACC-RATELIMIT-001: domain-resolve/all IP rate limiting', () => {
  test('preserves X-Open-Mercato-Origin and enforces per-IP 429 when rate limits and secret are enabled', async ({ request }) => {
    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const baseSeed = randomInt(10_000, 50_000)
    const ipA = uniqueIp(baseSeed)
    const ipB = uniqueIp(baseSeed + 1)

    const probe = await request.get(`${BASE_URL}/api/customer_accounts/domain-resolve/all`, {
      headers: {
        'x-forwarded-for': ipA,
        'x-domain-resolve-secret': 'wrong-secret-probe',
      },
    })
    expect(probe.headers()['x-open-mercato-origin']).toBe('1')

    if (probe.status() === 503) {
      // DOMAIN_RESOLVE_SECRET is intentionally unset in the default ephemeral profile — fail closed with 503.
      const body = (await probe.json()) as { ok?: boolean; error?: string }
      expect(body.ok).toBe(false)
      expect(body.error).toContain('DOMAIN_RESOLVE_SECRET')
      return
    }

    expect(probe.status()).toBe(403)

    const points = Number(process.env.RATE_LIMIT_DOMAIN_RESOLVE_ALL_IP_POINTS ?? 30)
    let lastRes = probe
    for (let i = 1; i <= points; i += 1) {
      lastRes = await request.get(`${BASE_URL}/api/customer_accounts/domain-resolve/all`, {
        headers: {
          'x-forwarded-for': ipA,
          'x-domain-resolve-secret': 'wrong-secret-probe',
        },
      })
    }

    expect(lastRes.headers()['x-open-mercato-origin']).toBe('1')
    if (rateLimitsEnabled) {
      expect(lastRes.status()).toBe(429)
      expect(lastRes.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
      expect(lastRes.headers()['x-ratelimit-limit']).toBe(String(points))
      expect(lastRes.headers()['x-ratelimit-remaining']).toBe('0')
      expect(lastRes.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/)

      const freshIpRes = await request.get(`${BASE_URL}/api/customer_accounts/domain-resolve/all`, {
        headers: {
          'x-forwarded-for': ipB,
          'x-domain-resolve-secret': 'wrong-secret-probe',
        },
      })
      expect(freshIpRes.status()).toBe(403)
      expect(freshIpRes.headers()['x-open-mercato-origin']).toBe('1')
    } else {
      expect(lastRes.status()).toBe(403)
    }
  })
})
