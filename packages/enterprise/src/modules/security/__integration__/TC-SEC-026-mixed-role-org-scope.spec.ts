import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSuperadminApiToken, fetchJson, loginViaApi } from './helpers/securityFixtures'
import { deleteSudoFixtures, initiateSudoChallenge, verifySudoChallenge } from './helpers/sudoFixtures'

async function obtainPasswordSudoToken(
  request: APIRequestContext,
  token: string,
  password: string,
  targetIdentifier: string,
): Promise<string> {
  const initiated = await initiateSudoChallenge(request, { token, targetIdentifier })
  expect(initiated.status, `sudo challenge init for ${targetIdentifier}`).toBe(200)
  expect(initiated.body.required).toBe(true)
  expect(initiated.body.method).toBe('password')
  const verified = await verifySudoChallenge(request, {
    token,
    sessionId: expectId(initiated.body.sessionId, 'sudo sessionId'),
    targetIdentifier,
    password,
  })
  expect(verified.status, `sudo verify for ${targetIdentifier}`).toBe(200)
  return expectId(verified.body.sudoToken, 'sudo token')
}

test('TC-SEC-026: mixed org-restricted security role + unrestricted companion role stays scoped to granted org across enforcement, sudo, and users', async ({ request }) => {
  test.slow()
  const superadminToken = await createSuperadminApiToken(request)
  const { tenantId } = getTokenContext(superadminToken)
  const stamp = randomUUID()
  const password = `Qa1!${stamp}`

  let orgAId: string | null = null
  let orgBId: string | null = null
  let unrestrictedCompanionRoleId: string | null = null
  let targetStaffRoleId: string | null = null
  let orgBSecRoleId: string | null = null
  let unrestrictedSecRoleId: string | null = null
  let mixedAdminUserId: string | null = null
  let homeOrgAGrantedOrgBUserId: string | null = null
  let unrestrictedAdminUserId: string | null = null
  let userInOrgAId: string | null = null
  let userInOrgBId: string | null = null
  const createdPolicyIds: string[] = []
  const createdSudoConfigIds: string[] = []

  try {
    orgAId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-13901-a-${stamp}`, tenantId })
    orgBId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-13901-b-${stamp}`, tenantId })

    const unrestrictedCompanionRoleName = `qa-sec-13901-companion-${stamp}`
    unrestrictedCompanionRoleId = await createRoleFixture(request, superadminToken, {
      name: unrestrictedCompanionRoleName,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedCompanionRoleId,
      features: ['dashboards.view'],
      organizations: null,
    })

    const targetStaffRoleName = `qa-sec-13901-target-${stamp}`
    targetStaffRoleId = await createRoleFixture(request, superadminToken, {
      name: targetStaffRoleName,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: targetStaffRoleId,
      features: ['dashboards.view'],
      organizations: null,
    })

    const orgBSecRoleName = `qa-sec-13901-orgb-${stamp}`
    orgBSecRoleId = await createRoleFixture(request, superadminToken, { name: orgBSecRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: orgBSecRoleId,
      features: ['security.admin.manage', 'security.sudo.view', 'security.sudo.manage'],
      organizations: [orgBId],
    })

    const unrestrictedSecRoleName = `qa-sec-13901-all-${stamp}`
    unrestrictedSecRoleId = await createRoleFixture(request, superadminToken, { name: unrestrictedSecRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedSecRoleId,
      features: ['security.admin.manage', 'security.sudo.view', 'security.sudo.manage', 'dashboards.view'],
      organizations: null,
    })

    // Mixed-role actor: home org B, org-B-limited security admin PLUS unrestricted non-security companion role.
    const mixedEmail = `qa-sec-13901-mixed-${stamp}@example.com`
    mixedAdminUserId = await createUserFixture(request, superadminToken, {
      email: mixedEmail,
      password,
      organizationId: orgBId,
      roles: [unrestrictedCompanionRoleName, orgBSecRoleName],
    })

    // Cross-home-org actor: home org A, org-B-limited security admin PLUS unrestricted non-security companion role.
    const homeOrgAEmail = `qa-sec-13901-homea-grantb-${stamp}@example.com`
    homeOrgAGrantedOrgBUserId = await createUserFixture(request, superadminToken, {
      email: homeOrgAEmail,
      password,
      organizationId: orgAId,
      roles: [unrestrictedCompanionRoleName, orgBSecRoleName],
    })

    // Control actor: unrestricted non-superadmin security admin in home org B.
    const unrestrictedEmail = `qa-sec-13901-unrestricted-${stamp}@example.com`
    unrestrictedAdminUserId = await createUserFixture(request, superadminToken, {
      email: unrestrictedEmail,
      password,
      organizationId: orgBId,
      roles: [unrestrictedSecRoleName],
    })

    userInOrgAId = await createUserFixture(request, superadminToken, {
      email: `qa-sec-13901-target-a-${stamp}@example.com`,
      password,
      organizationId: orgAId,
      roles: [targetStaffRoleName],
    })
    userInOrgBId = await createUserFixture(request, superadminToken, {
      email: `qa-sec-13901-target-b-${stamp}@example.com`,
      password,
      organizationId: orgBId,
      roles: [targetStaffRoleName],
    })

    const mixedSession = await loginViaApi(request, mixedEmail, password)
    const homeOrgAGrantedOrgBSession = await loginViaApi(request, homeOrgAEmail, password)
    const unrestrictedSession = await loginViaApi(request, unrestrictedEmail, password)

    // 1. Enforcement policies: mixed-role actor denied tenant-wide and org-A; allowed org-B.
    const mixedTenantCreate = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedSession.token,
      data: { scope: 'tenant', tenantId, isEnforced: false },
    })
    expect(mixedTenantCreate.status(), 'mixed-role org-B admin must not create tenant-wide MFA policy').toBe(403)

    const mixedOrgACreate = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedSession.token,
      data: { scope: 'organisation', tenantId, organizationId: orgAId, isEnforced: false },
    })
    expect(mixedOrgACreate.status(), 'mixed-role org-B admin must not create org-A MFA policy').toBe(403)

    const mixedOrgBCreate = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedSession.token,
      data: { scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
    })
    expect(mixedOrgBCreate.status(), 'mixed-role org-B admin may create own-org MFA policy').toBe(201)
    const orgBPolicyId = expectId((await readJsonSafe<{ id?: string }>(mixedOrgBCreate))?.id, 'org-B policy id')
    createdPolicyIds.push(orgBPolicyId)

    const mixedPromoteToTenant = await apiRequest(request, 'PUT', `/api/security/enforcement/${orgBPolicyId}`, {
      token: mixedSession.token,
      data: { scope: 'tenant', tenantId },
    })
    expect(mixedPromoteToTenant.status(), 'mixed-role org-B admin must not promote own policy to tenant scope').toBe(403)

    // Control: unrestricted non-superadmin (home org B) creates tenant-wide & org-A policies; mixed-role actor cannot modify/delete them.
    const unrestrictedTenantCreate = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: unrestrictedSession.token,
      data: { scope: 'tenant', tenantId, isEnforced: false },
    })
    expect(unrestrictedTenantCreate.status(), 'unrestricted security admin may create tenant-wide MFA policy').toBe(201)
    const tenantPolicyId = expectId((await readJsonSafe<{ id?: string }>(unrestrictedTenantCreate))?.id, 'tenant policy id')
    createdPolicyIds.push(tenantPolicyId)

    const unrestrictedOrgACreate = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: unrestrictedSession.token,
      data: { scope: 'organisation', tenantId, organizationId: orgAId, isEnforced: false },
    })
    expect(unrestrictedOrgACreate.status(), 'unrestricted non-superadmin in org B may create org-A MFA policy').toBe(201)
    const orgAPolicyId = expectId((await readJsonSafe<{ id?: string }>(unrestrictedOrgACreate))?.id, 'org-A policy id')
    createdPolicyIds.push(orgAPolicyId)

    for (const protectedPolicyId of [tenantPolicyId, orgAPolicyId]) {
      const putRes = await apiRequest(request, 'PUT', `/api/security/enforcement/${protectedPolicyId}`, {
        token: mixedSession.token,
        data: { isEnforced: true },
      })
      expect(putRes.status(), `mixed-role org-B admin must not update policy ${protectedPolicyId}`).toBe(403)

      const delRes = await apiRequest(request, 'DELETE', `/api/security/enforcement/${protectedPolicyId}`, {
        token: mixedSession.token,
      })
      expect(delRes.status(), `mixed-role org-B admin must not delete policy ${protectedPolicyId}`).toBe(403)
    }

    // Delete shared-tenant policy right after testing to keep tenant state clean.
    const unrestrictedTenantDelete = await apiRequest(request, 'DELETE', `/api/security/enforcement/${tenantPolicyId}`, {
      token: unrestrictedSession.token,
    })
    expect(unrestrictedTenantDelete.status()).toBe(200)
    createdPolicyIds.splice(createdPolicyIds.indexOf(tenantPolicyId), 1)

    // Home org A + granted org B actor: denied org A & tenant, allowed org B.
    const homeOrgATargetOrgA = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: homeOrgAGrantedOrgBSession.token,
      data: { scope: 'organisation', tenantId, organizationId: orgAId, isEnforced: false },
    })
    expect(homeOrgATargetOrgA.status()).toBe(403)
    const homeOrgATargetOrgB = await apiRequest(request, 'PUT', `/api/security/enforcement/${orgBPolicyId}`, {
      token: homeOrgAGrantedOrgBSession.token,
      data: { isEnforced: false },
    })
    expect(homeOrgATargetOrgB.status(), 'admin with home org A and grant on org B may manage org B policy').toBe(200)

    // 2. Enforcement compliance: mixed-role actor denied tenant & org-A; allowed org-B; unrestricted allowed all.
    const mixedTenantCompliance = await apiRequest(
      request,
      'GET',
      `/api/security/enforcement/compliance?scope=tenant&scopeId=${encodeURIComponent(tenantId)}`,
      { token: mixedSession.token },
    )
    expect(mixedTenantCompliance.status()).toBe(403)

    const mixedOrgACompliance = await apiRequest(
      request,
      'GET',
      `/api/security/enforcement/compliance?scope=organisation&scopeId=${encodeURIComponent(`${tenantId}:${orgAId}`)}`,
      { token: mixedSession.token },
    )
    expect(mixedOrgACompliance.status()).toBe(403)

    const mixedOrgBCompliance = await apiRequest(
      request,
      'GET',
      `/api/security/enforcement/compliance?scope=organisation&scopeId=${encodeURIComponent(`${tenantId}:${orgBId}`)}`,
      { token: mixedSession.token },
    )
    expect(mixedOrgBCompliance.status()).toBe(200)

    const unrestrictedOrgACompliance = await apiRequest(
      request,
      'GET',
      `/api/security/enforcement/compliance?scope=organisation&scopeId=${encodeURIComponent(`${tenantId}:${orgAId}`)}`,
      { token: unrestrictedSession.token },
    )
    expect(unrestrictedOrgACompliance.status()).toBe(200)

    const unrestrictedTenantCompliance = await apiRequest(
      request,
      'GET',
      `/api/security/enforcement/compliance?scope=tenant&scopeId=${encodeURIComponent(tenantId)}`,
      { token: unrestrictedSession.token },
    )
    expect(unrestrictedTenantCompliance.status()).toBe(200)

    // Own-org update & delete succeed for mixed-role actor.
    const mixedOwnUpdate = await apiRequest(request, 'PUT', `/api/security/enforcement/${orgBPolicyId}`, {
      token: mixedSession.token,
      data: { isEnforced: false },
    })
    expect(mixedOwnUpdate.status()).toBe(200)
    const mixedOwnDelete = await apiRequest(request, 'DELETE', `/api/security/enforcement/${orgBPolicyId}`, {
      token: mixedSession.token,
    })
    expect(mixedOwnDelete.status()).toBe(200)
    createdPolicyIds.splice(createdPolicyIds.indexOf(orgBPolicyId), 1)

    // 3. Sudo configs: mixed-role actor denied tenant-wide create/update/delete; allowed own-org; unrestricted allowed tenant-wide & org-A.
    const sudoTarget = `qa.issue13901.${stamp}`
    const mixedSudoToken1 = await obtainPasswordSudoToken(request, mixedSession.token, password, 'security.sudo.manage')
    const mixedTenantSudoCreate = await fetchJson<{ error?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: mixedSession.token,
      headers: { 'x-sudo-token': mixedSudoToken1 },
      data: {
        tenantId,
        organizationId: null,
        targetIdentifier: sudoTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(mixedTenantSudoCreate.status, 'mixed-role org-B admin must not create tenant-wide sudo config').toBe(403)

    const mixedSudoToken2 = await obtainPasswordSudoToken(request, mixedSession.token, password, 'security.sudo.manage')
    const mixedOrgBSudoCreate = await fetchJson<{ id?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: mixedSession.token,
      headers: { 'x-sudo-token': mixedSudoToken2 },
      data: {
        tenantId,
        organizationId: orgBId,
        targetIdentifier: sudoTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(mixedOrgBSudoCreate.status, 'mixed-role org-B admin may create own-org sudo config').toBe(201)
    createdSudoConfigIds.push(expectId(mixedOrgBSudoCreate.body.id, 'org-B sudo config id'))

    const unrestrictedSudoToken1 = await obtainPasswordSudoToken(request, unrestrictedSession.token, password, 'security.sudo.manage')
    const unrestrictedTenantSudoCreate = await fetchJson<{ id?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: unrestrictedSession.token,
      headers: { 'x-sudo-token': unrestrictedSudoToken1 },
      data: {
        tenantId,
        organizationId: null,
        targetIdentifier: sudoTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(unrestrictedTenantSudoCreate.status, 'unrestricted sudo admin may create tenant-wide sudo config').toBe(201)
    const tenantSudoConfigId = expectId(unrestrictedTenantSudoCreate.body.id, 'tenant sudo config id')
    createdSudoConfigIds.push(tenantSudoConfigId)

    const unrestrictedSudoTokenOrgA = await obtainPasswordSudoToken(request, unrestrictedSession.token, password, 'security.sudo.manage')
    const unrestrictedOrgASudoCreate = await fetchJson<{ id?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: unrestrictedSession.token,
      headers: { 'x-sudo-token': unrestrictedSudoTokenOrgA },
      data: {
        tenantId,
        organizationId: orgAId,
        targetIdentifier: sudoTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(unrestrictedOrgASudoCreate.status, 'unrestricted sudo admin in org B may create org-A sudo config').toBe(201)
    createdSudoConfigIds.push(expectId(unrestrictedOrgASudoCreate.body.id, 'org-A sudo config id'))

    const tenantSudoDetail = await fetchJson<{ updatedAt: string }>(
      request,
      'GET',
      `/api/security/sudo/configs/${tenantSudoConfigId}`,
      { token: unrestrictedSession.token },
    )
    expect(tenantSudoDetail.status).toBe(200)

    const mixedSudoToken3 = await obtainPasswordSudoToken(request, mixedSession.token, password, 'security.sudo.manage')
    const mixedTenantSudoUpdate = await fetchJson<{ error?: string }>(
      request,
      'PUT',
      `/api/security/sudo/configs/${tenantSudoConfigId}`,
      {
        token: mixedSession.token,
        headers: {
          'x-sudo-token': mixedSudoToken3,
          [OPTIMISTIC_LOCK_HEADER_NAME]: tenantSudoDetail.body.updatedAt,
        },
        data: { isEnabled: false },
      },
    )
    expect(mixedTenantSudoUpdate.status, 'mixed-role org-B admin must not update tenant-wide sudo config').toBe(403)

    const mixedSudoToken4 = await obtainPasswordSudoToken(request, mixedSession.token, password, 'security.sudo.manage')
    const mixedTenantSudoDelete = await fetchJson<{ error?: string }>(
      request,
      'DELETE',
      `/api/security/sudo/configs/${tenantSudoConfigId}`,
      {
        token: mixedSession.token,
        headers: {
          'x-sudo-token': mixedSudoToken4,
          [OPTIMISTIC_LOCK_HEADER_NAME]: tenantSudoDetail.body.updatedAt,
        },
      },
    )
    expect(mixedTenantSudoDelete.status, 'mixed-role org-B admin must not delete tenant-wide sudo config').toBe(403)

    // 4. Users MFA compliance, status, and reset: mixed-role actor restricted to org-B; unrestricted sees & resets across orgs.
    const mixedUsersCompliance = await fetchJson<{ items: Array<{ userId: string }> }>(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: mixedSession.token },
    )
    expect(mixedUsersCompliance.status).toBe(200)
    const mixedVisibleUserIds = mixedUsersCompliance.body.items.map((item) => item.userId)
    expect(mixedVisibleUserIds).toContain(userInOrgBId)
    expect(mixedVisibleUserIds).not.toContain(userInOrgAId)

    const mixedOrgAStatus = await fetchJson<{ error?: string }>(
      request,
      'GET',
      `/api/security/users/${userInOrgAId}/mfa/status`,
      { token: mixedSession.token },
    )
    expect(mixedOrgAStatus.status, 'mixed-role org-B admin must not inspect org-A user MFA status').toBe(403)

    const mixedOrgAReset = await fetchJson<{ error?: string }>(
      request,
      'POST',
      `/api/security/users/${userInOrgAId}/mfa/reset`,
      { token: mixedSession.token, data: { reason: 'TC-SEC-026 cross-org attempt' } },
    )
    expect(mixedOrgAReset.status, 'mixed-role org-B admin must be rejected before sudo when targeting org-A user').toBe(403)
    expect(mixedOrgAReset.body.error).not.toBe('sudo_required')

    const mixedOrgBStatus = await fetchJson<{ enrolled: boolean }>(
      request,
      'GET',
      `/api/security/users/${userInOrgBId}/mfa/status`,
      { token: mixedSession.token },
    )
    expect(mixedOrgBStatus.status, 'mixed-role org-B admin may inspect own-org user MFA status').toBe(200)

    const unrestrictedUsersCompliance = await fetchJson<{ items: Array<{ userId: string }> }>(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: unrestrictedSession.token },
    )
    expect(unrestrictedUsersCompliance.status).toBe(200)
    const unrestrictedVisibleUserIds = unrestrictedUsersCompliance.body.items.map((item) => item.userId)
    expect(unrestrictedVisibleUserIds).toContain(userInOrgAId)
    expect(unrestrictedVisibleUserIds).toContain(userInOrgBId)

    const unrestrictedOrgAStatus = await fetchJson<{ enrolled: boolean }>(
      request,
      'GET',
      `/api/security/users/${userInOrgAId}/mfa/status`,
      { token: unrestrictedSession.token },
    )
    expect(unrestrictedOrgAStatus.status, 'unrestricted security admin may inspect org-A user MFA status').toBe(200)

    const unrestrictedResetSudoToken = await obtainPasswordSudoToken(
      request,
      unrestrictedSession.token,
      password,
      'security.admin.mfa.reset',
    )
    const unrestrictedOrgAReset = await fetchJson<{ ok?: boolean }>(
      request,
      'POST',
      `/api/security/users/${userInOrgAId}/mfa/reset`,
      {
        token: unrestrictedSession.token,
        headers: { 'x-sudo-token': unrestrictedResetSudoToken },
        data: { reason: 'TC-SEC-026 unrestricted cross-org reset' },
      },
    )
    expect(unrestrictedOrgAReset.status, 'unrestricted security admin in org B may reset org-A user MFA').toBe(200)
  } finally {
    for (const policyId of createdPolicyIds) {
      await apiRequest(request, 'DELETE', `/api/security/enforcement/${policyId}`, { token: superadminToken }).catch(() => undefined)
    }
    if (createdSudoConfigIds.length > 0) {
      await deleteSudoFixtures({ configIds: createdSudoConfigIds }).catch(() => undefined)
    }
    await deleteUserIfExists(request, superadminToken, userInOrgAId)
    await deleteUserIfExists(request, superadminToken, userInOrgBId)
    await deleteUserIfExists(request, superadminToken, mixedAdminUserId)
    await deleteUserIfExists(request, superadminToken, homeOrgAGrantedOrgBUserId)
    await deleteUserIfExists(request, superadminToken, unrestrictedAdminUserId)
    await deleteRoleIfExists(request, superadminToken, orgBSecRoleId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedSecRoleId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedCompanionRoleId)
    await deleteRoleIfExists(request, superadminToken, targetStaffRoleId)
    await deleteOrganizationIfExists(request, superadminToken, orgAId)
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
  }
})
