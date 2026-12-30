import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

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
 *  - When `OM_TEST_RATE_LIMIT_MODE=enabled`, repeated callback requests exhaust the IP quota and return 429.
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

test.describe('TC-SSO-016: OIDC callback DoS hardening (#14951)', () => {
  test('fast-rejects missing sso_state, enforces 16 KiB limit, parses "="-less bodies linearly, and rate-limits when enabled', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      // 1. Anonymous POST without sso_state cookie + 512 KiB "="-less payload fast-redirects without stalling healthz.
      const largeEqLess = 'a&'.repeat(256 * 1024)
      const startAnonymousMs = Date.now()
      const [missingCookieRes, healthDuringAnon] = await Promise.all([
        anonymous.fetch(CALLBACK_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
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
          'content-type': 'application/x-www-form-urlencoded',
          cookie: 'sso_state=dummy-state',
        },
        data: 'code=test-code&state=test-state',
        maxRedirects: 0,
      })

      expect(validParamsRes.status()).toBeGreaterThanOrEqual(300)
      expect(validParamsRes.status()).toBeLessThan(400)
      expect(validParamsRes.headers()['location']).toContain('/login?error=sso_failed')

      // 5. When rate limiting is active, repeated callback requests return 429 with rate-limit headers.
      if (process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled') {
        const points = resolveConfiguredPoints()
        let rateLimitedRes: Awaited<ReturnType<typeof anonymous.fetch>> | null = null
        for (let attempt = 0; attempt <= points + 5; attempt += 1) {
          const res = await anonymous.fetch(CALLBACK_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            data: 'a=1',
            maxRedirects: 0,
          })
          if (res.status() === 429) {
            rateLimitedRes = res
            break
          }
        }
        expect(rateLimitedRes, 'exceeding callback IP rate limit must return 429').not.toBeNull()
        expect(Number(rateLimitedRes!.headers()['retry-after'])).toBeGreaterThan(0)
        expect(rateLimitedRes!.headers()['x-ratelimit-limit']).toBe(String(points))
        expect(rateLimitedRes!.headers()['x-ratelimit-remaining']).toBe('0')
      }
    })
  })
})
