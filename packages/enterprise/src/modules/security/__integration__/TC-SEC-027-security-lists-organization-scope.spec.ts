import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import { createSuperadminApiToken, fetchJson, loginViaApi } from './helpers/securityFixtures'
import { deleteSudoFixtures, initiateSudoChallenge, verifySudoChallenge } from './helpers/sudoFixtures'

type EnforcementListResponse = {
  items: Array<{
    id: string
    audience: 'backoffice' | 'portal'
    scope: 'platform' | 'tenant' | 'organisation'
    tenantId: string | null
    organizationId: string | null
  }>
}

type SudoConfigListResponse = {
  items: Array<{
    id: string
    tenantId: string | null
    organizationId: string | null
    targetIdentifier: string
    isDeveloperDefault: boolean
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

test('TC-SEC-027: organization-limited security admins only read policies and sudo rules for allowed organizations plus tenant-wide/platform rows', async ({ request }) => {
  test.slow()
  const superadminToken = await createSuperadminApiToken(request)
  const { tenantId } = getTokenContext(superadminToken)
  const stamp = randomUUID()
  const password = `Qa1!${stamp}`

  let org1Id: string | null = null
  let org2Id: string | null = null
  let companionRoleId: string | null = null
  let org1SecRoleId: string | null = null
  let org1PortalRoleId: string | null = null
  let org2PortalRoleId: string | null = null
  let unrestrictedSecRoleId: string | null = null
  let limitedAdminUserId: string | null = null
  let homeOrg2GrantedOrg1UserId: string | null = null
  let splitAudienceAdminUserId: string | null = null
  let portalOnlyManagerUserId: string | null = null
  let noPermUserId: string | null = null
  let unrestrictedAdminUserId: string | null = null
  const createdPolicyIds: string[] = []
  const createdSudoConfigIds: string[] = []

  try {
    org1Id = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-14636-org1-${stamp}`, tenantId })
    org2Id = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-14636-org2-${stamp}`, tenantId })

    const companionRoleName = `qa-sec-14636-companion-${stamp}`
    companionRoleId = await createRoleFixture(request, superadminToken, { name: companionRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: companionRoleId,
      features: ['dashboards.view'],
      organizations: null,
    })

    const org1SecRoleName = `qa-sec-14636-org1-sec-${stamp}`
    org1SecRoleId = await createRoleFixture(request, superadminToken, { name: org1SecRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: org1SecRoleId,
      features: ['security.admin.manage', 'security.sudo.view', 'security.sudo.manage'],
      organizations: [org1Id],
    })

    const org1PortalRoleName = `qa-sec-14636-org1-portal-${stamp}`
    org1PortalRoleId = await createRoleFixture(request, superadminToken, { name: org1PortalRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: org1PortalRoleId,
      features: ['security.portal_mfa.manage'],
      organizations: [org1Id],
    })

    const org2PortalRoleName = `qa-sec-14636-org2-portal-${stamp}`
    org2PortalRoleId = await createRoleFixture(request, superadminToken, { name: org2PortalRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: org2PortalRoleId,
      features: ['security.portal_mfa.manage'],
      organizations: [org2Id],
    })

    const unrestrictedSecRoleName = `qa-sec-14636-all-sec-${stamp}`
    unrestrictedSecRoleId = await createRoleFixture(request, superadminToken, { name: unrestrictedSecRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedSecRoleId,
      features: ['security.admin.manage', 'security.sudo.view', 'security.sudo.manage'],
      organizations: null,
    })

    const limitedEmail = `qa-sec-14636-limited-${stamp}@example.com`
    limitedAdminUserId = await createUserFixture(request, superadminToken, {
      email: limitedEmail,
      password,
      organizationId: org1Id,
      roles: [companionRoleName, org1SecRoleName],
    })

    const homeOrg2GrantedOrg1Email = `qa-sec-14636-home2-grant1-${stamp}@example.com`
    homeOrg2GrantedOrg1UserId = await createUserFixture(request, superadminToken, {
      email: homeOrg2GrantedOrg1Email,
      password,
      organizationId: org2Id,
      roles: [companionRoleName, org1SecRoleName],
    })

    const splitAudienceEmail = `qa-sec-14636-split-${stamp}@example.com`
    splitAudienceAdminUserId = await createUserFixture(request, superadminToken, {
      email: splitAudienceEmail,
      password,
      organizationId: org1Id,
      roles: [org1SecRoleName, org2PortalRoleName],
    })

    const portalOnlyEmail = `qa-sec-14636-portal-only-${stamp}@example.com`
    portalOnlyManagerUserId = await createUserFixture(request, superadminToken, {
      email: portalOnlyEmail,
      password,
      organizationId: org1Id,
      roles: [companionRoleName, org1PortalRoleName],
    })

    const noPermEmail = `qa-sec-14636-noperm-${stamp}@example.com`
    noPermUserId = await createUserFixture(request, superadminToken, {
      email: noPermEmail,
      password,
      organizationId: org1Id,
      roles: [companionRoleName],
    })

    const unrestrictedEmail = `qa-sec-14636-unrestricted-${stamp}@example.com`
    unrestrictedAdminUserId = await createUserFixture(request, superadminToken, {
      email: unrestrictedEmail,
      password,
      organizationId: org1Id,
      roles: [unrestrictedSecRoleName],
    })

    const limitedSession = await loginViaApi(request, limitedEmail, password)
    const homeOrg2GrantedOrg1Session = await loginViaApi(request, homeOrg2GrantedOrg1Email, password)
    const splitAudienceSession = await loginViaApi(request, splitAudienceEmail, password)
    const portalOnlySession = await loginViaApi(request, portalOnlyEmail, password)
    const noPermSession = await loginViaApi(request, noPermEmail, password)
    const unrestrictedSession = await loginViaApi(request, unrestrictedEmail, password)

    // Ensure tenant-wide policies exist without clobbering any pre-existing tenant-wide policy.
    const existingList = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: unrestrictedSession.token,
    })
    expect(existingList.status).toBe(200)

    const existingBackofficeTenant = existingList.body.items.find(
      (item) => item.scope === 'tenant' && item.tenantId === tenantId && item.audience === 'backoffice',
    )
    const existingPortalTenant = existingList.body.items.find(
      (item) => item.scope === 'tenant' && item.tenantId === tenantId && item.audience === 'portal',
    )

    let tenantBackofficePolicyId = existingBackofficeTenant?.id
    if (!tenantBackofficePolicyId) {
      const res = await apiRequest(request, 'POST', '/api/security/enforcement', {
        token: unrestrictedSession.token,
        data: { audience: 'backoffice', scope: 'tenant', tenantId, isEnforced: false },
      })
      expect(res.status()).toBe(201)
      tenantBackofficePolicyId = expectId((await readJsonSafe<{ id?: string }>(res))?.id, 'tenant backoffice policy id')
      createdPolicyIds.push(tenantBackofficePolicyId)
    }

    let tenantPortalPolicyId = existingPortalTenant?.id
    if (!tenantPortalPolicyId) {
      const res = await apiRequest(request, 'POST', '/api/security/enforcement', {
        token: unrestrictedSession.token,
        data: { audience: 'portal', scope: 'tenant', tenantId, isEnforced: false },
      })
      expect(res.status()).toBe(201)
      tenantPortalPolicyId = expectId((await readJsonSafe<{ id?: string }>(res))?.id, 'tenant portal policy id')
      createdPolicyIds.push(tenantPortalPolicyId)
    }

    async function createOrgPolicy(audience: 'backoffice' | 'portal', organizationId: string, label: string): Promise<string> {
      const res = await apiRequest(request, 'POST', '/api/security/enforcement', {
        token: unrestrictedSession.token,
        data: { audience, scope: 'organisation', tenantId, organizationId, isEnforced: false },
      })
      expect(res.status(), `create ${label} MFA policy`).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(res))?.id, `${label} policy id`)
      createdPolicyIds.push(id)
      return id
    }

    const org1BackofficePolicyId = await createOrgPolicy('backoffice', org1Id, 'org1 backoffice')
    const org2BackofficePolicyId = await createOrgPolicy('backoffice', org2Id, 'org2 backoffice')
    const org1PortalPolicyId = await createOrgPolicy('portal', org1Id, 'org1 portal')
    const org2PortalPolicyId = await createOrgPolicy('portal', org2Id, 'org2 portal')

    // Create tenant-wide, org1, and org2 sudo rules for a unique target.
    const sudoTarget = `qa.issue14636.${stamp}`
    async function createSudoRule(organizationId: string | null, label: string): Promise<string> {
      const sudoToken = await obtainPasswordSudoToken(request, unrestrictedSession.token, password, 'security.sudo.manage')
      const res = await fetchJson<{ id?: string }>(request, 'POST', '/api/security/sudo/configs', {
        token: unrestrictedSession.token,
        headers: { 'x-sudo-token': sudoToken },
        data: {
          tenantId,
          organizationId,
          label,
          targetIdentifier: sudoTarget,
          isEnabled: true,
          ttlSeconds: 300,
          challengeMethod: 'password',
        },
      })
      expect(res.status, `create ${label} sudo config`).toBe(201)
      const id = expectId(res.body.id, `${label} sudo config id`)
      createdSudoConfigIds.push(id)
      return id
    }

    const tenantSudoId = await createSudoRule(null, 'tenant-wide sudo rule')
    const org1SudoId = await createSudoRule(org1Id, 'org1 sudo rule')
    const org2SudoId = await createSudoRule(org2Id, 'org2 sudo rule')

    // 1. Org-1 limited admin (with unrestricted companion role): sees org1 + tenant-wide/platform, never org2.
    const limitedPolicies = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: limitedSession.token,
    })
    expect(limitedPolicies.status).toBe(200)
    const limitedPolicyIds = limitedPolicies.body.items.map((item) => item.id)
    expect(limitedPolicyIds).toContain(tenantBackofficePolicyId)
    expect(limitedPolicyIds).toContain(tenantPortalPolicyId)
    expect(limitedPolicyIds).toContain(org1BackofficePolicyId)
    expect(limitedPolicyIds).toContain(org1PortalPolicyId)
    expect(limitedPolicyIds).not.toContain(org2BackofficePolicyId)
    expect(limitedPolicyIds).not.toContain(org2PortalPolicyId)

    const limitedSudoList = await fetchJson<SudoConfigListResponse>(request, 'GET', '/api/security/sudo/configs', {
      token: limitedSession.token,
    })
    expect(limitedSudoList.status).toBe(200)
    const limitedSudoIds = limitedSudoList.body.items.map((item) => item.id)
    expect(limitedSudoIds).toContain(tenantSudoId)
    expect(limitedSudoIds).toContain(org1SudoId)
    expect(limitedSudoIds).not.toContain(org2SudoId)
    expect(
      limitedSudoList.body.items.some((item) => item.tenantId === null && item.organizationId === null),
      'platform sudo defaults remain visible to org-limited admin',
    ).toBe(true)

    const limitedOrg2SudoDetail = await fetchJson<{ error?: string }>(
      request,
      'GET',
      `/api/security/sudo/configs/${org2SudoId}`,
      { token: limitedSession.token },
    )
    expect(limitedOrg2SudoDetail.status, 'org1 admin must get 404 when reading org2 sudo rule by id').toBe(404)

    const limitedOrg1SudoDetail = await fetchJson<{ id: string }>(
      request,
      'GET',
      `/api/security/sudo/configs/${org1SudoId}`,
      { token: limitedSession.token },
    )
    expect(limitedOrg1SudoDetail.status).toBe(200)
    expect(limitedOrg1SudoDetail.body.id).toBe(org1SudoId)

    const limitedTenantSudoDetail = await fetchJson<{ id: string }>(
      request,
      'GET',
      `/api/security/sudo/configs/${tenantSudoId}`,
      { token: limitedSession.token },
    )
    expect(limitedTenantSudoDetail.status).toBe(200)
    expect(limitedTenantSudoDetail.body.id).toBe(tenantSudoId)

    // 2. Per-audience scoping: backoffice limited to org1, portal allowed on org1 + org2.
    const splitPolicies = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: splitAudienceSession.token,
    })
    expect(splitPolicies.status).toBe(200)
    const splitPolicyIds = splitPolicies.body.items.map((item) => item.id)
    expect(splitPolicyIds).toContain(tenantBackofficePolicyId)
    expect(splitPolicyIds).toContain(org1BackofficePolicyId)
    expect(splitPolicyIds).not.toContain(org2BackofficePolicyId)
    expect(splitPolicyIds).toContain(tenantPortalPolicyId)
    expect(splitPolicyIds).toContain(org1PortalPolicyId)
    expect(splitPolicyIds).toContain(org2PortalPolicyId)

    // 3. Portal-only manager limited to org1: sees portal org1 + portal tenant-wide, never org2 or backoffice.
    const portalOnlyPolicies = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: portalOnlySession.token,
    })
    expect(portalOnlyPolicies.status).toBe(200)
    const portalOnlyPolicyIds = portalOnlyPolicies.body.items.map((item) => item.id)
    expect(portalOnlyPolicyIds).toContain(tenantPortalPolicyId)
    expect(portalOnlyPolicyIds).toContain(org1PortalPolicyId)
    expect(portalOnlyPolicyIds).not.toContain(org2PortalPolicyId)
    expect(portalOnlyPolicyIds).not.toContain(org1BackofficePolicyId)
    expect(portalOnlyPolicyIds).not.toContain(org2BackofficePolicyId)

    // 4. Control: unrestricted tenant security admin sees all orgs and tenant-wide/platform rows.
    const unrestrictedPolicies = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: unrestrictedSession.token,
    })
    expect(unrestrictedPolicies.status).toBe(200)
    const unrestrictedPolicyIds = unrestrictedPolicies.body.items.map((item) => item.id)
    expect(unrestrictedPolicyIds).toContain(tenantBackofficePolicyId)
    expect(unrestrictedPolicyIds).toContain(tenantPortalPolicyId)
    expect(unrestrictedPolicyIds).toContain(org1BackofficePolicyId)
    expect(unrestrictedPolicyIds).toContain(org2BackofficePolicyId)
    expect(unrestrictedPolicyIds).toContain(org1PortalPolicyId)
    expect(unrestrictedPolicyIds).toContain(org2PortalPolicyId)

    const unrestrictedSudoList = await fetchJson<SudoConfigListResponse>(request, 'GET', '/api/security/sudo/configs', {
      token: unrestrictedSession.token,
    })
    expect(unrestrictedSudoList.status).toBe(200)
    const unrestrictedSudoIds = unrestrictedSudoList.body.items.map((item) => item.id)
    expect(unrestrictedSudoIds).toContain(tenantSudoId)
    expect(unrestrictedSudoIds).toContain(org1SudoId)
    expect(unrestrictedSudoIds).toContain(org2SudoId)

    const unrestrictedOrg2SudoDetail = await fetchJson<{ id: string }>(
      request,
      'GET',
      `/api/security/sudo/configs/${org2SudoId}`,
      { token: unrestrictedSession.token },
    )
    expect(unrestrictedOrg2SudoDetail.status).toBe(200)
    expect(unrestrictedOrg2SudoDetail.body.id).toBe(org2SudoId)

    // 5. Home org2 with security grant restricted to org1: reads follow the granted org1, never home org2.
    const crossHomePolicies = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: homeOrg2GrantedOrg1Session.token,
    })
    expect(crossHomePolicies.status).toBe(200)
    const crossHomePolicyIds = crossHomePolicies.body.items.map((item) => item.id)
    expect(crossHomePolicyIds).toContain(tenantBackofficePolicyId)
    expect(crossHomePolicyIds).toContain(org1BackofficePolicyId)
    expect(crossHomePolicyIds).not.toContain(org2BackofficePolicyId)
    expect(crossHomePolicyIds).not.toContain(org2PortalPolicyId)

    const crossHomeSudoDefaultOrg = await fetchJson<{ error?: string }>(request, 'GET', '/api/security/sudo/configs', {
      token: homeOrg2GrantedOrg1Session.token,
    })
    expect(crossHomeSudoDefaultOrg.status, 'sudo configs route rejects when active home org lacks security.sudo.view').toBe(403)

    const crossHomeSudoListRes = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/sudo/configs', {
      token: homeOrg2GrantedOrg1Session.token,
      selectedOrgId: org1Id,
    })
    expect(crossHomeSudoListRes.status()).toBe(200)
    const crossHomeSudoBody = await readJsonSafe<SudoConfigListResponse>(crossHomeSudoListRes)
    const crossHomeSudoIds = (crossHomeSudoBody?.items ?? []).map((item) => item.id)
    expect(crossHomeSudoIds).toContain(tenantSudoId)
    expect(crossHomeSudoIds).toContain(org1SudoId)
    expect(crossHomeSudoIds).not.toContain(org2SudoId)

    const crossHomeOrg2SudoDetailRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/security/sudo/configs/${org2SudoId}`,
      { token: homeOrg2GrantedOrg1Session.token, selectedOrgId: org1Id },
    )
    expect(crossHomeOrg2SudoDetailRes.status()).toBe(404)

    // 6. Superadmin control: retains full visibility across all organizations.
    const superadminPolicies = await fetchJson<EnforcementListResponse>(request, 'GET', '/api/security/enforcement', {
      token: superadminToken,
    })
    expect(superadminPolicies.status).toBe(200)
    const superadminPolicyIds = superadminPolicies.body.items.map((item) => item.id)
    expect(superadminPolicyIds).toContain(org1BackofficePolicyId)
    expect(superadminPolicyIds).toContain(org2BackofficePolicyId)
    expect(superadminPolicyIds).toContain(org1PortalPolicyId)
    expect(superadminPolicyIds).toContain(org2PortalPolicyId)

    const superadminSudoList = await fetchJson<SudoConfigListResponse>(request, 'GET', '/api/security/sudo/configs', {
      token: superadminToken,
    })
    expect(superadminSudoList.status).toBe(200)
    const superadminSudoIds = superadminSudoList.body.items.map((item) => item.id)
    expect(superadminSudoIds).toContain(org1SudoId)
    expect(superadminSudoIds).toContain(org2SudoId)

    // 7. Negative control: staff user without security features receives 403 on all read endpoints.
    const noPermPolicies = await fetchJson<{ error?: string }>(request, 'GET', '/api/security/enforcement', {
      token: noPermSession.token,
    })
    expect(noPermPolicies.status).toBe(403)

    const noPermSudoList = await fetchJson<{ error?: string }>(request, 'GET', '/api/security/sudo/configs', {
      token: noPermSession.token,
    })
    expect(noPermSudoList.status).toBe(403)

    const noPermSudoDetail = await fetchJson<{ error?: string }>(
      request,
      'GET',
      `/api/security/sudo/configs/${org1SudoId}`,
      { token: noPermSession.token },
    )
    expect(noPermSudoDetail.status).toBe(403)
  } finally {
    for (const policyId of createdPolicyIds) {
      await apiRequest(request, 'DELETE', `/api/security/enforcement/${policyId}`, { token: superadminToken }).catch(() => undefined)
    }
    if (createdSudoConfigIds.length > 0) {
      await deleteSudoFixtures({ configIds: createdSudoConfigIds }).catch(() => undefined)
    }
    await deleteUserIfExists(request, superadminToken, limitedAdminUserId)
    await deleteUserIfExists(request, superadminToken, homeOrg2GrantedOrg1UserId)
    await deleteUserIfExists(request, superadminToken, splitAudienceAdminUserId)
    await deleteUserIfExists(request, superadminToken, portalOnlyManagerUserId)
    await deleteUserIfExists(request, superadminToken, noPermUserId)
    await deleteUserIfExists(request, superadminToken, unrestrictedAdminUserId)
    await deleteRoleIfExists(request, superadminToken, org1SecRoleId)
    await deleteRoleIfExists(request, superadminToken, org1PortalRoleId)
    await deleteRoleIfExists(request, superadminToken, org2PortalRoleId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedSecRoleId)
    await deleteRoleIfExists(request, superadminToken, companionRoleId)
    await deleteOrganizationIfExists(request, superadminToken, org1Id)
    await deleteOrganizationIfExists(request, superadminToken, org2Id)
  }
})
