import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { sendWebhook } from './helpers/fixtures'

/**
 * TC-SHIP-022: Live HTTP verification of POST /api/shipping-carriers/webhook/[provider] rate limiting
 *
 * Exercises the live Next.js DI container `rateLimiterService` wiring through `enforceIpRateLimit`:
 * - When `OM_TEST_RATE_LIMIT_MODE=enabled`, proves exhausting the 60 req/min bucket for a caller IP
 *   returns 429 with rate-limit headers without requiring `x-om-test-rate-limit: on`, while a
 *   different IP stays allowed (401 on unverified shipment).
 * - When rate limiting is disabled in the default integration shard, proves requests pass through
 *   cleanly without false 429/500/503 responses.
 */
function uniqueIp(seed: number): string {
  const third = (Math.floor(seed / 250) % 250) + 1
  const fourth = (seed % 250) + 1
  return `203.0.${third}.${fourth}`
}

test.describe('TC-SHIP-022: Carrier webhook IP rate limiting', () => {
  test('enforces per-IP 429 headers when enabled and stays healthy when disabled', async ({ request }) => {
    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const baseSeed = randomInt(10_000, 50_000)
    const ipA = uniqueIp(baseSeed)
    const ipB = uniqueIp(baseSeed + 1)

    const payload = {
      shipmentId: `nonexistent-rl-probe-${baseSeed}`,
      eventType: 'shipment.in_transit',
      data: {},
    }

    if (rateLimitsEnabled) {
      for (let i = 0; i < 60; i += 1) {
        const res = await sendWebhook(request, 'mock_carrier', payload, { 'x-forwarded-for': ipA })
        expect(res.status(), `attempt ${i + 1} should not be rate limited`).toBe(401)
      }

      const limited = await sendWebhook(request, 'mock_carrier', payload, { 'x-forwarded-for': ipA })
      expect(limited.status()).toBe(429)
      expect(limited.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
      expect(limited.headers()['x-ratelimit-limit']).toBe('60')
      expect(limited.headers()['x-ratelimit-remaining']).toBe('0')
      expect(limited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/)

      const freshIpRes = await sendWebhook(request, 'mock_carrier', payload, { 'x-forwarded-for': ipB })
      expect(freshIpRes.status()).toBe(401)
    } else {
      for (let i = 0; i < 5; i += 1) {
        const res = await sendWebhook(request, 'mock_carrier', payload, { 'x-forwarded-for': ipA })
        expect(res.status()).toBe(401)
      }
    }
  })
})
