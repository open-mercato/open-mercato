import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { fetchJson, loginViaApi, setAuthCookie } from './helpers/securityFixtures'
import {
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  createPortalMfaUserInOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalMfaUserInOrganization,
  deleteStaffUserInOrganization,
  expectPortalMfaEnrollment,
  postPortalLogin,
  readPortalMfaStatus,
  readSessionFromResponse,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type StaffMfaStatus = { enrolled?: boolean; compliant?: boolean }
type LoginBody = { ok?: boolean; mfa_required?: boolean; mfa_step?: string }

const DAY_MS = 86_400_000

/**
 * TC-SEC-PORTAL-009: the portal enforcement deadline decides between forced enrolment and a grace
 * session, and enforcement audiences stay separate — a backoffice policy never gates portal sign-in and
 * a portal policy never gates backoffice sign-in.
 *
 * Every policy is scoped to a dedicated organization whose only members are this spec's customer user
 * and staff user, so neither the shared admin nor concurrently running portal specs are affected.
 * Covers: POST/DELETE /api/security/enforcement, POST /api/customer_accounts/login,
 * GET /api/security/portal/mfa/status, POST /api/auth/login, GET /api/security/users/[id]/mfa/status.
 */
test.describe('TC-SEC-PORTAL-009: portal enforcement deadline and audience separation', () => {
  test('deadline drives enrolment vs grace, and audiences do not leak across sign-in surfaces', async ({ request, page }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let customer: PortalMfaUserFixture | null = null
    let staff: DedicatedStaffUser | null = null
    let policyId: string | null = null

    const replacePolicy = async (input: Parameters<typeof createEnforcementPolicyInOrganization>[2]) => {
      if (!organization) throw new Error('[internal] dedicated organization missing')
      await deleteEnforcementPolicy(request, organization.superadminToken, policyId)
      policyId = null
      policyId = await createEnforcementPolicyInOrganization(request, organization, input)
    }

    try {
      organization = await createDedicatedPortalOrganization(request)
      customer = await createPortalMfaUserInOrganization(request, organization)
      staff = await createStaffUserInOrganization(request, organization, ['security.profile.view'])
      const customerCredentials = {
        email: customer.user.email,
        password: customer.user.password,
        tenantId: customer.tenantId,
      }
      const staffUser = staff
      const superadminToken = organization.superadminToken
      const scopeCookie = organization.scopeCookie
      const readStaffStatus = () => fetchJson<StaffMfaStatus>(
        request,
        'GET',
        `/api/security/users/${staffUser.id}/mfa/status`,
        { token: superadminToken, headers: { Cookie: scopeCookie } },
      )

      await replacePolicy({ audience: 'portal', enforcementDeadline: new Date(Date.now() - 60_000) })
      await withCredentialIsolatedRequest(async (portal) => {
        const overdue = await postPortalLogin(portal, customerCredentials)
        await expectPortalMfaEnrollment(overdue, 'past deadline, unenrolled')
      })

      await replacePolicy({ audience: 'portal', enforcementDeadline: new Date(Date.now() + DAY_MS) })
      await withCredentialIsolatedRequest(async (portal) => {
        const grace = await postPortalLogin(portal, customerCredentials)
        expect(grace.status(), 'future deadline signs the customer in').toBe(200)
        const graceBody = (await grace.json()) as LoginBody
        expect(graceBody.mfa_required ?? false, 'no MFA step before the deadline').toBe(false)
        const session = readSessionFromResponse(grace, 'future deadline login')
        const status = await readPortalMfaStatus(portal, session)
        expect(status.enforced, 'the grace session reports enforcement').toBe(true)
        expect(status.enrolled, 'the grace session reports no enrolment').toBe(false)
        expect(status.deadline, 'the grace session reports the deadline').toBeTruthy()
      })

      const staffLoginUnderPortalPolicy = await withCredentialIsolatedRequest((isolated) =>
        loginViaApi(isolated, staffUser.email, staffUser.password),
      )
      expect(staffLoginUnderPortalPolicy.mfa_required ?? false, 'a portal policy does not challenge backoffice login').toBe(false)
      const staffStatusUnderPortalPolicy = await readStaffStatus()
      expect(staffStatusUnderPortalPolicy.status).toBe(200)
      expect(staffStatusUnderPortalPolicy.body.compliant, 'a portal policy does not make staff non-compliant').toBe(true)

      await replacePolicy({ audience: 'portal', enforcementDeadline: new Date(Date.now() - 60_000) })
      await setAuthCookie(page, staffLoginUnderPortalPolicy.token)
      await page.goto('/backend')
      await expect(page, 'an overdue portal policy does not redirect backoffice users to enrolment').toHaveURL(/\/backend\/?$/)

      await replacePolicy({ audience: 'backoffice', enforcementDeadline: new Date(Date.now() - 60_000) })
      const staffStatusUnderBackofficePolicy = await readStaffStatus()
      expect(staffStatusUnderBackofficePolicy.status).toBe(200)
      expect(
        staffStatusUnderBackofficePolicy.body.compliant,
        'the backoffice policy is in force for staff of the organization',
      ).toBe(false)
      await withCredentialIsolatedRequest(async (portal) => {
        const portalLogin = await postPortalLogin(portal, customerCredentials)
        expect(portalLogin.status(), 'a backoffice policy does not gate portal login').toBe(200)
        const portalBody = (await portalLogin.json()) as LoginBody
        expect(portalBody.mfa_required ?? false, 'no portal MFA step from a backoffice policy').toBe(false)
        const session = readSessionFromResponse(portalLogin, 'portal login under a backoffice policy')
        const status = await readPortalMfaStatus(portal, session)
        expect(status.enforced, 'a backoffice policy does not enforce portal MFA').toBe(false)
      })

      await deleteEnforcementPolicy(request, organization.superadminToken, policyId)
      policyId = null
      await withCredentialIsolatedRequest(async (portal) => {
        const unenforced = await postPortalLogin(portal, customerCredentials)
        expect(unenforced.status()).toBe(200)
        readSessionFromResponse(unenforced, 'portal login without a policy')
      })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deleteStaffUserInOrganization(request, organization, staff)
      await deletePortalMfaUserInOrganization(request, organization, customer)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
