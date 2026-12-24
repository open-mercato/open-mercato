import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSuperadminApiToken, fetchJson, loginViaApi } from './helpers/securityFixtures'
import { initiateSudoChallenge, verifySudoChallenge } from './helpers/sudoFixtures'
import {
  createDedicatedPortalOrganization,
  createPortalMfaResetSudoConfig,
  createPortalMfaUserInOrganization,
  deleteDedicatedPortalOrganization,
  deletePortalMfaUserInOrganization,
  type DedicatedPortalOrganization,
  type PortalMfaUserFixture,
} from './helpers/portalMfaFixtures'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal'] }

const PORTAL_MFA_RESET_SUDO_TARGET = 'security.admin.portal_mfa.reset'

async function obtainPortalResetSudoToken(
  request: APIRequestContext,
  token: string,
  password: string,
): Promise<string> {
  const initiated = await initiateSudoChallenge(request, { token, targetIdentifier: PORTAL_MFA_RESET_SUDO_TARGET })
  expect(initiated.status).toBe(200)
  expect(initiated.body.required).toBe(true)
  expect(initiated.body.method).toBe('password')
  const verified = await verifySudoChallenge(request, {
    token,
    sessionId: expectId(initiated.body.sessionId, 'sudo sessionId'),
    targetIdentifier: PORTAL_MFA_RESET_SUDO_TARGET,
    password,
  })
  expect(verified.status).toBe(200)
  return expectId(verified.body.sudoToken, 'sudo token')
}

