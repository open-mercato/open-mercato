import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'

/**
 * TC-DIR-RATELIMIT-001: Live HTTP verification of public directory lookup IP rate limiting
 *
 * Covers GET /api/directory/tenants/lookup and GET /api/directory/organizations/lookup:
 * - When `OM_TEST_RATE_LIMIT_MODE=enabled`, exhausting the per-IP quota returns 429 with
 *   rate-limit headers before query validation while a fresh IP continues to be served.
 * - When rate limiting is disabled in the default integration shard, both endpoints stay
 *   healthy without false 429/500/503 responses.
 */
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'

function uniqueIp(seed: number): string {
  const third = (Math.floor(seed / 250) % 250) + 1
  const fourth = (seed % 250) + 1
  return `203.0.${third}.${fourth}`
}

test.describe('TC-DIR-RATELIMIT-001: Directory lookup IP rate limiting', () => {
  test('enforces per-IP 429 on tenant and organization lookups when enabled, and stays healthy when disabled', async ({ request }) => {
    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const baseSeed = randomInt(10_000, 50_000)

    const endpoints = [
      {
        path: '/api/directory/tenants/lookup?tenantId=not-a-uuid',
        points: Number(process.env.RATE_LIMIT_DIRECTORY_TENANT_LOOKUP_POINTS ?? 60),
        ipA: uniqueIp(baseSeed),
        ipB: uniqueIp(baseSeed + 1),
      },
      {
        path: '/api/directory/organizations/lookup?slug=',
        points: Number(process.env.RATE_LIMIT_DIRECTORY_ORG_LOOKUP_POINTS ?? 60),
        ipA: uniqueIp(baseSeed + 2),
        ipB: uniqueIp(baseSeed + 3),
      },
    ]

    for (const endpoint of endpoints) {
      if (rateLimitsEnabled) {
        for (let i = 0; i < endpoint.points; i += 1) {
          const res = await request.get(`${BASE_URL}${endpoint.path}`, {
            headers: { 'x-forwarded-for': endpoint.ipA },
          })
          expect(res.status()).toBe(400)
        }

        const limited = await request.get(`${BASE_URL}${endpoint.path}`, {
          headers: { 'x-forwarded-for': endpoint.ipA },
        })
        expect(limited.status()).toBe(429)
        expect(limited.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
        expect(limited.headers()['x-ratelimit-limit']).toBe(String(endpoint.points))
        expect(limited.headers()['x-ratelimit-remaining']).toBe('0')
        expect(limited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/)

        const fresh = await request.get(`${BASE_URL}${endpoint.path}`, {
          headers: { 'x-forwarded-for': endpoint.ipB },
        })
        expect(fresh.status()).toBe(400)
      } else {
        const res = await request.get(`${BASE_URL}${endpoint.path}`, {
          headers: { 'x-forwarded-for': endpoint.ipA },
        })
        expect(res.status()).toBe(400)
      }
    }
  })
})
