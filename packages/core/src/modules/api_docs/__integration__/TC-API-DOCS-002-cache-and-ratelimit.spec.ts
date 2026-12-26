import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-API-DOCS-002: Public API documentation caching, caller/locale isolation, Explorer rendering, and rate limiting.
 */
function uniqueIp(seed: number): string {
  const third = (Math.floor(seed / 250) % 250) + 1
  const fourth = (seed % 250) + 1
  return `203.0.${third}.${fourth}`
}

test.describe('TC-API-DOCS-002: API docs cache, isolation, Explorer UI, and rate limit', () => {
  test('isolates anonymous and authenticated OpenAPI/Markdown documents and preserves caller-scoped headers', async ({ request }) => {
    const seed = randomInt(10_000, 50_000)
    const ipAnon = uniqueIp(seed)
    const ipAuth = uniqueIp(seed + 1)

    const anonFirst = await request.get('/api/docs/openapi', { headers: { 'x-forwarded-for': ipAnon } })
    expect(anonFirst.status()).toBe(200)
    expect(anonFirst.headers()['cache-control']).toBe('no-store')
    expect(anonFirst.headers()['vary']).toContain('Cookie')
    expect(anonFirst.headers()['vary']).toContain('Authorization')
    const anonTextFirst = await anonFirst.text()
    expect(anonTextFirst).not.toContain('x-require-features')

    // Second request from cache returns identical redacted payload.
    const anonSecond = await request.get('/api/docs/openapi', { headers: { 'x-forwarded-for': ipAnon } })
    expect(anonSecond.status()).toBe(200)
    expect(await anonSecond.text()).toBe(anonTextFirst)

    // Authenticated caller gets full ACL metadata without poisoning the anonymous cache.
    const adminToken = await getAuthToken(request, 'admin')
    const authRes = await request.get('/api/docs/openapi', {
      headers: {
        authorization: `Bearer ${adminToken}`,
        'x-forwarded-for': ipAuth,
      },
    })
    expect(authRes.status()).toBe(200)
    expect(authRes.headers()['cache-control']).toBe('no-store')
    expect(authRes.headers()['vary']).toContain('Cookie')
    expect(authRes.headers()['vary']).toContain('Authorization')
    const authText = await authRes.text()
    expect(authText).toContain('x-require-features')

    // Anonymous caller still receives the redacted variant after authenticated request.
    const anonAfterAuth = await request.get('/api/docs/openapi', { headers: { 'x-forwarded-for': ipAnon } })
    expect(anonAfterAuth.status()).toBe(200)
    expect(await anonAfterAuth.text()).toBe(anonTextFirst)

    // Markdown export also isolates anonymous vs authenticated callers and serves cached output.
    const mdAnonFirst = await request.get('/api/docs/markdown', { headers: { 'x-forwarded-for': ipAnon } })
    expect(mdAnonFirst.status()).toBe(200)
    expect(mdAnonFirst.headers()['cache-control']).toBe('no-store')
    expect(mdAnonFirst.headers()['vary']).toContain('Cookie')
    expect(mdAnonFirst.headers()['vary']).toContain('Authorization')
    expect(mdAnonFirst.headers()['content-type']).toContain('text/markdown')
    const mdAnonText = await mdAnonFirst.text()
    expect(mdAnonText.length).toBeGreaterThan(0)

    const mdAnonSecond = await request.get('/api/docs/markdown', { headers: { 'x-forwarded-for': ipAnon } })
    expect(mdAnonSecond.status()).toBe(200)
    expect(await mdAnonSecond.text()).toBe(mdAnonText)

    const mdAuth = await request.get('/api/docs/markdown', {
      headers: {
        authorization: `Bearer ${adminToken}`,
        'x-forwarded-for': ipAuth,
      },
    })
    expect(mdAuth.status()).toBe(200)
    const mdAuthText = await mdAuth.text()
    expect(mdAuthText).toContain('Requires features:')
    expect(mdAnonText).not.toContain('Requires features:')
  })

  test('serves locale-isolated documents and renders /docs/api Explorer cleanly across repeated views', async ({ page, request }) => {
    const seed = randomInt(10_000, 50_000)
    const ipLocale = uniqueIp(seed)

    const enRes = await request.get('/api/docs/openapi', {
      headers: { 'accept-language': 'en', 'x-forwarded-for': ipLocale },
    })
    expect(enRes.status()).toBe(200)
    const enDoc = await readJsonSafe<{ info?: { title?: string }; paths?: Record<string, unknown> }>(enRes)
    expect(Object.keys(enDoc?.paths ?? {}).length).toBeGreaterThan(0)

    const plRes = await request.get('/api/docs/openapi', {
      headers: { 'accept-language': 'pl', 'x-forwarded-for': ipLocale },
    })
    expect(plRes.status()).toBe(200)
    const plDoc = await readJsonSafe<{ info?: { title?: string }; paths?: Record<string, unknown> }>(plRes)
    expect(Object.keys(plDoc?.paths ?? {}).length).toBeGreaterThan(0)

    // Render /docs/api twice to exercise warm-cache Explorer rendering.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await page.goto('/docs/api', { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('heading', { name: 'OpenAPI Explorer', exact: true })).toBeVisible()
      await expect(page.getByPlaceholder('Search endpoints by path or summary')).toBeVisible()
      await expect(page.getByRole('link', { name: 'OpenAPI JSON', exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: 'Markdown Docs', exact: true })).toBeVisible()
    }
  })

  test('enforces per-IP 429 rate limiting when enabled and stays healthy when disabled', async ({ request }) => {
    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const baseSeed = randomInt(10_000, 50_000)
    const ipA = uniqueIp(baseSeed)
    const ipB = uniqueIp(baseSeed + 1)
    const points = Number(process.env.RATE_LIMIT_API_DOCS_POINTS ?? 30)

    if (!rateLimitsEnabled) {
      for (let i = 0; i < 4; i += 1) {
        const res = await request.get('/api/docs/openapi', { headers: { 'x-forwarded-for': ipA } })
        expect(res.status()).toBe(200)
      }
      return
    }

    for (let i = 0; i < points; i += 1) {
      const endpoint = i % 2 === 0 ? '/api/docs/openapi' : '/api/docs/markdown'
      const res = await request.get(endpoint, { headers: { 'x-forwarded-for': ipA } })
      expect(res.status(), `attempt ${i + 1} on ${endpoint} should succeed`).toBe(200)
    }

    const limited = await request.get('/api/docs/openapi', { headers: { 'x-forwarded-for': ipA } })
    expect(limited.status()).toBe(429)
    expect(limited.headers()['retry-after']).toMatch(/^[1-9]\d*$/)
    expect(limited.headers()['x-ratelimit-limit']).toBe(String(points))
    expect(limited.headers()['x-ratelimit-remaining']).toBe('0')
    expect(limited.headers()['x-ratelimit-reset']).toMatch(/^[1-9]\d*$/)

    // A separate IP retains its own fresh quota.
    const freshIpRes = await request.get('/api/docs/markdown', { headers: { 'x-forwarded-for': ipB } })
    expect(freshIpRes.status()).toBe(200)
  })
})
