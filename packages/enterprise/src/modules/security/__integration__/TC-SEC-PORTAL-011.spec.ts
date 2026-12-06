import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { fetchJson } from './helpers/securityFixtures'
import {
  PORTAL_PROFILE_PATH,
  completePortalTotpSignIn,
  createDedicatedPortalOrganization,
  createPortalMfaResetSudoConfig,
  createPortalMfaUserFixture,
  createPortalMfaUserInOrganization,
  createStaffUserInOrganization,
  deleteDedicatedPortalOrganization,
  deletePortalMfaUserFixture,
  deletePortalMfaUserInOrganization,
  deleteStaffUserInOrganization,
  enrollPortalTotp,
  obtainPortalMfaResetSudoToken,
  portalSessionFetch,
  postPortalLogin,
  readSessionFromResponse,
  type DedicatedPortalOrganization,
  type DedicatedStaffUser,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

type PortalUserMfaStatus = {
  enrolled?: boolean
  methods?: Array<{ type?: string }>
  recoveryCodesRemaining?: number
  enforced?: boolean
  compliant?: boolean
}

type ErrorBody = { error?: string }
type LoginBody = { ok?: boolean; mfa_required?: boolean }

const RESET_FEATURE = 'security.portal_mfa.reset'

function statusPath(customerUserId: string): string {
  return `/api/security/portal/users/${customerUserId}/mfa/status`
}

function resetPath(customerUserId: string): string {
  return `/api/security/portal/users/${customerUserId}/mfa/reset`
}

/**
 * TC-SEC-PORTAL-011: the admin portal-user MFA status/reset routes require `security.portal_mfa.reset`
 * plus a sudo step-up, and a reset removes every portal method, revokes the portal sessions and lets
 * the next sign-in through without a challenge.
 *
 * The "other-tenant admin ⇒ 404" row needs a second tenant, which the integration fixtures cannot
 * provision. The target-scoping guard is covered instead by (a) a random customer user id ⇒ 404 and
 * (b) a customer user from an organization outside the actor's ACL ⇒ 404 — the same not-found path the
 * route uses for a foreign tenant (it resolves the target within the actor's tenant first).
 * The actors are dedicated staff users of a dedicated organization; the shared admin is only used to
 * create the out-of-scope customer user in its home organization.
 * Covers: GET /api/security/portal/users/[id]/mfa/status, POST /api/security/portal/users/[id]/mfa/reset,
 * POST /api/security/sudo, POST /api/security/sudo/verify, POST /api/customer_accounts/login,
 * GET /api/customer_accounts/portal/profile.
 */
test.describe('TC-SEC-PORTAL-011: admin portal-user MFA status and reset', () => {
  test('feature and sudo gate the reset, which removes methods, revokes sessions and lifts the challenge', async ({ request }) => {
    test.slow()
    let organization: DedicatedPortalOrganization | null = null
    let target: PortalMfaUserFixture | null = null
    let outOfScopeTarget: PortalMfaUserFixture | null = null
    let actor: DedicatedStaffUser | null = null
    let unprivileged: DedicatedStaffUser | null = null
    let adminToken: string | null = null

    try {
      organization = await createDedicatedPortalOrganization(request)
      target = await createPortalMfaUserInOrganization(request, organization)
      const targetFixture = target
      actor = await createStaffUserInOrganization(request, organization, [RESET_FEATURE])
      const actorUser = actor
      unprivileged = await createStaffUserInOrganization(request, organization, ['customer_accounts.view'])
      const unprivilegedUser = unprivileged
      await createPortalMfaResetSudoConfig(organization, actorUser.id)

      const enrollment = await enrollPortalTotp(targetFixture)
      const secondSession = await withCredentialIsolatedRequest((portal) =>
        completePortalTotpSignIn(portal, targetFixture, enrollment.secret),
      )
      const readStatus = (token: string, customerUserId: string) =>
        fetchJson<PortalUserMfaStatus & ErrorBody>(request, 'GET', statusPath(customerUserId), { token })

      const forbiddenStatus = await readStatus(unprivilegedUser.token, targetFixture.user.id)
      expect(forbiddenStatus.status, 'status requires security.portal_mfa.reset').toBe(403)
      const forbiddenReset = await fetchJson<ErrorBody>(request, 'POST', resetPath(targetFixture.user.id), {
        token: unprivilegedUser.token,
        data: { reason: 'TC-SEC-PORTAL-011 missing feature' },
      })
      expect(forbiddenReset.status, 'reset requires security.portal_mfa.reset').toBe(403)
      expect(forbiddenReset.body.error, 'the feature gate rejects before the sudo gate').not.toBe('sudo_required')

      const before = await readStatus(actorUser.token, targetFixture.user.id)
      expect(before.status).toBe(200)
      expect(before.body.enrolled).toBe(true)
      expect((before.body.methods ?? []).map((method) => method.type)).toEqual(['totp'])
      expect(before.body.recoveryCodesRemaining).toBeGreaterThan(0)
      expect(before.body.enforced).toBe(false)

      const unknownTarget = await readStatus(actorUser.token, randomUUID())
      expect(unknownTarget.status, 'an unknown customer user is not found').toBe(404)
      adminToken = await getAuthToken(request, 'admin')
      outOfScopeTarget = await createPortalMfaUserFixture(request, adminToken)
      const outOfScope = await readStatus(actorUser.token, outOfScopeTarget.user.id)
      expect(outOfScope.status, 'a customer user outside the actor scope is not found').toBe(404)
      const outOfScopeReset = await fetchJson<ErrorBody>(request, 'POST', resetPath(outOfScopeTarget.user.id), {
        token: actorUser.token,
        data: { reason: 'TC-SEC-PORTAL-011 out of scope' },
      })
      expect(outOfScopeReset.status, 'an out-of-scope reset without sudo reveals nothing about the target').toBe(403)
      expect(outOfScopeReset.body.error).toBe('sudo_required')

      const lockoutScope = [targetFixture.user.id, targetFixture.tenantId]
      await withClient((client) => client.query(
        `insert into mfa_verification_states (user_id, tenant_id, principal_type, attempts, reset_at, locked_until, updated_at)
         values ($1, $2, 'customer_user', 5, now() + interval '15 minutes', now() + interval '15 minutes', now())
         on conflict (tenant_id, user_id, principal_type)
         do update set attempts = excluded.attempts, reset_at = excluded.reset_at, locked_until = excluded.locked_until`,
        lockoutScope,
      ))
      const readLockout = () => withClient(async (client) => {
        const result = await client.query<{ locked: boolean }>(
          `select locked_until > now() as locked from mfa_verification_states
           where user_id = $1 and tenant_id = $2 and principal_type = 'customer_user'`,
          lockoutScope,
        )
        return result.rows[0]?.locked ?? false
      })

      const withoutSudo = await fetchJson<ErrorBody>(request, 'POST', resetPath(targetFixture.user.id), {
        token: actorUser.token,
        data: { reason: 'TC-SEC-PORTAL-011 missing sudo' },
      })
      expect(withoutSudo.status, 'reset without sudo is blocked').toBe(403)
      expect(withoutSudo.body.error).toBe('sudo_required')
      const unchanged = await readStatus(actorUser.token, targetFixture.user.id)
      expect(unchanged.body.enrolled, 'a blocked reset changes nothing').toBe(true)
      expect(await readLockout()).toBe(true)

      const sudoToken = await obtainPortalMfaResetSudoToken(request, actorUser)
      const reset = await fetchJson<{ ok?: boolean }>(request, 'POST', resetPath(targetFixture.user.id), {
        token: actorUser.token,
        headers: { 'x-sudo-token': sudoToken },
        data: { reason: 'TC-SEC-PORTAL-011 confirmed reset' },
      })
      expect(reset.status).toBe(200)
      expect(reset.body.ok).toBe(true)

      const after = await readStatus(actorUser.token, targetFixture.user.id)
      expect(after.status).toBe(200)
      expect(after.body.enrolled).toBe(false)
      expect(after.body.methods).toEqual([])
      expect(after.body.recoveryCodesRemaining).toBe(0)
      expect(await readLockout()).toBe(false)

      await withCredentialIsolatedRequest(async (portal) => {
        for (const [label, session] of [['enrolment session', enrollment.session], ['challenge session', secondSession]] as const) {
          const profile = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, session)
          expect(profile.status(), `the ${label} is revoked by the reset`).toBe(401)
        }

        const login = await postPortalLogin(portal, {
          email: targetFixture.user.email,
          password: targetFixture.user.password,
          tenantId: targetFixture.tenantId,
        })
        expect(login.status(), 'the next sign-in succeeds').toBe(200)
        const loginBody = (await login.json()) as LoginBody
        expect(loginBody.mfa_required ?? false, 'the next sign-in is not challenged').toBe(false)
        const session = readSessionFromResponse(login, 'sign-in after the reset')
        const profile = await portalSessionFetch(portal, 'GET', PORTAL_PROFILE_PATH, session)
        expect(profile.status()).toBe(200)
      })
    } finally {
      try {
        if (target) {
          const lockoutScope = [target.user.id, target.tenantId]
          await withClient((client) => client.query(
            "delete from mfa_verification_states where user_id = $1 and tenant_id = $2 and principal_type = 'customer_user'",
            lockoutScope,
          ))
        }
      } finally {
        await deletePortalMfaUserFixture(request, adminToken, outOfScopeTarget)
        await deleteStaffUserInOrganization(request, organization, unprivileged)
        await deleteStaffUserInOrganization(request, organization, actor)
        await deletePortalMfaUserInOrganization(request, organization, target)
        await deleteDedicatedPortalOrganization(request, organization)
      }
    }
  })
})
