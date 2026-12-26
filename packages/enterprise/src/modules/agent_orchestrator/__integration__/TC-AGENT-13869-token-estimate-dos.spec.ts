import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AGENT-13869 — Token estimate endpoint DoS hardening (issue #13869).
 *
 * Covers:
 *  - Unauthenticated request -> 401.
 *  - Authenticated caller without `agent_orchestrator.agents.view` -> 403.
 *  - Control: ordinary text returns 200 `{ tokens, encoding: 'o200k_base' }`.
 *  - Special tokens (`<|endoftext|>`, `<|im_start|>`) return 200 instead of 500.
 *  - 20,000-character repeated non-whitespace run returns 200 quickly without
 *    stalling the event loop (verified alongside `/api/healthz`).
 *  - Oversized payload (20,001 characters) returns 413.
 *  - Invalid payload shape returns 400.
 *  - When `OM_TEST_RATE_LIMIT_MODE=enabled`, per-user rate limiting returns 429
 *    with `Retry-After` and `X-RateLimit-*` headers once exhausted while a second
 *    user keeps an independent bucket.
 */

const BASE_URL = process.env.BASE_URL?.trim() || null
const resolveUrl = (path: string): string => (BASE_URL ? `${BASE_URL}${path}` : path)
const ESTIMATE_PATH = '/api/agent_orchestrator/tokens/estimate'
const HEALTHZ_PATH = '/api/healthz'
const MAX_TEXT_LENGTH = 20_000

test('TC-AGENT-13869: token estimate caps input length, handles special tokens, stays fast, and enforces per-user rate limits', async ({ request }) => {
  const unauthRes = await request.post(resolveUrl(ESTIMATE_PATH), {
    data: { text: 'hello world' },
  })
  expect(unauthRes.status(), 'unauthenticated caller must get 401').toBe(401)

  const admin = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(admin)
  const stamp = randomUUID()
  const password = `QaTokenEst1!${stamp}`

  await withCredentialIsolatedRequest(async (provisioning) => {
    const superadmin = await getAuthToken(provisioning, 'superadmin')
    const roleIds: string[] = []
    const userIds: string[] = []

    const makeActor = async (label: string, features: string[]) => {
      const roleName = `qa-tok-est-${label}-${stamp}`
      const email = `${roleName}@example.test`
      const roleId = await createRoleFixture(provisioning, superadmin, { name: roleName, tenantId })
      roleIds.push(roleId)
      await setRoleAclFeatures(provisioning, superadmin, {
        roleId,
        features,
        organizations: [organizationId],
      })
      const userId = await createUserFixture(provisioning, superadmin, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })
      userIds.push(userId)
      return getAuthToken(request, email, password)
    }

    try {
      const noAccessToken = await makeActor('no-access', [])
      const viewerAToken = await makeActor('viewer-a', ['agent_orchestrator.agents.view'])
      const viewerBToken = await makeActor('viewer-b', ['agent_orchestrator.agents.view'])

      // 1. Missing ACL feature -> 403
      const forbiddenRes = await apiRequest(request, 'POST', ESTIMATE_PATH, {
        token: noAccessToken,
        data: { text: 'hello world' },
      })
      expect(forbiddenRes.status(), 'caller without agent_orchestrator.agents.view must get 403').toBe(403)

      // 2. Control: ordinary text -> 200
      const controlRes = await apiRequest(request, 'POST', ESTIMATE_PATH, {
        token: viewerAToken,
        data: { text: 'hello world, this is a normal prompt for token estimation.' },
      })
      expect(controlRes.status(), 'ordinary text should succeed').toBe(200)
      const controlBody = await readJsonSafe<{ tokens?: number; encoding?: string }>(controlRes)
      expect(controlBody?.tokens).toBeGreaterThan(0)
      expect(controlBody?.encoding).toBe('o200k_base')

      // 3. Special tokens -> 200 (not 500)
      const specialRes = await apiRequest(request, 'POST', ESTIMATE_PATH, {
        token: viewerAToken,
        data: { text: 'prefix <|endoftext|> <|im_start|>user<|im_end|> suffix' },
      })
      expect(specialRes.status(), 'special token text must return 200 rather than 500').toBe(200)
      const specialBody = await readJsonSafe<{ tokens?: number; encoding?: string }>(specialRes)
      expect(specialBody?.tokens).toBeGreaterThan(0)
      expect(specialBody?.encoding).toBe('o200k_base')

      // 4. 20,000-character repeated non-whitespace run -> 200 quickly without blocking healthz
      const startMs = Date.now()
      const [longRunRes, healthRes] = await Promise.all([
        apiRequest(request, 'POST', ESTIMATE_PATH, {
          token: viewerAToken,
          data: { text: 'm'.repeat(MAX_TEXT_LENGTH) },
        }),
        request.get(resolveUrl(HEALTHZ_PATH)),
      ])
      const elapsedMs = Date.now() - startMs
      expect(longRunRes.status(), '20,000-char repeated run must succeed').toBe(200)
      expect(healthRes.status(), 'health check during estimation must stay responsive').toBe(200)
      expect(elapsedMs, '20,000-char repeated run must not stall the server').toBeLessThan(5_000)
      const longRunBody = await readJsonSafe<{ tokens?: number; encoding?: string }>(longRunRes)
      expect(longRunBody?.tokens).toBeGreaterThan(0)
      expect(longRunBody?.encoding).toBe('o200k_base')

      // 5. Oversized payload (20,001 chars) -> 413
      const oversizeRes = await apiRequest(request, 'POST', ESTIMATE_PATH, {
        token: viewerAToken,
        data: { text: 'a'.repeat(MAX_TEXT_LENGTH + 1) },
      })
      expect(oversizeRes.status(), 'payload exceeding 20,000 chars must return 413').toBe(413)
      const oversizeBody = await readJsonSafe<{ error?: string }>(oversizeRes)
      expect(oversizeBody?.error).toBe('Text is too long to estimate')

      // 6. Invalid payload shape -> 400
      const invalidRes = await apiRequest(request, 'POST', ESTIMATE_PATH, {
        token: viewerAToken,
        data: { text: 12345 },
      })
      expect(invalidRes.status(), 'non-string text must return 400').toBe(400)

      // 7. Per-user rate limit when rate limiting is enabled in the test environment
      if (process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled') {
        const points = Number(process.env.RATE_LIMIT_AGENT_ORCH_TOKEN_ESTIMATE_POINTS ?? 30)
        // viewerA has already made 5 authenticated requests above (control, special, longRun, oversize, invalid).
        let rateLimitedRes = null as Awaited<ReturnType<typeof apiRequest>> | null
        for (let attempt = 0; attempt <= points; attempt += 1) {
          const res = await apiRequest(request, 'POST', ESTIMATE_PATH, {
            token: viewerAToken,
            data: { text: `rate-limit-probe-${attempt}` },
          })
          if (res.status() === 429) {
            rateLimitedRes = res
            break
          }
          expect(res.status(), `attempt ${attempt} before ceiling must succeed`).toBe(200)
        }
        expect(rateLimitedRes, 'exceeding per-user quota must return 429').not.toBeNull()
        expect(rateLimitedRes!.status()).toBe(429)
        expect(Number(rateLimitedRes!.headers()['retry-after'])).toBeGreaterThan(0)
        expect(rateLimitedRes!.headers()['x-ratelimit-limit']).toBe(String(points))
        expect(rateLimitedRes!.headers()['x-ratelimit-remaining']).toBe('0')

        // viewerB has an independent per-user bucket and must remain allowed.
        const viewerBRes = await apiRequest(request, 'POST', ESTIMATE_PATH, {
          token: viewerBToken,
          data: { text: 'separate user bucket' },
        })
        expect(viewerBRes.status(), 'another user must not be blocked by viewerA quota').toBe(200)
      }
    } finally {
      for (const id of userIds) await deleteUserIfExists(provisioning, superadmin, id)
      for (const id of roleIds) await deleteRoleIfExists(provisioning, superadmin, id)
    }
  })
})
