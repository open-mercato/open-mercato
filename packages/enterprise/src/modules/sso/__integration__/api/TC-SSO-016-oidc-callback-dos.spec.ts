import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { TEST_RATE_LIMIT_HEADER } from '@open-mercato/shared/lib/ratelimit/helpers'

/**
 * TC-SSO-016 — OIDC callback DoS hardening (issue #14951).
 *
 * Covers:
 *  - Anonymous POST without `sso_state` cookie and large "="-less form body
 *    redirects immediately to `/login?error=sso_state_missing` without blocking `/api/healthz`.
 *  - POST with `sso_state` cookie and 64 KiB "="-less form body returns 413 (`payload_too_large`).
 *  - POST with `sso_state` cookie and in-limit 16 KiB "="-less form body parses in linear time
 *    and redirects to `/login?error=sso_missing_params` without stalling `/api/healthz`.
 *  - POST with `sso_state` cookie and valid `code` + `state` form params reaches state verification
 *    (redirects to `/login?error=sso_failed` for invalid dummy cookie, not `sso_missing_params` or 413).
 *  - Dedicated rate-limit test (gated via `test.skip` when rate limiting is disabled) verifying
 *    `/api/sso/callback/oidc` returns 429 with rate-limit headers and error payload once exhausted.
 */

const CALLBACK_PATH = '/api/sso/callback/oidc'
const HEALTHZ_PATH = '/api/healthz'
const MAX_FORM_BYTES = 16 * 1024

function resolveConfiguredPoints(): number {
  const raw = process.env.RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS?.trim()
  if (!raw) return 60
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 60
}