test('TC-SEC-PORTAL-023: mixed org-restricted portal security role + unrestricted companion role cannot manage portal enforcement or customer users in another org', async ({ request }) => {
  test.slow()
  const superadminToken = await createSuperadminApiToken(request)
  const stamp = randomUUID()
  const password = `Qa1!${stamp}`

  let orgA: DedicatedPortalOrganization | null = null
  let orgB: DedicatedPortalOrganization | null = null
  let customerInOrgA: PortalMfaUserFixture | null = null
  let customerInOrgB: PortalMfaUserFixture | null = null
  let unrestrictedCompanionRoleId: string | null = null
  let orgBPortalRoleId: string | null = null
  let unrestrictedPortalRoleId: string | null = null
  let mixedAdminUserId: string | null = null
  let unrestrictedAdminUserId: string | null = null
  const createdPolicyIds: string[] = []

  try {
    orgA = await createDedicatedPortalOrganization(request)
    orgB = await createDedicatedPortalOrganization(request)
    customerInOrgA = await createPortalMfaUserInOrganization(request, orgA)
    customerInOrgB = await createPortalMfaUserInOrganization(request, orgB)
    const tenantId = orgB.tenantId

    const unrestrictedCompanionRoleName = `qa-sec-13901-portal-companion-${stamp}`
    unrestrictedCompanionRoleId = await createRoleFixture(request, superadminToken, {
      name: unrestrictedCompanionRoleName,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedCompanionRoleId,
      features: ['dashboards.view'],
      organizations: null,
    })

    const orgBPortalRoleName = `qa-sec-13901-portal-orgb-${stamp}`
    orgBPortalRoleId = await createRoleFixture(request, superadminToken, { name: orgBPortalRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: orgBPortalRoleId,
      features: ['security.portal_mfa.manage', 'security.portal_mfa.reset'],
      organizations: [orgB.organizationId],
    })

    const unrestrictedPortalRoleName = `qa-sec-13901-portal-all-${stamp}`
    unrestrictedPortalRoleId = await createRoleFixture(request, superadminToken, { name: unrestrictedPortalRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedPortalRoleId,
      features: ['security.portal_mfa.manage', 'security.portal_mfa.reset'],
      organizations: null,
    })

    const mixedEmail = `qa-sec-13901-portal-mixed-${stamp}@example.com`
    mixedAdminUserId = await createUserFixture(request, superadminToken, {
      email: mixedEmail,
      password,
      organizationId: orgB.organizationId,
      roles: [unrestrictedCompanionRoleName, orgBPortalRoleName],
    })
    const unrestrictedEmail = `qa-sec-13901-portal-unrestricted-${stamp}@example.com`
    unrestrictedAdminUserId = await createUserFixture(request, superadminToken, {
      email: unrestrictedEmail,
      password,
      organizationId: orgB.organizationId,
      roles: [unrestrictedPortalRoleName],
    })

    await createPortalMfaResetSudoConfig(orgB, mixedAdminUserId)

    const mixedSession = await loginViaApi(request, mixedEmail, password)
    const unrestrictedSession = await loginViaApi(request, unrestrictedEmail, password)

    // 1. Portal enforcement: mixed-role actor denied tenant-wide & org-A; allowed org-B.
    const mixedTenantPortalPolicy = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedSession.token,
      data: { audience: 'portal', scope: 'tenant', tenantId, isEnforced: false },
    })
    expect(mixedTenantPortalPolicy.status()).toBe(403)

    const mixedOrgAPortalPolicy = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedSession.token,
      data: { audience: 'portal', scope: 'organisation', tenantId, organizationId: orgA.organizationId, isEnforced: false },
    })
    expect(mixedOrgAPortalPolicy.status()).toBe(403)

    const mixedOrgBPortalPolicy = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedSession.token,
      data: { audience: 'portal', scope: 'organisation', tenantId, organizationId: orgB.organizationId, isEnforced: false },
    })
    expect(mixedOrgBPortalPolicy.status()).toBe(201)
    createdPolicyIds.push(expectId((await readJsonSafe<{ id?: string }>(mixedOrgBPortalPolicy))?.id, 'org-B portal policy id'))

    const unrestrictedTenantPortalPolicy = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: unrestrictedSession.token,
      data: { audience: 'portal', scope: 'tenant', tenantId, isEnforced: false },
    })
    expect(unrestrictedTenantPortalPolicy.status()).toBe(201)
    const tenantPortalPolicyId = expectId(
      (await readJsonSafe<{ id?: string }>(unrestrictedTenantPortalPolicy))?.id,
      'tenant portal policy id',
    )
    createdPolicyIds.push(tenantPortalPolicyId)

    const unrestrictedOrgAPortalPolicy = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: unrestrictedSession.token,
      data: { audience: 'portal', scope: 'organisation', tenantId, organizationId: orgA.organizationId, isEnforced: false },
    })
    expect(unrestrictedOrgAPortalPolicy.status()).toBe(201)
    createdPolicyIds.push(
      expectId((await readJsonSafe<{ id?: string }>(unrestrictedOrgAPortalPolicy))?.id, 'org-A portal policy id'),
    )

    const mixedUpdateTenantPortal = await apiRequest(request, 'PUT', `/api/security/enforcement/${tenantPortalPolicyId}`, {
      token: mixedSession.token,
      data: { isEnforced: true },
    })
    expect(mixedUpdateTenantPortal.status()).toBe(403)

    const mixedDeleteTenantPortal = await apiRequest(request, 'DELETE', `/api/security/enforcement/${tenantPortalPolicyId}`, {
      token: mixedSession.token,
    })
    expect(mixedDeleteTenantPortal.status()).toBe(403)

    const cleanupTenantPortal = await apiRequest(request, 'DELETE', `/api/security/enforcement/${tenantPortalPolicyId}`, {
      token: unrestrictedSession.token,
    })
    expect(cleanupTenantPortal.status()).toBe(200)
    createdPolicyIds.splice(createdPolicyIds.indexOf(tenantPortalPolicyId), 1)

    // 2. Portal user scope: mixed-role actor gets 404 on org-A customer user status & reset; 200 on org-B; unrestricted gets 200 on org-A.
    const mixedOrgAStatus = await fetchJson<{ error?: string }>(
      request,
      'GET',
      `/api/security/portal/users/${customerInOrgA.user.id}/mfa/status`,
      { token: mixedSession.token },
    )
    expect(mixedOrgAStatus.status, 'mixed-role org-B admin must not inspect org-A customer user MFA status').toBe(404)

    const mixedResetSudo1 = await obtainPortalResetSudoToken(request, mixedSession.token, password)
    const mixedOrgAReset = await fetchJson<{ error?: string }>(
      request,
      'POST',
      `/api/security/portal/users/${customerInOrgA.user.id}/mfa/reset`,
      {
        token: mixedSession.token,
        headers: { 'x-sudo-token': mixedResetSudo1 },
        data: { reason: 'TC-SEC-PORTAL-023 cross-org reset attempt' },
      },
    )
    expect(mixedOrgAReset.status, 'mixed-role org-B admin must not reset org-A customer user MFA').toBe(404)

    const mixedOrgBStatus = await fetchJson<{ enrolled: boolean }>(
      request,
      'GET',
      `/api/security/portal/users/${customerInOrgB.user.id}/mfa/status`,
      { token: mixedSession.token },
    )
    expect(mixedOrgBStatus.status, 'mixed-role org-B admin may inspect own-org customer user MFA status').toBe(200)

    const mixedResetSudo2 = await obtainPortalResetSudoToken(request, mixedSession.token, password)
    const mixedOrgBReset = await fetchJson<{ ok?: boolean }>(
      request,
      'POST',
      `/api/security/portal/users/${customerInOrgB.user.id}/mfa/reset`,
      {
        token: mixedSession.token,
        headers: { 'x-sudo-token': mixedResetSudo2 },
        data: { reason: 'TC-SEC-PORTAL-023 own-org reset' },
      },
    )
    expect(mixedOrgBReset.status, 'mixed-role org-B admin may reset own-org customer user MFA').toBe(200)

    const unrestrictedOrgAStatus = await fetchJson<{ enrolled: boolean }>(
      request,
      'GET',
      `/api/security/portal/users/${customerInOrgA.user.id}/mfa/status`,
      { token: unrestrictedSession.token },
    )
    expect(unrestrictedOrgAStatus.status, 'unrestricted portal reset admin may inspect org-A customer user MFA status').toBe(200)

    const unrestrictedResetSudo = await obtainPortalResetSudoToken(request, unrestrictedSession.token, password)
    const unrestrictedOrgAReset = await fetchJson<{ ok?: boolean }>(
      request,
      'POST',
      `/api/security/portal/users/${customerInOrgA.user.id}/mfa/reset`,
      {
        token: unrestrictedSession.token,
        headers: { 'x-sudo-token': unrestrictedResetSudo },
        data: { reason: 'TC-SEC-PORTAL-023 unrestricted reset' },
      },
    )
    expect(unrestrictedOrgAReset.status, 'unrestricted portal reset admin may reset org-A customer user MFA').toBe(200)
  } finally {
    for (const policyId of createdPolicyIds) {
      await apiRequest(request, 'DELETE', `/api/security/enforcement/${policyId}`, { token: superadminToken }).catch(() => undefined)
    }
    await deletePortalMfaUserInOrganization(request, orgA, customerInOrgA)
    await deletePortalMfaUserInOrganization(request, orgB, customerInOrgB)
    await deleteUserIfExists(request, superadminToken, mixedAdminUserId)
    await deleteUserIfExists(request, superadminToken, unrestrictedAdminUserId)
    await deleteRoleIfExists(request, superadminToken, orgBPortalRoleId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedPortalRoleId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedCompanionRoleId)
    await deleteDedicatedPortalOrganization(request, orgA)
    await deleteDedicatedPortalOrganization(request, orgB)
  }
})
