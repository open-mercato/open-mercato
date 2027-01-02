import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/shared/lib/scope/cookies'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSuperadminApiToken, loginViaApi } from './helpers/securityFixtures'
import { initiateSudoChallenge, verifySudoChallenge } from './helpers/sudoFixtures'

type AuditActionLogListResponse = {
  items: Array<{
    id: string
    commandId: string
    organizationId: string | null
    resourceKind: string | null
    resourceId: string | null
    actorUserId: string | null
  }>
}

type ComplianceListResponse = {
  items: Array<{
    userId: string
    email: string
  }>
}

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

test('TC-SEC-029: security users and enforcement routes enforce authorized selected organization scope instead of home organization', async ({ request }) => {
  test.slow()
  const superadminToken = await createSuperadminApiToken(request)
  const { tenantId } = getTokenContext(superadminToken)
  const stamp = randomUUID()
  const password = `Qa1!${stamp}`

  let orgAId: string | null = null
  let orgBId: string | null = null
  let companionRoleId: string | null = null
  let orgAPortalRoleId: string | null = null
  let orgBSecRoleId: string | null = null
  let unrestrictedSecRoleId: string | null = null
  let targetOrgARoleId: string | null = null
  let targetOrgBRoleId: string | null = null
  let crossOrgAdminUserId: string | null = null
  let mixedRoleAdminUserId: string | null = null
  let splitAudienceAdminUserId: string | null = null
  let unrestrictedAdminUserId: string | null = null
  let userInOrgAId: string | null = null
  let userInOrgBId: string | null = null
  const createdPolicyIds: string[] = []

  try {
    orgAId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-029-orga-${stamp}`, tenantId })
    orgBId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-029-orgb-${stamp}`, tenantId })

    const companionRoleName = `qa-sec-029-companion-${stamp}`
    companionRoleId = await createRoleFixture(request, superadminToken, { name: companionRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: companionRoleId,
      features: ['dashboards.view'],
      organizations: null,
    })

    const orgAPortalRoleName = `qa-sec-029-orga-portal-${stamp}`
    orgAPortalRoleId = await createRoleFixture(request, superadminToken, { name: orgAPortalRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: orgAPortalRoleId,
      features: ['security.portal_mfa.manage'],
      organizations: [orgAId],
    })

    const orgBSecRoleName = `qa-sec-029-orgb-sec-${stamp}`
    orgBSecRoleId = await createRoleFixture(request, superadminToken, { name: orgBSecRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: orgBSecRoleId,
      features: ['security.admin.manage', 'dashboards.view'],
      organizations: [orgBId],
    })

    const unrestrictedSecRoleName = `qa-sec-029-all-sec-${stamp}`
    unrestrictedSecRoleId = await createRoleFixture(request, superadminToken, { name: unrestrictedSecRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedSecRoleId,
      features: ['security.admin.manage', 'dashboards.view'],
      organizations: null,
    })

    const targetOrgARoleName = `qa-sec-029-target-a-${stamp}`
    targetOrgARoleId = await createRoleFixture(request, superadminToken, { name: targetOrgARoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: targetOrgARoleId,
      features: ['dashboards.view'],
      organizations: [orgAId],
    })

    const targetOrgBRoleName = `qa-sec-029-target-b-${stamp}`
    targetOrgBRoleId = await createRoleFixture(request, superadminToken, { name: targetOrgBRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: targetOrgBRoleId,
      features: ['dashboards.view'],
      organizations: [orgBId],
    })

    // Staff user with home organization A, holding security.admin.manage ONLY in organization B.
    const crossOrgEmail = `qa-sec-029-cross-org-${stamp}@example.com`
    crossOrgAdminUserId = await createUserFixture(request, superadminToken, {
      email: crossOrgEmail,
      password,
      organizationId: orgAId,
      roles: [orgBSecRoleName],
    })

    // Mixed-role user: home organization A, unrestricted non-security companion role + org-B-only security role.
    const mixedRoleEmail = `qa-sec-029-mixed-${stamp}@example.com`
    mixedRoleAdminUserId = await createUserFixture(request, superadminToken, {
      email: mixedRoleEmail,
      password,
      organizationId: orgAId,
      roles: [companionRoleName, orgBSecRoleName],
    })

    // Split-audience user: security.portal_mfa.manage ONLY in org A + security.admin.manage ONLY in org B.
    const splitAudienceEmail = `qa-sec-029-split-${stamp}@example.com`
    splitAudienceAdminUserId = await createUserFixture(request, superadminToken, {
      email: splitAudienceEmail,
      password,
      organizationId: orgAId,
      roles: [orgAPortalRoleName, orgBSecRoleName],
    })

    // Control: unrestricted tenant security admin with home organization A.
    const unrestrictedEmail = `qa-sec-029-unrestricted-${stamp}@example.com`
    unrestrictedAdminUserId = await createUserFixture(request, superadminToken, {
      email: unrestrictedEmail,
      password,
      organizationId: orgAId,
      roles: [unrestrictedSecRoleName],
    })

    userInOrgAId = await createUserFixture(request, superadminToken, {
      email: `qa-sec-029-user-a-${stamp}@example.com`,
      password,
      organizationId: orgAId,
      roles: [targetOrgARoleName],
    })
    userInOrgBId = await createUserFixture(request, superadminToken, {
      email: `qa-sec-029-user-b-${stamp}@example.com`,
      password,
      organizationId: orgBId,
      roles: [targetOrgBRoleName],
    })

    const crossOrgSession = await loginViaApi(request, crossOrgEmail, password)
    const mixedRoleSession = await loginViaApi(request, mixedRoleEmail, password)
    const splitAudienceSession = await loginViaApi(request, splitAudienceEmail, password)
    const unrestrictedSession = await loginViaApi(request, unrestrictedEmail, password)

    // 1. Selecting unauthorized home org A fails closed with 422 on users and enforcement routes.
    const rejectedCompliance = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: crossOrgSession.token, selectedOrgId: orgAId },
    )
    expect(rejectedCompliance.status(), 'selecting unauthorized home org A on compliance must fail closed with 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedCompliance))?.code).toBe('organization_selection_invalid')
    expect(rejectedCompliance.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

    const rejectedStatus = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/security/users/${userInOrgBId}/mfa/status`,
      { token: crossOrgSession.token, selectedOrgId: orgAId },
    )
    expect(rejectedStatus.status(), 'selecting unauthorized home org A on status must fail closed with 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedStatus))?.code).toBe('organization_selection_invalid')

    const rejectedReset = await apiRequestWithSelectedOrg(
      request,
      'POST',
      `/api/security/users/${userInOrgBId}/mfa/reset`,
      { token: crossOrgSession.token, selectedOrgId: orgAId, data: { reason: 'unauthorized org selection' } },
    )
    expect(rejectedReset.status(), 'selecting unauthorized home org A on reset must fail closed with 422 before sudo').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedReset))?.code).toBe('organization_selection_invalid')
    expect(rejectedReset.headers()['set-cookie']).toBeUndefined()

    const rejectedEnforcementList = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/enforcement',
      { token: crossOrgSession.token, selectedOrgId: orgAId },
    )
    expect(rejectedEnforcementList.status(), 'selecting unauthorized home org A on enforcement list must fail closed with 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedEnforcementList))?.code).toBe('organization_selection_invalid')

    const rejectedEnforcementCreate = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: crossOrgSession.token,
        selectedOrgId: orgAId,
        data: { scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
      },
    )
    expect(rejectedEnforcementCreate.status(), 'selecting unauthorized home org A on enforcement create must fail closed with 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedEnforcementCreate))?.code).toBe('organization_selection_invalid')

    // 2. Selecting authorized org B succeeds on users endpoints and stays isolated from org A.
    const allowedCompliance = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: crossOrgSession.token, selectedOrgId: orgBId },
    )
    expect(allowedCompliance.status()).toBe(200)
    const complianceUserIds = ((await readJsonSafe<ComplianceListResponse>(allowedCompliance))?.items ?? []).map((item) => item.userId)
    expect(complianceUserIds).toContain(userInOrgBId)
    expect(complianceUserIds).not.toContain(userInOrgAId)

    const orgBStatus = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/security/users/${userInOrgBId}/mfa/status`,
      { token: crossOrgSession.token, selectedOrgId: orgBId },
    )
    expect(orgBStatus.status()).toBe(200)

    const orgAStatusDenied = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/security/users/${userInOrgAId}/mfa/status`,
      { token: crossOrgSession.token, selectedOrgId: orgBId },
    )
    expect(orgAStatusDenied.status(), 'org-B admin must not inspect org-A user MFA status').toBe(403)

    const orgAResetDenied = await apiRequestWithSelectedOrg(
      request,
      'POST',
      `/api/security/users/${userInOrgAId}/mfa/reset`,
      { token: crossOrgSession.token, selectedOrgId: orgBId, data: { reason: 'cross-org target denied' } },
    )
    expect(orgAResetDenied.status(), 'org-B admin must not reset org-A user MFA').toBe(403)
    expect((await readJsonSafe<{ error?: string }>(orgAResetDenied))?.error).not.toBe('sudo_required')

    const noCookieCompliance = await apiRequest(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: crossOrgSession.token },
    )
    expect(noCookieCompliance.status()).toBe(200)
    const noCookieIds = ((await readJsonSafe<ComplianceListResponse>(noCookieCompliance))?.items ?? []).map((item) => item.userId)
    expect(noCookieIds).toContain(userInOrgBId)
    expect(noCookieIds).not.toContain(userInOrgAId)

    // 3. Resetting org-B user MFA while selecting org B records audit log under authorized org B, not home org A.
    const resetSudoToken = await obtainPasswordSudoToken(
      request,
      crossOrgSession.token,
      password,
      'security.admin.mfa.reset',
    )
    const orgBReset = await apiRequest(request, 'POST', `/api/security/users/${userInOrgBId}/mfa/reset`, {
      token: crossOrgSession.token,
      headers: {
        cookie: `om_selected_org=${orgBId}`,
        'x-sudo-token': resetSudoToken,
      },
      data: { reason: 'TC-SEC-029 authorized cross-org reset' },
    })
    expect(orgBReset.status(), 'org-B admin selecting org B may reset org-B user MFA').toBe(200)

    const resetLogsOrgBRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.user_mfa&resourceId=${encodeURIComponent(userInOrgBId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgBId },
    )
    expect(resetLogsOrgBRes.status()).toBe(200)
    const resetLogsOrgB = (await readJsonSafe<AuditActionLogListResponse>(resetLogsOrgBRes))?.items ?? []
    const resetLogEntry = resetLogsOrgB.find(
      (entry) => entry.commandId === 'security.admin.mfa.reset' && entry.actorUserId === crossOrgAdminUserId,
    )
    expect(resetLogEntry, 'MFA reset audit action log entry should exist under authorized org B').toBeDefined()
    expect(resetLogEntry?.organizationId, 'MFA reset audit log must stamp authorized org B rather than home org A').toBe(orgBId)

    const resetLogsOrgARes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.user_mfa&resourceId=${encodeURIComponent(userInOrgBId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgAId },
    )
    expect(resetLogsOrgARes.status()).toBe(200)
    const resetLogsOrgA = (await readJsonSafe<AuditActionLogListResponse>(resetLogsOrgARes))?.items ?? []
    expect(
      resetLogsOrgA.find((entry) => entry.commandId === 'security.admin.mfa.reset' && entry.actorUserId === crossOrgAdminUserId),
      'MFA reset audit log must not be stamped under unauthorized home org A',
    ).toBeUndefined()

    // 4. Enforcement create/update/delete under selected org B succeeds and stamps delete audit log under org B, not home org A.
    const crossOrgCreateDenied = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: crossOrgSession.token,
        selectedOrgId: orgBId,
        data: { scope: 'organisation', tenantId, organizationId: orgAId, isEnforced: false },
      },
    )
    expect(crossOrgCreateDenied.status(), 'org-B admin selecting org B must not create org-A policy').toBe(403)

    const orgBPolicyCreate = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: crossOrgSession.token,
        selectedOrgId: orgBId,
        data: { scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
      },
    )
    expect(orgBPolicyCreate.status()).toBe(201)
    const orgBPolicyId = expectId((await readJsonSafe<{ id?: string }>(orgBPolicyCreate))?.id, 'org-B policy id')
    createdPolicyIds.push(orgBPolicyId)

    const orgBPolicyUpdate = await apiRequestWithSelectedOrg(
      request,
      'PUT',
      `/api/security/enforcement/${orgBPolicyId}`,
      {
        token: crossOrgSession.token,
        selectedOrgId: orgBId,
        data: { isEnforced: false },
      },
    )
    expect(orgBPolicyUpdate.status()).toBe(200)

    const orgBPolicyDelete = await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `/api/security/enforcement/${orgBPolicyId}`,
      {
        token: crossOrgSession.token,
        selectedOrgId: orgBId,
      },
    )
    expect(orgBPolicyDelete.status()).toBe(200)
    createdPolicyIds.splice(createdPolicyIds.indexOf(orgBPolicyId), 1)

    const enforcementDeleteLogsOrgBRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.enforcement_policy&resourceId=${encodeURIComponent(orgBPolicyId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgBId },
    )
    expect(enforcementDeleteLogsOrgBRes.status()).toBe(200)
    const enforcementLogsOrgB = (await readJsonSafe<AuditActionLogListResponse>(enforcementDeleteLogsOrgBRes))?.items ?? []
    const deleteLogEntry = enforcementLogsOrgB.find(
      (entry) => entry.commandId === 'security.enforcement.delete' && entry.actorUserId === crossOrgAdminUserId,
    )
    expect(deleteLogEntry, 'enforcement delete audit action log entry should exist under authorized org B').toBeDefined()
    expect(deleteLogEntry?.organizationId, 'enforcement delete audit log must stamp authorized org B rather than home org A').toBe(orgBId)

    const enforcementDeleteLogsOrgARes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.enforcement_policy&resourceId=${encodeURIComponent(orgBPolicyId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgAId },
    )
    expect(enforcementDeleteLogsOrgARes.status()).toBe(200)
    const enforcementLogsOrgA = (await readJsonSafe<AuditActionLogListResponse>(enforcementDeleteLogsOrgARes))?.items ?? []
    expect(
      enforcementLogsOrgA.find((entry) => entry.commandId === 'security.enforcement.delete' && entry.actorUserId === crossOrgAdminUserId),
      'enforcement delete audit log must not be stamped under unauthorized home org A',
    ).toBeUndefined()

    // 5. Mixed-role user (unrestricted companion role + org-B-only security role, home org A):
    //    explicit org A selection fails closed with 403 on enforcement & users, while no-cookie/orgB stamps audit logs under org B.
    const mixedExplicitOrgAEnforcement = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/enforcement',
      { token: mixedRoleSession.token, selectedOrgId: orgAId },
    )
    expect(mixedExplicitOrgAEnforcement.status(), 'mixed-role user selecting unauthorized org A on enforcement must fail closed with 403').toBe(403)

    const mixedExplicitOrgAEnforcementPost = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: mixedRoleSession.token,
        selectedOrgId: orgAId,
        data: { scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
      },
    )
    expect(mixedExplicitOrgAEnforcementPost.status(), 'mixed-role user selecting unauthorized org A on enforcement create must fail closed with 403').toBe(403)

    const mixedExplicitOrgACompliance = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: mixedRoleSession.token, selectedOrgId: orgAId },
    )
    expect(mixedExplicitOrgACompliance.status(), 'mixed-role user selecting unauthorized org A on users compliance must fail closed with 403').toBe(403)

    const mixedNoCookieCreate = await apiRequest(request, 'POST', '/api/security/enforcement', {
      token: mixedRoleSession.token,
      data: { scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
    })
    expect(mixedNoCookieCreate.status()).toBe(201)
    const mixedPolicyId = expectId((await readJsonSafe<{ id?: string }>(mixedNoCookieCreate))?.id, 'mixed org-B policy id')
    createdPolicyIds.push(mixedPolicyId)

    const mixedNoCookieDelete = await apiRequest(request, 'DELETE', `/api/security/enforcement/${mixedPolicyId}`, {
      token: mixedRoleSession.token,
    })
    expect(mixedNoCookieDelete.status()).toBe(200)
    createdPolicyIds.splice(createdPolicyIds.indexOf(mixedPolicyId), 1)

    const mixedDeleteLogsOrgBRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.enforcement_policy&resourceId=${encodeURIComponent(mixedPolicyId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgBId },
    )
    expect(mixedDeleteLogsOrgBRes.status()).toBe(200)
    const mixedDeleteEntry = ((await readJsonSafe<AuditActionLogListResponse>(mixedDeleteLogsOrgBRes))?.items ?? []).find(
      (entry) => entry.commandId === 'security.enforcement.delete' && entry.actorUserId === mixedRoleAdminUserId,
    )
    expect(mixedDeleteEntry, 'mixed-role enforcement delete audit log must exist under authorized org B').toBeDefined()
    expect(mixedDeleteEntry?.organizationId, 'mixed-role enforcement delete audit log must stamp org B, never home org A').toBe(orgBId)

    const mixedDeleteLogsOrgARes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.enforcement_policy&resourceId=${encodeURIComponent(mixedPolicyId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgAId },
    )
    expect(mixedDeleteLogsOrgARes.status()).toBe(200)
    expect(
      ((await readJsonSafe<AuditActionLogListResponse>(mixedDeleteLogsOrgARes))?.items ?? []).find(
        (entry) => entry.commandId === 'security.enforcement.delete' && entry.actorUserId === mixedRoleAdminUserId,
      ),
      'mixed-role enforcement delete audit log must never be stamped under unauthorized home org A',
    ).toBeUndefined()

    // 6. Split-audience user (portal_mfa.manage ONLY in org A, admin.manage ONLY in org B):
    //    selecting org A denies backoffice enforcement mutations/reads (403) while allowing portal enforcement in org A.
    const splitOrgABackofficeDenied = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: splitAudienceSession.token,
        selectedOrgId: orgAId,
        data: { audience: 'backoffice', scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
      },
    )
    expect(splitOrgABackofficeDenied.status(), 'split-audience user selecting org A must not create backoffice enforcement policy').toBe(403)

    const splitOrgAPortalAllowed = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: splitAudienceSession.token,
        selectedOrgId: orgAId,
        data: { audience: 'portal', scope: 'organisation', tenantId, organizationId: orgAId, isEnforced: false },
      },
    )
    expect(splitOrgAPortalAllowed.status(), 'split-audience user selecting org A may manage org A portal policy').toBe(201)
    const splitPortalPolicyId = expectId((await readJsonSafe<{ id?: string }>(splitOrgAPortalAllowed))?.id, 'split org-A portal policy id')
    createdPolicyIds.push(splitPortalPolicyId)

    const splitOrgBBackofficeAllowed = await apiRequestWithSelectedOrg(
      request,
      'POST',
      '/api/security/enforcement',
      {
        token: splitAudienceSession.token,
        selectedOrgId: orgBId,
        data: { audience: 'backoffice', scope: 'organisation', tenantId, organizationId: orgBId, isEnforced: false },
      },
    )
    expect(splitOrgBBackofficeAllowed.status(), 'split-audience user selecting org B may create org B backoffice policy').toBe(201)
    const splitBackofficePolicyId = expectId((await readJsonSafe<{ id?: string }>(splitOrgBBackofficeAllowed))?.id, 'split org-B backoffice policy id')
    createdPolicyIds.push(splitBackofficePolicyId)

    const splitOrgADeleteBackofficeDenied = await apiRequestWithSelectedOrg(
      request,
      'DELETE',
      `/api/security/enforcement/${splitBackofficePolicyId}`,
      { token: splitAudienceSession.token, selectedOrgId: orgAId },
    )
    expect(splitOrgADeleteBackofficeDenied.status(), 'split-audience user selecting org A must not delete org B backoffice policy').toBe(403)

    // 7. Controls: unrestricted tenant admin and superadmin with All Organizations keep tenant-wide visibility.
    const unrestrictedAllOrgsCompliance = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: unrestrictedSession.token, selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE },
    )
    expect(unrestrictedAllOrgsCompliance.status()).toBe(200)
    const unrestrictedIds = ((await readJsonSafe<ComplianceListResponse>(unrestrictedAllOrgsCompliance))?.items ?? []).map((item) => item.userId)
    expect(unrestrictedIds).toContain(userInOrgAId)
    expect(unrestrictedIds).toContain(userInOrgBId)

    const superadminAllOrgsCompliance = await apiRequestWithSelectedOrg(
      request,
      'GET',
      '/api/security/users/mfa/compliance',
      { token: superadminToken, selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE },
    )
    expect(superadminAllOrgsCompliance.status()).toBe(200)
    const superadminIds = ((await readJsonSafe<ComplianceListResponse>(superadminAllOrgsCompliance))?.items ?? []).map((item) => item.userId)
    expect(superadminIds).toContain(userInOrgAId)
    expect(superadminIds).toContain(userInOrgBId)
  } finally {
    for (const policyId of createdPolicyIds) {
      await apiRequest(request, 'DELETE', `/api/security/enforcement/${policyId}`, { token: superadminToken }).catch(() => undefined)
    }
    await deleteUserIfExists(request, superadminToken, userInOrgAId)
    await deleteUserIfExists(request, superadminToken, userInOrgBId)
    await deleteUserIfExists(request, superadminToken, crossOrgAdminUserId)
    await deleteUserIfExists(request, superadminToken, mixedRoleAdminUserId)
    await deleteUserIfExists(request, superadminToken, splitAudienceAdminUserId)
    await deleteUserIfExists(request, superadminToken, unrestrictedAdminUserId)
    await deleteRoleIfExists(request, superadminToken, orgAPortalRoleId)
    await deleteRoleIfExists(request, superadminToken, orgBSecRoleId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedSecRoleId)
    await deleteRoleIfExists(request, superadminToken, targetOrgARoleId)
    await deleteRoleIfExists(request, superadminToken, targetOrgBRoleId)
    await deleteRoleIfExists(request, superadminToken, companionRoleId)
    await deleteOrganizationIfExists(request, superadminToken, orgAId)
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
  }
})