function resolveTrustProxyDepth(): number {
  const raw = process.env.RATE_LIMIT_TRUST_PROXY_DEPTH?.trim()
  if (!raw) return 0
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

function buildForwardedForHeaders(clientIp: string, trustProxyDepth: number): Record<string, string> {
  if (trustProxyDepth < 1) return {}
  const chain = trustProxyDepth === 1
    ? clientIp
    : [clientIp, ...Array.from({ length: trustProxyDepth - 1 }, () => '198.51.100.1')].join(', ')
  return { 'x-forwarded-for': chain }
}

function isRateLimitEnabledInTestEnv(): boolean {
  const integrationTest = (process.env.OM_INTEGRATION_TEST ?? '').trim().toLowerCase()
  const isIntegrationEnv = integrationTest === 'true' || integrationTest === '1'
  if (isIntegrationEnv) {
    return process.env.OM_TEST_MODE === '1' && process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
  }
  return process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
}

test.describe('TC-SSO-016: OIDC callback DoS hardening (#14951)', () => {
  test('fast-rejects missing sso_state, enforces 16 KiB limit, and parses "="-less bodies linearly', async () => {
    const trustProxyDepth = resolveTrustProxyDepth()
    const rateLimitActive = isRateLimitEnabledInTestEnv()
    const points = resolveConfiguredPoints()
    test.skip(
      rateLimitActive && trustProxyDepth < 1 && points < 5,
      `Requires RATE_LIMIT_SSO_OIDC_CALLBACK_POINTS >= 5 or RATE_LIMIT_TRUST_PROXY_DEPTH >= 1 when rate limiting is active (got points=${points}, depth=${trustProxyDepth})`,
    )

    const ipOffset = randomInt(1, 200)
    const nextIpHeaders = (step: number) => buildForwardedForHeaders(`203.0.113.${ipOffset + step}`, trustProxyDepth)

    await withCredentialIsolatedRequest(async (anonymous) => {
      // 1. Anonymous POST without sso_state cookie + 512 KiB "="-less payload fast-redirects without stalling healthz.
      const largeEqLess = 'a&'.repeat(256 * 1024)
      const startAnonymousMs = Date.now()
      const [missingCookieRes, healthDuringAnon] = await Promise.all([
        anonymous.fetch(CALLBACK_PATH, {
          method: 'POST',
          headers: {
            ...nextIpHeaders(0),
            'content-type': 'application/x-www-form-urlencoded',
          },
          data: largeEqLess,
          maxRedirects: 0,
        }),
        anonymous.get(HEALTHZ_PATH),
      ])
      const elapsedAnonMs = Date.now() - startAnonymousMs

      expect(missingCookieRes.status(), 'missing sso_state must redirect before reading body').toBeGreaterThanOrEqual(300)
      expect(missingCookieRes.status()).toBeLessThan(400)
      expect(missingCookieRes.headers()['location']).toContain('/login?error=sso_state_missing')
      expect(healthDuringAnon.status(), 'health check must remain responsive').toBe(200)
      expect(elapsedAnonMs, 'anonymous POST without sso_state must not block the event loop').toBeLessThan(5_000)

      // 2. With sso_state cookie, 64 KiB "="-less body is rejected with 413 (16 KiB limit).
      const oversizedEqLess = 'a&'.repeat(32 * 1024)
      const rejectedRes = await anonymous.fetch(CALLBACK_PATH, {
        method: 'POST',
        headers: {
          ...nextIpHeaders(1),
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=dummy-state',
        },
        data: oversizedEqLess,
        maxRedirects: 0,
      })

      expect(rejectedRes.status(), '64 KiB form_post body must return 413').toBe(413)
      expect(await rejectedRes.json()).toEqual({ error: 'payload_too_large' })

      // 3. With sso_state cookie, exact 16 KiB "="-less body parses linearly without stalling healthz.
      const inLimitEqLess = 'a&'.repeat(MAX_FORM_BYTES / 2)
      const startInLimitMs = Date.now()
      const [inLimitRes, healthDuringInLimit] = await Promise.all([
        anonymous.fetch(CALLBACK_PATH, {
          method: 'POST',
          headers: {
            ...nextIpHeaders(2),
            'content-type': 'application/x-www-form-urlencoded',
            cookie: 'sso_state=dummy-state',
          },
          data: inLimitEqLess,
          maxRedirects: 0,
        }),
        anonymous.get(HEALTHZ_PATH),
      ])
      const elapsedInLimitMs = Date.now() - startInLimitMs

      expect(inLimitRes.status()).toBeGreaterThanOrEqual(300)
      expect(inLimitRes.status()).toBeLessThan(400)
      expect(inLimitRes.headers()['location']).toContain('/login?error=sso_missing_params')
      expect(healthDuringInLimit.status()).toBe(200)
      expect(elapsedInLimitMs, 'in-limit 16 KiB "="-less form body must parse linearly').toBeLessThan(5_000)

      // 4. With sso_state cookie and valid form_post params, parser extracts code & state cleanly.
      const validParamsRes = await anonymous.fetch(CALLBACK_PATH, {
        method: 'POST',
        headers: {
          ...nextIpHeaders(3),
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=dummy-state',
        },
        data: 'code=test-code&state=test-state',
        maxRedirects: 0,
      })

      expect(validParamsRes.status()).toBeGreaterThanOrEqual(300)
      expect(validParamsRes.status()).toBeLessThan(400)
      expect(validParamsRes.headers()['location']).toContain('/login?error=sso_failed')
    })
  })

  test('enforces configured IP rate limit on /api/sso/callback/oidc when enabled', async () => {
    test.skip(
      !isRateLimitEnabledInTestEnv(),
      'Requires OM_TEST_RATE_LIMIT_MODE=enabled (and OM_TEST_MODE=1 when OM_INTEGRATION_TEST=true)',
    )

    const points = resolveConfiguredPoints()
    const trustProxyDepth = resolveTrustProxyDepth()
    const baseOctet = randomInt(1, 240)
    const probeIpHeaders = buildForwardedForHeaders(`198.51.100.${baseOctet}`, trustProxyDepth)

    await withCredentialIsolatedRequest(async (anonymous) => {
      let rateLimitedRes: Awaited<ReturnType<typeof anonymous.fetch>> | null = null
      for (let attempt = 0; attempt <= points + 5; attempt += 1) {
        const res = await anonymous.fetch(CALLBACK_PATH, {
          method: 'POST',
          headers: {
            ...probeIpHeaders,
            [TEST_RATE_LIMIT_HEADER]: 'on',
            'content-type': 'application/x-www-form-urlencoded',
          },
          data: 'a=1',
          maxRedirects: 0,
        })
        if (res.status() === 429) {
          rateLimitedRes = res
          break
        }
      }

      expect(rateLimitedRes, 'exceeding callback IP rate limit must return 429').not.toBeNull()
      expect(await rateLimitedRes!.json()).toEqual({ error: expect.any(String) })
      expect(Number(rateLimitedRes!.headers()['retry-after'])).toBeGreaterThan(0)
      expect(rateLimitedRes!.headers()['x-ratelimit-limit']).toBe(String(points))
      expect(rateLimitedRes!.headers()['x-ratelimit-remaining']).toBe('0')

      // Forged/invalid sso_state cookies remain in the unverified bucket and cannot bypass exhaustion.
      const forgedStateRes = await anonymous.fetch(CALLBACK_PATH, {
        method: 'POST',
        headers: {
          ...probeIpHeaders,
          [TEST_RATE_LIMIT_HEADER]: 'on',
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=dummy-forged-state',
        },
        data: 'code=test-code&state=test-state',
        maxRedirects: 0,
      })
      expect(forgedStateRes.status(), 'forged sso_state must share the exhausted unverified bucket').toBe(429)

      if (trustProxyDepth >= 1) {
        const otherIpRes = await anonymous.fetch(CALLBACK_PATH, {
          method: 'POST',
          headers: {
            ...buildForwardedForHeaders(`198.51.100.${baseOctet + 1}`, trustProxyDepth),
            [TEST_RATE_LIMIT_HEADER]: 'on',
            'content-type': 'application/x-www-form-urlencoded',
          },
          data: 'a=1',
          maxRedirects: 0,
        })
        expect(otherIpRes.status(), 'a different client IP must retain an independent quota').toBeGreaterThanOrEqual(300)
        expect(otherIpRes.status()).toBeLessThan(400)
        expect(otherIpRes.headers()['location']).toContain('/login?error=sso_state_missing')
      }
    })
  })
})
