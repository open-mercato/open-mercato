import { randomInt, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'

/**
 * TC-SALES-RATELIMIT-001: Live HTTP verification of POST /api/sales/quotes/accept rate limiting
 *
 * Verifies live Next.js bootstrap/DI wiring of `enforceIpRateLimit` (failClosed: true):
 * - When `OM_TEST_RATE_LIMIT_MODE=enabled`, exhausting the per-IP quota (default 10) with invalid
 *   tokens causes a subsequent request carrying a valid quote acceptance token from the same IP
 *   to return 429 with rate-limit headers AND leaves the quote unmutated (`status = 'sent'`).
 * - When rate limiting is disabled in the default integration shard, the fail-closed path does
 *   not falsely emit 503 and invalid tokens resolve cleanly to 404.
 */
function appBaseUrl(): string {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl.origin
}

function uniqueIp(seed: number): string {
  const third = (Math.floor(seed / 250) % 250) + 1
  const fourth = (seed % 250) + 1
  return `203.0.${third}.${fourth}`
}

test.describe('TC-SALES-RATELIMIT-001: Public quote acceptance IP rate limiting', () => {
  test('returns 429 without mutating the quote when rate limits are enabled, and does not 503 when disabled', async ({ request }) => {
    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const origin = appBaseUrl()
    const baseSeed = randomInt(10_000, 50_000)
    const ip = uniqueIp(baseSeed)

    if (!rateLimitsEnabled) {
      // Intentionally disabled rate limiting must never trigger fail-closed 503.
      const res = await request.post(`${origin}/api/sales/quotes/accept`, {
        headers: {
          'content-type': 'application/json',
          origin,
          'x-forwarded-for': ip,
        },
        data: { token: randomUUID() },
      })
      expect(res.status()).toBe(404)
      return
    }

    const token = await getAuthToken(request, 'admin')
    const publicToken = randomUUID()
    let quoteId: string | null = null

    try {
      const createRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: { currencyCode: 'USD' },
      })
      expect(createRes.ok(), 'quote fixture should be created').toBeTruthy()
      quoteId = expectId(
        (await readJsonSafe<{ id?: string }>(createRes))?.id,
        'quote fixture id',
      )

      await withClient(async (client) => {
        const updated = await client.query(
          `update sales_quotes
             set acceptance_token = $2, status = 'sent', updated_at = now()
           where id = $1`,
          [quoteId, hashAuthToken(publicToken)],
        )
        expect(updated.rowCount).toBe(1)
      })

      const points = Number(process.env.RATE_LIMIT_SALES_QUOTES_ACCEPT_POINTS ?? 10)
      for (let i = 0; i < points; i += 1) {
        const probe = await request.post(`${origin}/api/sales/quotes/accept`, {
          headers: {
            'content-type': 'application/json',
            origin,
            'x-forwarded-for': ip,
          },
          data: { token: randomUUID() },
        })
        expect(probe.status()).toBe(404)
      }

      const limited = await request.post(`${origin}/api/sales/quotes/accept`, {
        headers: {
          'content-type': 'application/json',
          origin,
          'x-forwarded-for': ip,
        },
        data: { token: publicToken },
      })
      expect(limited.status()).toBe(429)
      expect(limited.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
      expect(limited.headers()['x-ratelimit-limit']).toBe(String(points))
      expect(limited.headers()['x-ratelimit-remaining']).toBe('0')
      expect(limited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/)

      await withClient(async (client) => {
        const row = await client.query<{ status: string }>(
          'select status from sales_quotes where id = $1',
          [quoteId],
        )
        expect(row.rows[0]?.status, 'rate-limited accept must not mutate quote status').toBe('sent')
      })
    } finally {
      await deleteGeneralEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })
})
