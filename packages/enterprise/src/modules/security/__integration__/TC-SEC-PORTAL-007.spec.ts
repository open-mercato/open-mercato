import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { generateSecureToken, hashToken } from '@open-mercato/core/modules/customer_accounts/lib/tokenGenerator'
import { generateNextTotpCode, generateTotpCode } from './helpers/securityFixtures'
import {
  PORTAL_MFA_BASE_PATH,
  completePendingPortalTotpEnrollment,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserFixture,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserFixture,
  deletePortalMfaUserInOrganization,
  enrollPortalTotp,
  expectNoSessionCookies,
  expectPortalMfaEnrollment,
  expectedRecoveryCodeCount,
  organizationRequest,
  portalCookieFetch,
  postPortalLogin,
  readPortalMethods,
  readSessionFromResponse,
  startPortalMfaSignIn,
  submitPortalRecoveryCode,
  verifyPortalChallenge,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

async function seedPasswordResetToken(userId: string): Promise<string> {
  const rawToken = generateSecureToken()
  const tokenHash = hashToken(rawToken)
  await withClient((client) =>
    client.query(
      `insert into customer_user_password_resets (id, user_id, token, expires_at, created_at)
       values (gen_random_uuid(), $1, $2, now() + interval '15 minutes', now())`,
      [userId, tokenHash],
    ),
  )
  return rawToken
}

test.describe('TC-SEC-PORTAL-007: password reset keeps the portal second factor and revokes pending MFA sign-ins', () => {
  test('reset-confirm mints no session, keeps the MFA method, and the next login is challenged', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)
      const newPassword = customerTestPassword()
      const rawToken = await seedPasswordResetToken(enrolledFixture.user.id)

      await withCredentialIsolatedRequest(async (portal) => {
        const resetResponse = await portal.post('/api/customer_accounts/password/reset-confirm', {
          data: { token: rawToken, password: newPassword },
          headers: { 'Content-Type': 'application/json' },
        })
        expect(resetResponse.status(), 'reset-confirm').toBe(200)
        const resetBody = await readJsonSafe<Record<string, unknown>>(resetResponse)
        expect(resetBody?.ok).toBe(true)
        expect(resetBody && Object.prototype.hasOwnProperty.call(resetBody, 'user'), 'reset returns no session payload').toBe(false)
        expectNoSessionCookies(resetResponse, 'POST /password/reset-confirm')

        const oldPasswordLogin = await postPortalLogin(portal, {
          email: enrolledFixture.user.email,
          password: enrolledFixture.user.password,
          tenantId: enrolledFixture.tenantId,
        })
        expect(oldPasswordLogin.status(), 'the old password no longer works').toBe(401)

        const pending = await startPortalMfaSignIn(portal, enrolledFixture, newPassword)
        const verifyResponse = await verifyPortalChallenge(portal, pending, generateNextTotpCode(enrollment.secret))
        expect(verifyResponse.status(), 'the pre-reset authenticator still completes sign-in').toBe(200)
        const session = readSessionFromResponse(verifyResponse, 'post-reset TOTP verify')

        const methods = await readPortalMethods(portal, session)
        expect(methods.methods?.map((method) => method.type), 'MFA method survives the reset').toEqual(['totp'])
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })

  test('a pending MFA verification started with the old password is rejected after password reset', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let fixture: PortalMfaUserFixture | null = null

    try {
      fixture = await createPortalMfaUserFixture(request, adminToken)
      const enrolledFixture = fixture
      const enrollment = await enrollPortalTotp(enrolledFixture)
      const newPassword = customerTestPassword()

      await withCredentialIsolatedRequest(async (portal) => {
        const preResetPending = await startPortalMfaSignIn(portal, enrolledFixture)
        const rawToken = await seedPasswordResetToken(enrolledFixture.user.id)

        const resetResponse = await portal.post('/api/customer_accounts/password/reset-confirm', {
          data: { token: rawToken, password: newPassword },
          headers: { 'Content-Type': 'application/json' },
        })
        expect(resetResponse.status(), 'reset-confirm').toBe(200)

        const challengeResponse = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          preResetPending.pendingCookieHeader,
        )
        expect(challengeResponse.status(), 'pre-reset GET /challenge is rejected').toBe(401)

        const prepareResponse = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/prepare`,
          preResetPending.pendingCookieHeader,
          { challengeId: preResetPending.challengeId, methodType: 'totp' },
        )
        expect(prepareResponse.status(), 'pre-reset POST /prepare is rejected').toBe(401)

        const verifyResponse = await verifyPortalChallenge(
          portal,
          preResetPending,
          generateNextTotpCode(enrollment.secret),
        )
        expect(verifyResponse.status(), 'pre-reset POST /verify is rejected').toBe(401)
        expectNoSessionCookies(verifyResponse, 'pre-reset POST /verify')

        const recoveryResponse = await submitPortalRecoveryCode(
          portal,
          preResetPending,
          enrollment.recoveryCodes[0],
        )
        expect(recoveryResponse.status(), 'pre-reset POST /recovery is rejected').toBe(401)
        expectNoSessionCookies(recoveryResponse, 'pre-reset POST /recovery')

        const freshPending = await startPortalMfaSignIn(portal, enrolledFixture, newPassword)
        const freshVerify = await verifyPortalChallenge(
          portal,
          freshPending,
          generateNextTotpCode(enrollment.secret),
        )
        expect(freshVerify.status(), 'post-reset sign-in with the new password completes').toBe(200)
        const session = readSessionFromResponse(freshVerify, 'post-reset TOTP verify')

        const methods = await readPortalMethods(portal, session)
        expect(methods.recoveryCodesRemaining, 'rejected recovery attempt did not consume a code').toBe(expectedRecoveryCodeCount())
      })
    } finally {
      await deletePortalMfaUserFixture(request, adminToken, fixture)
    }
  })

  test('a pending forced MFA enrolment started with the old password is rejected after password reset or admin reset', async ({ request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      const dedicatedOrg = organization
      policyId = await createEnforcementPolicyInOrganization(request, dedicatedOrg, {
        audience: 'portal',
        isEnforced: true,
        allowedMethods: ['totp'],
        enforcementDeadline: new Date(Date.now() - 60_000),
      })
      fixture = await createPortalMfaUserInOrganization(request, dedicatedOrg)
      const unenrolledFixture = fixture
      const resetPassword = customerTestPassword()
      const adminPassword = customerTestPassword()

      await withCredentialIsolatedRequest(async (portal) => {
        const preResetLogin = await postPortalLogin(portal, {
          email: unenrolledFixture.user.email,
          password: unenrolledFixture.user.password,
          tenantId: unenrolledFixture.tenantId,
        })
        const preResetEnroll = await expectPortalMfaEnrollment(preResetLogin, 'pre-reset login requiring enrolment')

        const preResetSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          preResetEnroll.pendingCookieHeader,
          { label: 'Pre-reset setup' },
        )
        expect(preResetSetup.status(), 'pre-reset setup starts before reset').toBe(200)
        const setupBody = await readJsonSafe<{ setupId?: string; clientData?: { secret?: string } }>(preResetSetup)
        const setupId = setupBody?.setupId
        const setupSecret = setupBody?.clientData?.secret
        expect(typeof setupId, 'pre-reset setup id').toBe('string')
        expect(typeof setupSecret, 'pre-reset setup secret').toBe('string')

        const rawToken = await seedPasswordResetToken(unenrolledFixture.user.id)
        const resetResponse = await portal.post('/api/customer_accounts/password/reset-confirm', {
          data: { token: rawToken, password: resetPassword },
          headers: { 'Content-Type': 'application/json' },
        })
        expect(resetResponse.status(), 'reset-confirm').toBe(200)

        const staleChallenge = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          preResetEnroll.pendingCookieHeader,
        )
        expect(staleChallenge.status(), 'pre-reset enrolment GET /challenge is rejected').toBe(401)

        const staleProviders = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/providers`,
          preResetEnroll.pendingCookieHeader,
        )
        expect(staleProviders.status(), 'pre-reset enrolment GET /providers is rejected').toBe(401)

        const staleSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          preResetEnroll.pendingCookieHeader,
          { label: 'Attacker authenticator' },
        )
        expect(staleSetup.status(), 'pre-reset enrolment POST /provider/totp is rejected').toBe(401)

        const staleConfirm = await portalCookieFetch(
          portal,
          'PUT',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          preResetEnroll.pendingCookieHeader,
          {
            setupId: setupId as string,
            payload: { code: generateTotpCode(setupSecret as string) },
          },
        )
        expect(staleConfirm.status(), 'pre-reset enrolment PUT /provider/totp is rejected').toBe(401)
        expectNoSessionCookies(staleConfirm, 'pre-reset enrolment PUT /provider/totp')

        const midLogin = await postPortalLogin(portal, {
          email: unenrolledFixture.user.email,
          password: resetPassword,
          tenantId: unenrolledFixture.tenantId,
        })
        const preAdminResetEnroll = await expectPortalMfaEnrollment(
          midLogin,
          'account still has no attacker factor after rejected pre-reset confirm',
        )

        const adminReset = await organizationRequest(
          request,
          dedicatedOrg,
          'POST',
          `/api/customer_accounts/admin/users/${unenrolledFixture.user.id}/reset-password`,
          { newPassword: adminPassword },
        )
        expect(adminReset.status(), 'admin password reset').toBe(200)

        const staleAfterAdminReset = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          preAdminResetEnroll.pendingCookieHeader,
          { label: 'After admin reset' },
        )
        expect(staleAfterAdminReset.status(), 'enrolment cookie predating admin password reset is rejected').toBe(401)
        expectNoSessionCookies(staleAfterAdminReset, 'post-admin-reset stale enrolment POST')

        const finalLogin = await postPortalLogin(portal, {
          email: unenrolledFixture.user.email,
          password: adminPassword,
          tenantId: unenrolledFixture.tenantId,
        })
        const validEnroll = await expectPortalMfaEnrollment(finalLogin, 'fresh post-reset login requiring enrolment')
        const completed = await completePendingPortalTotpEnrollment(portal, validEnroll)
        const methods = await readPortalMethods(portal, completed.session)
        expect(methods.methods?.map((method) => method.type), 'owner completes enrolment cleanly').toEqual(['totp'])
      })
    } finally {
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
