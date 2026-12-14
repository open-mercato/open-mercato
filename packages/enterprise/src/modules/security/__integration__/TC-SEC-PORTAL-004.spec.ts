import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { generateNextTotpCode } from './helpers/securityFixtures'
import {
  CUSTOMER_AUTH_COOKIE,
  createPortalMfaUserFixture,
  deletePortalMfaUserFixture,
  enrollPortalTotp,
  expectedMfaMaxAttempts,
  expectedPortalMfaFailureLimit,
  invalidTotpCode,
  isPortalMfaFailureLimiterActive,
  readCustomerFailedLoginAttempts,
  readSetCookieValue,
  startPortalMfaSignIn,
  submitPortalRecoveryCode,
  verifyPortalChallenge,
  type PortalMfaPendingSignIn,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type VerifyFailureBody = {
  ok?: boolean
  attemptsRemaining?: number
}

async function exhaustChallenge(
  portal: APIRequestContext,
  pending: PortalMfaPendingSignIn,
  secret: string,
  maxAttempts: number,
): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await verifyPortalChallenge(portal, pending, invalidTotpCode(secret))
    const body = await readJsonSafe<VerifyFailureBody>(response)
    expect(body?.ok, `wrong code #${attempt} is rejected`).toBe(false)
    if (attempt < maxAttempts) {
      expect(response.status(), `wrong code #${attempt}`).toBe(401)
      expect(body?.attemptsRemaining, `attemptsRemaining after wrong code #${attempt}`).toBe(maxAttempts - attempt)
    } else {
      expect(response.status(), 'last wrong code exhausts the challenge').toBe(410)
      expect(body?.attemptsRemaining).toBe(0)
    }
  }
}

test.describe('TC-SEC-PORTAL-004: wrong second-factor codes exhaust the portal challenge', () => {
  test('attempts decrement to an exhausted challenge without touching the password lockout counter', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const maxAttempts = expectedMfaMaxAttempts()
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)

      await withCredentialIsolatedRequest(async (portal) => {
        const pending = await startPortalMfaSignIn(portal, enrolledFixture)
        const failedLoginAttemptsBefore = await readCustomerFailedLoginAttempts(enrolledFixture.user.id)

        await exhaustChallenge(portal, pending, enrollment.secret, maxAttempts)

        const correctAfterExhaustion = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(correctAfterExhaustion.status(), 'even a correct code cannot revive an exhausted challenge').toBe(410)
        expect(readSetCookieValue(correctAfterExhaustion, CUSTOMER_AUTH_COOKIE) ?? '').toBe('')

        expect(
          await readCustomerFailedLoginAttempts(enrolledFixture.user.id),
          'second-factor failures do not count as password failures',
        ).toBe(failedLoginAttemptsBefore)
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })

  test('restarting login after repeated failures hits the per-principal failure limiter', async ({ request }) => {
    test.skip(
      !isPortalMfaFailureLimiterActive(),
      'the per-principal portal MFA failure limiter is inert unless the app runs with OM_TEST_MODE=1 and OM_TEST_RATE_LIMIT_MODE=enabled',
    )
    const adminToken = await getAuthToken(request, 'admin')
    const maxAttempts = expectedMfaMaxAttempts()
    const failureLimit = expectedPortalMfaFailureLimit()
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)

      await withCredentialIsolatedRequest(async (portal) => {
        let failures = 0
        while (failures < failureLimit) {
          const pending = await startPortalMfaSignIn(portal, enrolledFixture)
          const attemptsThisChallenge = Math.min(maxAttempts, failureLimit - failures)
          for (let attempt = 1; attempt <= attemptsThisChallenge; attempt += 1) {
            const response = await verifyPortalChallenge(portal, pending, invalidTotpCode(enrollment.secret))
            expect([401, 410], `wrong code #${failures + 1} is rejected`).toContain(response.status())
            failures += 1
          }
        }

        const pending = await startPortalMfaSignIn(portal, enrolledFixture)
        const limitedVerify = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(limitedVerify.status(), 'correct code after a correct password is still limited').toBe(429)
        expect(readSetCookieValue(limitedVerify, CUSTOMER_AUTH_COOKIE) ?? '').toBe('')

        const limitedRecovery = await submitPortalRecoveryCode(portal, pending, enrollment.recoveryCodes[0] as string)
        expect(limitedRecovery.status(), 'recovery code is limited by the same principal limiter').toBe(429)
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })
})
