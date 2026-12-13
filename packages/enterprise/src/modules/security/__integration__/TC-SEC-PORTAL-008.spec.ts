import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { customerTestPassword, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  PORTAL_INVITATION_ACCEPT_PATH,
  PORTAL_PROFILE_PATH,
  completePendingPortalTotpEnrollment,
  createCustomerRoleInOrganization,
  createDedicatedPortalOrganization,
  createEnforcementPolicyInOrganization,
  deleteCustomerRoleInOrganization,
  deleteCustomerUserInOrganization,
  deleteDedicatedPortalOrganization,
  deleteEnforcementPolicy,
  deletePortalInvitationRows,
  expectPortalMfaEnrollment,
  invitePortalUserInOrganization,
  portalSessionFetch,
  readPendingPortalProviders,
  readPortalMfaStatus,
  type DedicatedPortalOrganization,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

/**
 * TC-SEC-PORTAL-008: accepting a portal invitation while a portal MFA policy is enforced without a
 * deadline does not issue a session; it starts forced enrolment, and enrolling through the pending
 * token issues the session together with the recovery codes.
 *
 * The spec table describes a tenant-wide policy. A tenant-wide enforced portal policy without a deadline
 * would force-enrol every customer user of concurrently running specs, so the policy here is scoped to a
 * dedicated organization that only this spec's invitee belongs to; the gate resolves it the same way.
 * Covers: POST /api/customer_accounts/invitations/accept, GET /api/security/portal/mfa/providers,
 * POST/PUT /api/security/portal/mfa/provider/totp (enrolment-step pending cookie).
 */
test.describe('TC-SEC-PORTAL-008: invitation acceptance under an enforced portal policy', () => {
  test('accepting the invitation requires enrolment, and enrolling issues the portal session', async ({ request }) => {
    let organization: DedicatedPortalOrganization | null = null
    let roleId: string | null = null
    let policyId: string | null = null
    let acceptedUserId: string | null = null
    const invitationIds: string[] = []

    try {
      organization = await createDedicatedPortalOrganization(request)
      roleId = await createCustomerRoleInOrganization(request, organization)
      policyId = await createEnforcementPolicyInOrganization(request, organization, {
        audience: 'portal',
        enforcementDeadline: null,
      })

      const email = `qa-portal-mfa-invite-${uniqueSuffix()}@test.local`
      const invitation = await invitePortalUserInOrganization(request, organization, { email, roleId })
      invitationIds.push(invitation.invitationId)

      await withCredentialIsolatedRequest(async (portal) => {
        const acceptResponse = await portal.post(PORTAL_INVITATION_ACCEPT_PATH, {
          data: { token: invitation.token, password: customerTestPassword(), displayName: 'Invited MFA customer' },
          headers: { 'Content-Type': 'application/json' },
        })
        const pending = await expectPortalMfaEnrollment(acceptResponse, 'POST /invitations/accept')

        const providers = await readPendingPortalProviders(portal, pending)
        expect(providers.policy?.enforced, 'the pending enrolment sees the enforced portal policy').toBe(true)
        expect(providers.policy?.deadline ?? null, 'the policy has no deadline').toBeNull()
        expect((providers.providers ?? []).map((provider) => provider.type)).toContain('totp')

        const enrollment = await completePendingPortalTotpEnrollment(portal, pending)

        const profileResponse = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, enrollment.session)
        expect(profileResponse.status(), 'the issued session authenticates portal requests').toBe(200)
        const profile = await readJsonSafe<{ user?: { id?: string; email?: string } }>(profileResponse)
        expect(profile?.user?.email?.toLowerCase()).toBe(email.toLowerCase())
        acceptedUserId = profile?.user?.id ?? null

        const status = await readPortalMfaStatus(portal, enrollment.session)
        expect(status).toEqual(expect.objectContaining({ enrolled: true, enforced: true, compliant: true }))
      })
    } finally {
      await deleteEnforcementPolicy(request, organization?.superadminToken ?? null, policyId)
      await deleteCustomerUserInOrganization(request, organization, acceptedUserId)
      await deletePortalInvitationRows(invitationIds)
      if (organization) await deleteCustomerRoleInOrganization(request, organization, roleId)
      await deleteDedicatedPortalOrganization(request, organization)
    }
  })
})
