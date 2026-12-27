import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  clearFixtureCredentials,
  createSuperadminApiToken,
  enrollTotp,
  fetchJson,
  loginViaApi,
  registerFixturePassword,
} from './helpers/securityFixtures'
import { initiateSudoChallenge, verifySudoChallenge } from './helpers/sudoFixtures'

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

test('TC-SEC-13953: MFA reset enforces the target-user privilege ceiling while keeping superadmin protection and peer/subordinate resets working', async ({ request }) => {
  test.slow()
  const superadminToken = await createSuperadminApiToken(request)
  const { tenantId } = getTokenContext(superadminToken)
  const stamp = randomUUID()
  const password = `Qa1!${stamp}`

  let orgAId: string | null = null
  let orgBId: string | null = null
  const createdRoleIds: string[] = []
  const createdUserIds: string[] = []

  const createRole = async (label: string, features: string[], organizations: string[] | null, isSuperAdmin = false) => {
    const name = `qa-sec-13953-${label}-${stamp}`
    const roleId = await createRoleFixture(request, superadminToken, { name, tenantId })
    createdRoleIds.push(roleId)
    if (isSuperAdmin) {
      const res = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: { roleId, features, isSuperAdmin: true, organizations },
      })
      expect(res.status(), `grant superadmin ACL on ${name}`).toBe(200)
    } else {
      await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
    }
    return { id: roleId, name }
  }

  const createUser = async (label: string, organizationId: string, roleNames: string[]) => {
    const email = `qa-sec-13953-${label}-${stamp}@example.com`
    const id = await createUserFixture(request, superadminToken, {
      email,
      password,
      organizationId,
      roles: roleNames,
    })
    createdUserIds.push(id)
    registerFixturePassword(id, password)
    return { id, email }
  }

  try {
    orgAId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-13953-a-${stamp}`, tenantId })
    orgBId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-13953-b-${stamp}`, tenantId })

    const narrowHelpdeskRole = await createRole(
      'helpdesk',
      ['security.admin.manage', 'security.mfa.manage', 'customers.people.view'],
      [orgAId],
    )
    const subordinateRole = await createRole(
      'subordinate',
      ['security.mfa.manage', 'customers.people.view'],
      [orgAId],
    )
    const strongerRole = await createRole(
      'stronger',
      ['security.mfa.manage', 'customers.people.view', 'sales.orders.view'],
      [orgAId],
    )
    const broaderOrgRole = await createRole(
      'broader-org',
      ['security.mfa.manage', 'customers.people.view'],
      null,
    )
    const crossOrgGrantRole = await createRole(
      'cross-org-grant',
      ['customers.people.view'],
      [orgBId],
    )
    const tenantAdminLikeRole = await createRole(
      'tenant-admin',
      ['security.admin.manage', 'security.mfa.manage', 'customers.people.view', 'sales.orders.view'],
      null,
    )
    const superadminRole = await createRole('superadmin', ['*'], null, true)

    const helpdeskActor = await createUser('helpdesk', orgAId, [narrowHelpdeskRole.name])
    const tenantAdminActor = await createUser('tenant-admin', orgAId, [tenantAdminLikeRole.name])
    const subordinateTarget = await createUser('subordinate', orgAId, [subordinateRole.name])
    const strongerRoleTarget = await createUser('stronger-role', orgAId, [strongerRole.name])
    const directAclTarget = await createUser('direct-acl', orgAId, [subordinateRole.name])
    const broaderOrgTarget = await createUser('broader-org', orgAId, [broaderOrgRole.name])
    const crossOrgGrantTarget = await createUser('cross-org-grant', orgAId, [subordinateRole.name, crossOrgGrantRole.name])
    const superadminTarget = await createUser('superadmin-target', orgAId, [superadminRole.name])

    // Direct UserAcl granting a feature the narrow helpdesk actor lacks.
    const directAclRes = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
      token: superadminToken,
      data: {
        userId: directAclTarget.id,
        features: ['security.mfa.manage', 'customers.people.view', 'sales.orders.view'],
        organizations: [orgAId],
      },
    })
    expect(directAclRes.status()).toBe(200)

    // Enroll TOTP on every target so we can assert MFA remains intact on 403 and clears on 200.
    for (const target of [subordinateTarget, strongerRoleTarget, directAclTarget, broaderOrgTarget, crossOrgGrantTarget, superadminTarget]) {
      const login = await loginViaApi(request, target.email, password)
      expect(login.mfa_required).not.toBe(true)
      await enrollTotp(request, login.token)
    }

    const helpdeskSession = await loginViaApi(request, helpdeskActor.email, password)
    const tenantAdminSession = await loginViaApi(request, tenantAdminActor.email, password)

    const helpdeskSudoToken = await obtainPasswordSudoToken(
      request,
      helpdeskSession.token,
      password,
      'security.admin.mfa.reset',
    )

    // 1. Narrow helpdesk role MUST be refused (403, not sudo_required) for every higher-privileged target,
    //    both without sudo and with a valid sudo token, leaving enrolled TOTP intact.
    for (const [label, targetId] of [
      ['stronger role target', strongerRoleTarget.id],
      ['direct UserAcl target', directAclTarget.id],
      ['broader org-scope target', broaderOrgTarget.id],
      ['cross-org grant target', crossOrgGrantTarget.id],
      ['superadmin target', superadminTarget.id],
    ] as const) {
      const withoutSudo = await fetchJson<{ error?: string }>(
        request,
        'POST',
        `/api/security/users/${targetId}/mfa/reset`,
        { token: helpdeskSession.token, data: { reason: `TC-SEC-13953 deny ${label} without sudo` } },
      )
      expect(withoutSudo.status, `narrow actor without sudo -> 403 on ${label}`).toBe(403)
      expect(withoutSudo.body.error, `narrow actor should not get sudo_required on ${label}`).not.toBe('sudo_required')

      const withSudo = await fetchJson<{ error?: string }>(
        request,
        'POST',
        `/api/security/users/${targetId}/mfa/reset`,
        {
          token: helpdeskSession.token,
          headers: { 'x-sudo-token': helpdeskSudoToken },
          data: { reason: `TC-SEC-13953 deny ${label} with sudo` },
        },
      )
      expect(withSudo.status, `narrow actor with sudo -> 403 on ${label}`).toBe(403)
      expect(withSudo.body.error, `narrow actor with sudo should not get sudo_required on ${label}`).not.toBe('sudo_required')

      const stillEnrolled = await fetchJson<{ enrolled: boolean }>(
        request,
        'GET',
        `/api/security/users/${targetId}/mfa/status`,
        { token: superadminToken },
      )
      expect(stillEnrolled.status).toBe(200)
      expect(stillEnrolled.body.enrolled, `${label} MFA must remain enrolled after 403`).toBe(true)
    }

    // 2. Superadmin target remains protected against higher-privileged non-superadmin actor.
    const tenantAdminSudoToken = await obtainPasswordSudoToken(
      request,
      tenantAdminSession.token,
      password,
      'security.admin.mfa.reset',
    )
    const adminVsSuperadmin = await fetchJson<{ error?: string }>(
      request,
      'POST',
      `/api/security/users/${superadminTarget.id}/mfa/reset`,
      {
        token: tenantAdminSession.token,
        headers: { 'x-sudo-token': tenantAdminSudoToken },
        data: { reason: 'TC-SEC-13953 tenant admin cannot reset superadmin MFA' },
      },
    )
    expect(adminVsSuperadmin.status, 'non-superadmin tenant admin -> 403 on superadmin target').toBe(403)
    expect(adminVsSuperadmin.body.error).not.toBe('sudo_required')

    // 3. Narrow helpdesk actor SUCCEEDS on subordinate/peer target whose permissions the actor holds.
    const helpdeskVsSubordinate = await fetchJson<{ ok?: boolean }>(
      request,
      'POST',
      `/api/security/users/${subordinateTarget.id}/mfa/reset`,
      {
        token: helpdeskSession.token,
        headers: { 'x-sudo-token': helpdeskSudoToken },
        data: { reason: 'TC-SEC-13953 helpdesk resets subordinate MFA' },
      },
    )
    expect(helpdeskVsSubordinate.status, 'narrow actor -> 200 on subordinate target').toBe(200)
    expect(helpdeskVsSubordinate.body.ok).toBe(true)

    const subordinateAfter = await fetchJson<{ enrolled: boolean }>(
      request,
      'GET',
      `/api/security/users/${subordinateTarget.id}/mfa/status`,
      { token: superadminToken },
    )
    expect(subordinateAfter.status).toBe(200)
    expect(subordinateAfter.body.enrolled).toBe(false)

    // 4. Higher-privileged actor holding all target features & org scope SUCCEEDS on stronger/direct/broader targets.
    for (const [label, targetId] of [
      ['stronger role target', strongerRoleTarget.id],
      ['direct UserAcl target', directAclTarget.id],
      ['broader org-scope target', broaderOrgTarget.id],
      ['cross-org grant target', crossOrgGrantTarget.id],
    ] as const) {
      const resetRes = await fetchJson<{ ok?: boolean }>(
        request,
        'POST',
        `/api/security/users/${targetId}/mfa/reset`,
        {
          token: tenantAdminSession.token,
          headers: { 'x-sudo-token': tenantAdminSudoToken },
          data: { reason: `TC-SEC-13953 tenant admin resets ${label}` },
        },
      )
      expect(resetRes.status, `tenant admin -> 200 on ${label}`).toBe(200)
      expect(resetRes.body.ok).toBe(true)

      const statusAfter = await fetchJson<{ enrolled: boolean }>(
        request,
        'GET',
        `/api/security/users/${targetId}/mfa/status`,
        { token: superadminToken },
      )
      expect(statusAfter.status).toBe(200)
      expect(statusAfter.body.enrolled).toBe(false)
    }

    // 5. Superadmin actor can reset another superadmin target (using a fresh superadmin user with known password for sudo).
    const superadminActor = await createUser('superadmin-actor', orgAId, [superadminRole.name])
    const superadminActorSession = await loginViaApi(request, superadminActor.email, password)
    const superadminSudoToken = await obtainPasswordSudoToken(
      request,
      superadminActorSession.token,
      password,
      'security.admin.mfa.reset',
    )
    const superadminVsSuperadmin = await fetchJson<{ ok?: boolean }>(
      request,
      'POST',
      `/api/security/users/${superadminTarget.id}/mfa/reset`,
      {
        token: superadminActorSession.token,
        headers: { 'x-sudo-token': superadminSudoToken },
        data: { reason: 'TC-SEC-13953 superadmin resets superadmin MFA' },
      },
    )
    expect(superadminVsSuperadmin.status, 'superadmin actor -> 200 on superadmin target').toBe(200)
    expect(superadminVsSuperadmin.body.ok).toBe(true)
  } finally {
    if (createdUserIds.length > 0) {
      await withClient(async (client) => {
        await client.query('delete from sudo_sessions where user_id = any($1::uuid[])', [createdUserIds])
        await client.query('delete from mfa_challenges where user_id = any($1::uuid[])', [createdUserIds])
        await client.query('delete from mfa_recovery_codes where user_id = any($1::uuid[])', [createdUserIds])
        await client.query('delete from user_mfa_methods where user_id = any($1::uuid[])', [createdUserIds])
        await client.query('delete from mfa_verification_states where user_id = any($1::uuid[])', [createdUserIds])
      }).catch(() => undefined)
    }
    for (const userId of createdUserIds.reverse()) {
      clearFixtureCredentials(userId)
      await deleteUserIfExists(request, superadminToken, userId)
    }
    for (const roleId of createdRoleIds.reverse()) {
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
    await deleteOrganizationIfExists(request, superadminToken, orgAId)
  }
})
