import { expect, test, type Page } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createPasskeyAuthenticator, generateNextTotpCode, generateTotpCode } from './helpers/securityFixtures'
import {
  CUSTOMER_AUTH_COOKIE,
  CUSTOMER_SESSION_COOKIE,
  PORTAL_MFA_BASE_PATH,
  PORTAL_PROFILE_PATH,
  completePendingPortalTotpEnrollment,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  expectNoSessionCookies,
  expectPortalMfaChallenge,
  expectPortalMfaEnrollment,
  portalCookieFetch,
  portalSessionFetch,
  postPortalLogin,
  readPendingPortalProviders,
  readPortalMethods,
  readSessionFromResponse,
  submitPortalRecoveryCode,
  verifyPortalChallenge,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type SetupBody = {
  setupId?: string
  clientData?: { secret?: string }
}

type ConfirmBody = {
  ok?: boolean
  recoveryCodes?: unknown
}

function resolveWebAuthnBaseUrl(): URL {
  const baseUrl = new URL(process.env.BASE_URL || 'http://localhost:3000')
  if (baseUrl.hostname === '127.0.0.1') baseUrl.hostname = 'localhost'
  return baseUrl
}

function absolute(baseUrl: URL, path: string): string {
  return new URL(path, baseUrl).href
}

async function enrolPasskeyAndReadRecoveryCodes(
  page: Page,
  baseUrl: URL,
  orgSlug: string,
  fixture: PortalMfaUserFixture,
): Promise<string[]> {
  const session = await withCredentialIsolatedRequest((portal) =>
    portalLogin(portal, {
      email: fixture.user.email,
      password: fixture.user.password,
      tenantId: fixture.tenantId,
    }),
  )
  await page.context().clearCookies()
  await page.context().addCookies([
    { name: CUSTOMER_AUTH_COOKIE, value: session.authToken, url: baseUrl.origin, sameSite: 'Lax' },
    { name: CUSTOMER_SESSION_COOKIE, value: session.sessionToken, url: baseUrl.origin, sameSite: 'Lax' },
  ])
  await page.goto(absolute(baseUrl, `/${orgSlug}/portal/security`), { waitUntil: 'domcontentloaded' })
  const addPasskey = page.getByRole('button', { name: 'Add passkey', exact: true })
  await expect(addPasskey).toBeVisible({ timeout: 15_000 })
  await expect
    .poll(
      () => addPasskey.evaluate((element) => Object.keys(element).some((key) => key.startsWith('__reactFiber'))),
      { timeout: 15_000 },
    )
    .toBe(true)

  await addPasskey.click()
  const reauthDialog = page.getByRole('dialog')
  await expect(reauthDialog).toBeVisible()
  await reauthDialog.getByLabel('Current password', { exact: true }).fill(fixture.user.password)
  const confirmPromise = page.waitForResponse(
    (response) => response.url().includes(`${PORTAL_MFA_BASE_PATH}/provider/passkey`) && response.request().method() === 'PUT',
    { timeout: 15_000 },
  )
  await reauthDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
  const [confirmResponse] = await Promise.all([
    confirmPromise,
    expect(reauthDialog).toBeHidden({ timeout: 15_000 }),
  ])
  expect(confirmResponse.status(), 'initial passkey confirmation').toBe(200)
  const confirmBody = (await confirmResponse.json()) as ConfirmBody
  expect(Array.isArray(confirmBody.recoveryCodes), 'initial passkey enrolment returns recovery codes').toBe(true)
  return (confirmBody.recoveryCodes as unknown[]).map((code) => String(code))
}

/**
 * TC-SEC-PORTAL-025 (#13944): once a portal user has an active policy-allowed MFA factor,
 * any other open forced-enrolment setup cookie/challenge is invalidated and refused.
 *
 * Covers:
 * (a) Two concurrent setup cookies: first enrols and confirms -> second is refused across
 *     GET /challenge, GET /providers, POST /provider/*, and PUT /provider/* (even with a
 *     setupId prepared before the owner confirmed); also refused when enrolled via /portal/security.
 * (b) User whose ONLY existing method is disallowed by portal policy still completes forced
 *     enrolment of an allowed method, while a second setup cookie is refused once that allowed
 *     method is confirmed.
 * (c) Normal single forced enrolment completes and subsequent sign-ins require the MFA challenge.
 */
test.describe('TC-SEC-PORTAL-025: stale portal MFA setup cookies are refused after factor enrolment', () => {
  test('two setup cookies -> first confirms -> second is refused, and subsequent login requires MFA challenge', async ({ request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const userFixture = fixture
      const credentials = {
        email: userFixture.user.email,
        password: userFixture.user.password,
        tenantId: userFixture.tenantId,
      }
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        allowedMethods: ['totp', 'passkey'],
        enforcementDeadline: null,
      })

      await withCredentialIsolatedRequest(async (portal) => {
        const attackerLogin = await postPortalLogin(portal, credentials)
        const attackerPending = await expectPortalMfaEnrollment(attackerLogin, 'attacker setup cookie')
        const ownerLogin = await postPortalLogin(portal, credentials)
        const ownerPending = await expectPortalMfaEnrollment(ownerLogin, 'owner setup cookie')
        expect(attackerPending.challengeId).not.toBe(ownerPending.challengeId)

        // Attacker starts setup BEFORE owner confirms so they hold a live setupId.
        const attackerPreSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          attackerPending.pendingCookieHeader,
          { label: 'Attacker pre-prepared TOTP' },
        )
        expect(attackerPreSetup.status(), 'attacker pre-setup succeeds before any factor exists').toBe(200)
        const attackerSetup = await readJsonSafe<SetupBody>(attackerPreSetup)
        expect(typeof attackerSetup?.setupId).toBe('string')
        expect(typeof attackerSetup?.clientData?.secret).toBe('string')

        // Owner enrols and confirms TOTP with the owner setup cookie.
        const ownerEnrollment = await completePendingPortalTotpEnrollment(portal, ownerPending)
        const ownerProfile = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, ownerEnrollment.session)
        expect(ownerProfile.status(), 'owner session works after forced enrolment').toBe(200)

        // Stale attacker setup cookie is refused across every setup endpoint and mints no session.
        const staleChallenge = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/challenge`,
          attackerPending.pendingCookieHeader,
        )
        expect(staleChallenge.status(), 'GET /challenge refuses stale setup cookie').toBe(410)

        const staleProviders = await portalCookieFetch(
          portal,
          'GET',
          `${PORTAL_MFA_BASE_PATH}/providers`,
          attackerPending.pendingCookieHeader,
        )
        expect(staleProviders.status(), 'GET /providers refuses stale setup cookie').toBe(410)

        const staleNewSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/passkey`,
          attackerPending.pendingCookieHeader,
          { label: 'Attacker passkey after owner enrolled' },
        )
        expect(staleNewSetup.status(), 'POST /provider/passkey refuses stale setup cookie').toBe(410)
        expectNoSessionCookies(staleNewSetup, 'stale POST /provider/passkey')

        const staleConfirm = await portalCookieFetch(
          portal,
          'PUT',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          attackerPending.pendingCookieHeader,
          {
            setupId: attackerSetup?.setupId as string,
            payload: { code: generateTotpCode(attackerSetup?.clientData?.secret as string) },
          },
        )
        expect(staleConfirm.status(), 'PUT /provider/totp refuses stale setup cookie with pre-prepared setupId').toBe(410)
        expectNoSessionCookies(staleConfirm, 'stale PUT /provider/totp')

        // Only the owner's single TOTP factor is enrolled.
        const methods = await readPortalMethods(portal, ownerEnrollment.session)
        expect((methods.methods ?? []).map((method) => method.type)).toEqual(['totp'])

        // Subsequent sign-in requires MFA verification against the owner's TOTP factor.
        const followUpLogin = await postPortalLogin(portal, credentials)
        const challenge = await expectPortalMfaChallenge(followUpLogin, 'subsequent sign-in after enrolment')
        const verify = await verifyPortalChallenge(portal, challenge, generateNextTotpCode(ownerEnrollment.secret))
        expect(verify.status(), 'subsequent login TOTP verification succeeds').toBe(200)
        const verifiedSession = readSessionFromResponse(verify, 'subsequent login TOTP verification')
        const verifiedProfile = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, verifiedSession)
        expect(verifiedProfile.status(), 'session after MFA challenge accesses portal profile').toBe(200)
      })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })

  test('an open setup cookie is also refused when the owner enrols via the Security page', async ({ request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const userFixture = fixture
      const credentials = {
        email: userFixture.user.email,
        password: userFixture.user.password,
        tenantId: userFixture.tenantId,
      }

      // Owner signs in before enforcement is turned on and keeps an authenticated session.
      const ownerSession = await withCredentialIsolatedRequest((portal) => portalLogin(portal, credentials))

      // Enforcement turns on (overdue); attacker gets a setup cookie.
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        allowedMethods: ['totp', 'passkey'],
        enforcementDeadline: null,
      })

      await withCredentialIsolatedRequest(async (portal) => {
        const attackerPending = await expectPortalMfaEnrollment(
          await postPortalLogin(portal, credentials),
          'attacker setup cookie before Security-page enrolment',
        )
        const attackerPreSetupRes = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          attackerPending.pendingCookieHeader,
          { label: 'Attacker pre-prepared TOTP' },
        )
        expect(attackerPreSetupRes.status(), 'attacker pre-setup succeeds before Security-page enrolment').toBe(200)
        const attackerPreSetup = await readJsonSafe<SetupBody>(attackerPreSetupRes)
        expect(typeof attackerPreSetup?.setupId).toBe('string')
        expect(typeof attackerPreSetup?.clientData?.secret).toBe('string')

        // Owner enrols TOTP through the authenticated Security-page endpoint.
        const ownerSetupRes = await portalSessionFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          ownerSession,
          { label: 'Owner Security-page TOTP', reauth: { currentPassword: userFixture.user.password } },
        )
        expect(ownerSetupRes.status(), 'owner Security-page setup').toBe(200)
        const ownerSetup = await readJsonSafe<SetupBody>(ownerSetupRes)
        const ownerConfirmRes = await portalSessionFetch(
          portal,
          'PUT',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          ownerSession,
          {
            setupId: ownerSetup?.setupId as string,
            payload: { code: generateTotpCode(ownerSetup?.clientData?.secret as string) },
          },
        )
        expect(ownerConfirmRes.status(), 'owner Security-page confirm').toBe(200)

        // Attacker's open setup cookie and pre-prepared setupId are now refused.
        const staleSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/passkey`,
          attackerPending.pendingCookieHeader,
          { label: 'Attacker passkey' },
        )
        expect(staleSetup.status(), 'POST /provider/passkey refused after Security-page enrolment').toBe(410)
        expectNoSessionCookies(staleSetup, 'stale setup after Security-page enrolment')

        const staleConfirm = await portalCookieFetch(
          portal,
          'PUT',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          attackerPending.pendingCookieHeader,
          {
            setupId: attackerPreSetup?.setupId as string,
            payload: { code: generateTotpCode(attackerPreSetup?.clientData?.secret as string) },
          },
        )
        expect(staleConfirm.status(), 'PUT /provider/totp refused after Security-page enrolment').toBe(410)
        expectNoSessionCookies(staleConfirm, 'stale confirm after Security-page enrolment')
      })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })

  test('user with only a policy-disallowed method still completes forced setup while a second setup cookie is refused afterward', async ({
    page,
    request,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Passkey fixture enrolment relies on the Chromium CDP virtual authenticator.')
    test.slow()
    const baseUrl = resolveWebAuthnBaseUrl()
    let organization: DedicatedPortalOrganization | null = null
    let fixture: PortalMfaUserFixture | null = null
    let policyId: string | null = null
    let removeAuthenticator: (() => Promise<void>) | undefined

    try {
      organization = await createDedicatedPortalOrganization(request)
      fixture = await createPortalMfaUserInOrganization(request, organization)
      const userFixture = fixture
      const credentials = {
        email: userFixture.user.email,
        password: userFixture.user.password,
        tenantId: userFixture.tenantId,
      }

      // Enrol a passkey (which will become disallowed once the TOTP-only policy is enabled).
      await page.goto(absolute(baseUrl, `/${organization.orgSlug}/portal/login`), { waitUntil: 'domcontentloaded' })
      removeAuthenticator = await createPasskeyAuthenticator(page)
      const recoveryCodes = await enrolPasskeyAndReadRecoveryCodes(page, baseUrl, organization.orgSlug, userFixture)
      expect(recoveryCodes.length).toBeGreaterThanOrEqual(2)

      // Enforce an overdue TOTP-only portal policy so the existing passkey is disallowed.
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        allowedMethods: ['totp'],
        enforcementDeadline: null,
      })

      await withCredentialIsolatedRequest(async (portal) => {
        // Two sign-ins pass the existing passkey challenge via recovery codes and both receive setup cookies.
        const firstChallenge = await expectPortalMfaChallenge(
          await postPortalLogin(portal, credentials),
          'first sign-in with only disallowed passkey',
        )
        const firstEnroll = await expectPortalMfaEnrollment(
          await submitPortalRecoveryCode(portal, firstChallenge, recoveryCodes[0] as string),
          'first continuation into forced TOTP setup',
        )

        const secondChallenge = await expectPortalMfaChallenge(
          await postPortalLogin(portal, credentials),
          'second sign-in with only disallowed passkey',
        )
        const secondEnroll = await expectPortalMfaEnrollment(
          await submitPortalRecoveryCode(portal, secondChallenge, recoveryCodes[1] as string),
          'second continuation into forced TOTP setup',
        )

        // Disallowed-method user can inspect providers and enrol the policy-allowed TOTP method.
        const providers = await readPendingPortalProviders(portal, firstEnroll)
        expect((providers.providers ?? []).map((provider) => provider.type)).toEqual(['totp'])

        const disallowedSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/passkey`,
          firstEnroll.pendingCookieHeader,
          { label: 'Disallowed passkey' },
        )
        expect(disallowedSetup.status(), 'disallowed provider stays rejected with 403').toBe(403)

        const totpSetupRes = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          firstEnroll.pendingCookieHeader,
          { label: 'Policy-allowed TOTP' },
        )
        expect(totpSetupRes.status(), 'TOTP setup succeeds for user with only a disallowed passkey').toBe(200)
        const totpSetup = await readJsonSafe<SetupBody>(totpSetupRes)
        const totpSecret = totpSetup?.clientData?.secret as string
        expect(typeof totpSetup?.setupId).toBe('string')
        expect(typeof totpSecret).toBe('string')

        const totpConfirmRes = await portalCookieFetch(
          portal,
          'PUT',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          firstEnroll.pendingCookieHeader,
          { setupId: totpSetup?.setupId as string, payload: { code: generateTotpCode(totpSecret) } },
        )
        expect(totpConfirmRes.status(), 'TOTP confirmation completes forced setup and issues session').toBe(200)
        const enrolledSession = readSessionFromResponse(totpConfirmRes, 'TOTP confirmation for disallowed-only user')
        const profile = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, enrolledSession)
        expect(profile.status()).toBe(200)

        // Once the allowed TOTP method is active, the second setup cookie is refused.
        const staleSecondSetup = await portalCookieFetch(
          portal,
          'POST',
          `${PORTAL_MFA_BASE_PATH}/provider/totp`,
          secondEnroll.pendingCookieHeader,
          { label: 'Stale second setup cookie' },
        )
        expect(staleSecondSetup.status(), 'second setup cookie refused after allowed method is confirmed').toBe(410)
        expectNoSessionCookies(staleSecondSetup, 'second setup cookie after allowed method confirmed')

        // Subsequent sign-in verifies against TOTP and opens a session directly.
        const finalLogin = await postPortalLogin(portal, credentials)
        const finalChallenge = await expectPortalMfaChallenge(finalLogin, 'sign-in after enrolling allowed TOTP')
        const finalVerify = await verifyPortalChallenge(portal, finalChallenge, generateNextTotpCode(totpSecret))
        expect(finalVerify.status(), 'TOTP verification succeeds on subsequent sign-in').toBe(200)
        readSessionFromResponse(finalVerify, 'subsequent sign-in after allowed TOTP enrolment')
      })
    } finally {
      await removeAuthenticator?.().catch(() => undefined)
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deletePortalMfaUserInOrganization(request, organization, fixture)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
