import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ALL_ORGANIZATIONS_COOKIE_VALUE, SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  clearFixtureCredentials,
  createSuperadminApiToken,
  enrollTotp,
  fetchJson,
  generateNextTotpCode,
  loginViaApi,
  registerFixturePassword,
} from './helpers/securityFixtures'
import {
  createPasswordSudoConfig,
  deleteSudoFixtures,
  initiateSudoChallenge,
  verifySudoChallenge,
} from './helpers/sudoFixtures'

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

type ProvidersResponse = {
  providers: Array<{ type: string }>
}

type MfaSummaryResponse = {
  methods: Array<{ id: string; type: string }>
  providers: Array<{ type: string }>
}

test('TC-SEC-030: security MFA, sudo, and profile routes enforce authorized organization scope instead of raw auth.orgId', async ({ request }) => {
  test.slow()
  const superadminToken = await createSuperadminApiToken(request)
  const { tenantId, userId: superadminUserId } = getTokenScope(superadminToken)
  const stamp = randomUUID()
  const initialPassword = `Qa1!${stamp}`
  const rotatedPassword = `Qa2!${stamp}`

  let orgAId: string | null = null
  let orgBId: string | null = null
  let orgCId: string | null = null
  let multiOrgRoleId: string | null = null
  let orgBOnlyRoleId: string | null = null
  let emptyOrgRoleId: string | null = null
  let multiOrgUserId: string | null = null
  let orgBOnlyUserId: string | null = null
  let emptyOrgUserId: string | null = null
  let mfaLoginUserId: string | null = null
  const createdPolicyIds: string[] = []
  const createdSudoConfigIds: string[] = []
  const createdSudoSessionIds: string[] = []

  try {
    orgAId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-030-orga-${stamp}`, tenantId })
    orgBId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-030-orgb-${stamp}`, tenantId })
    orgCId = await createOrganizationFixture(request, superadminToken, { name: `qa-sec-030-orgc-${stamp}`, tenantId })

    const multiOrgRoleName = `qa-sec-030-multi-${stamp}`
    multiOrgRoleId = await createRoleFixture(request, superadminToken, { name: multiOrgRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: multiOrgRoleId,
      features: ['security.profile.view', 'security.profile.password', 'security.mfa.manage', 'security.sudo.view', 'security.sudo.manage'],
      organizations: [orgAId, orgBId],
    })

    const orgBOnlyRoleName = `qa-sec-030-orgb-only-${stamp}`
    orgBOnlyRoleId = await createRoleFixture(request, superadminToken, { name: orgBOnlyRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: orgBOnlyRoleId,
      features: ['security.profile.view', 'security.profile.password', 'security.mfa.manage', 'security.sudo.view', 'security.sudo.manage'],
      organizations: [orgBId],
    })

    const emptyOrgRoleName = `qa-sec-030-empty-${stamp}`
    emptyOrgRoleId = await createRoleFixture(request, superadminToken, { name: emptyOrgRoleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: emptyOrgRoleId,
      features: ['security.profile.view', 'security.profile.password', 'security.mfa.manage'],
      organizations: [],
    })

    // Create distinct org-scoped MFA enforcement policies for org A (totp only) vs org B (otp_email only)
    const orgAPolicyId = randomUUID()
    const orgBPolicyId = randomUUID()
    createdPolicyIds.push(orgAPolicyId, orgBPolicyId)
    await withClient(async (client) => {
      await client.query(
        `insert into mfa_enforcement_policies (
           id, tenant_id, organization_id, audience, scope, is_enforced,
           allowed_methods, enforcement_deadline, enforced_by, created_at, updated_at
         ) values
           ($1, $3, $4, 'backoffice', 'organisation', true, $6::jsonb, now() + interval '7 days', $8, now(), now()),
           ($2, $3, $5, 'backoffice', 'organisation', true, $7::jsonb, now() + interval '7 days', $8, now(), now())`,
        [
          orgAPolicyId,
          orgBPolicyId,
          tenantId,
          orgAId,
          orgBId,
          JSON.stringify(['totp']),
          JSON.stringify(['otp_email']),
          superadminUserId,
        ],
      )
    })

    // Create org-scoped sudo rules: targetOrgB protected ONLY in org B, targetOrgA protected ONLY in org A
    const targetOrgA = `qa.sec030.orga.${stamp}`
    const targetOrgB = `qa.sec030.orgb.${stamp}`
    createdSudoConfigIds.push(
      await createPasswordSudoConfig({
        targetIdentifier: targetOrgA,
        tenantId,
        organizationId: orgAId,
        configuredBy: superadminUserId,
      }),
      await createPasswordSudoConfig({
        targetIdentifier: targetOrgB,
        tenantId,
        organizationId: orgBId,
        configuredBy: superadminUserId,
      }),
    )

    // User 1: home org A, authorized for org A and org B (NOT org C)
    const multiOrgEmail = `qa-sec-030-multi-${stamp}@example.test`
    multiOrgUserId = await createUserFixture(request, superadminToken, {
      email: multiOrgEmail,
      password: initialPassword,
      organizationId: orgAId,
      roles: [multiOrgRoleName],
    })
    registerFixturePassword(multiOrgUserId, initialPassword)
    const multiOrgLogin = await loginViaApi(request, multiOrgEmail, initialPassword)

    // User 2: home org A, authorized ONLY for org B (NO access to home org A!)
    const orgBOnlyEmail = `qa-sec-030-orgb-only-${stamp}@example.test`
    orgBOnlyUserId = await createUserFixture(request, superadminToken, {
      email: orgBOnlyEmail,
      password: initialPassword,
      organizationId: orgAId,
      roles: [orgBOnlyRoleName],
    })
    registerFixturePassword(orgBOnlyUserId, initialPassword)
    const orgBOnlyLogin = await loginViaApi(request, orgBOnlyEmail, initialPassword)

    // User 3: home org A, explicitly empty org scope []
    const emptyOrgEmail = `qa-sec-030-empty-${stamp}@example.test`
    emptyOrgUserId = await createUserFixture(request, superadminToken, {
      email: emptyOrgEmail,
      password: initialPassword,
      organizationId: orgAId,
      roles: [emptyOrgRoleName],
    })
    const emptyOrgLogin = await loginViaApi(request, emptyOrgEmail, initialPassword)

    // 1. Multi-org user selecting org B gets org B's MFA providers (otp_email) instead of home org A's (totp)
    const providersOrgB = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/mfa/providers', {
      token: multiOrgLogin.token,
      selectedOrgId: orgBId,
    })
    expect(providersOrgB.status(), 'GET /api/security/mfa/providers in org B should return 200').toBe(200)
    const providersOrgBBody = await readJsonSafe<ProvidersResponse>(providersOrgB)
    expect(providersOrgBBody?.providers.map((provider) => provider.type)).toEqual(['otp_email'])

    const mfaSummaryOrgB = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/mfa', {
      token: multiOrgLogin.token,
      selectedOrgId: orgBId,
    })
    expect(mfaSummaryOrgB.status(), 'GET /api/security/mfa in org B should return 200').toBe(200)
    const mfaSummaryOrgBBody = await readJsonSafe<MfaSummaryResponse>(mfaSummaryOrgB)
    expect(mfaSummaryOrgBBody?.providers.map((provider) => provider.type)).toEqual(['otp_email'])

    // 2. Multi-org user selecting org B evaluates org B's sudo rules (NOT home org A's!)
    const orgBSudoCookie = `${SELECTED_ORGANIZATION_COOKIE}=${orgBId}`
    const orgASudoCookie = `${SELECTED_ORGANIZATION_COOKIE}=${orgAId}`
    const orgCSudoCookie = `${SELECTED_ORGANIZATION_COOKIE}=${orgCId}`

    const initTargetOrgBInOrgB = await initiateSudoChallenge(request, {
      token: multiOrgLogin.token,
      targetIdentifier: targetOrgB,
      cookie: orgBSudoCookie,
    })
    expect(initTargetOrgBInOrgB.status, 'org B target in selected org B should require sudo').toBe(200)
    expect(initTargetOrgBInOrgB.body.required).toBe(true)
    const orgBSessionId = expectId(initTargetOrgBInOrgB.body.sessionId, 'org B sudo sessionId')
    createdSudoSessionIds.push(orgBSessionId)

    const initTargetOrgAInOrgB = await initiateSudoChallenge(request, {
      token: multiOrgLogin.token,
      targetIdentifier: targetOrgA,
      cookie: orgBSudoCookie,
    })
    expect(initTargetOrgAInOrgB.status, 'org A-only target should not require sudo when acting in org B').toBe(200)
    expect(initTargetOrgAInOrgB.body.required).toBe(false)

    // Verifying org B's sudo session while presenting org A cookie fails closed with 403
    const crossOrgVerify = await verifySudoChallenge(request, {
      token: multiOrgLogin.token,
      sessionId: orgBSessionId,
      targetIdentifier: targetOrgB,
      password: initialPassword,
      cookie: orgASudoCookie,
    })
    expect(crossOrgVerify.status, 'verifying org B sudo session under org A must return 403').toBe(403)

    // Verifying with matching selected org B succeeds
    const matchingVerify = await verifySudoChallenge(request, {
      token: multiOrgLogin.token,
      sessionId: orgBSessionId,
      targetIdentifier: targetOrgB,
      password: initialPassword,
      cookie: orgBSudoCookie,
    })
    expect(matchingVerify.status, 'verifying org B sudo session under org B must succeed').toBe(200)
    expectId(matchingVerify.body.sudoToken, 'org B sudo token')

    // 3. Unauthorized org C selection fails closed with 422 organization_selection_invalid (clearing cookie on GET only)
    for (const path of ['/api/security/mfa/providers', '/api/security/mfa', '/api/security/profile']) {
      const rejectedGet = await apiRequestWithSelectedOrg(request, 'GET', path, {
        token: multiOrgLogin.token,
        selectedOrgId: orgCId,
      })
      expect(rejectedGet.status(), `GET ${path} with unauthorized org C must return 422`).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(rejectedGet))?.code).toBe('organization_selection_invalid')
      expect(rejectedGet.headers()['set-cookie'] ?? '').toContain(`${SELECTED_ORGANIZATION_COOKIE}=;`)
    }

    const rejectedPasswordPut = await apiRequestWithSelectedOrg(request, 'PUT', '/api/security/profile/password', {
      token: multiOrgLogin.token,
      selectedOrgId: orgCId,
      data: { currentPassword: initialPassword, newPassword: rotatedPassword },
    })
    expect(rejectedPasswordPut.status(), 'PUT /api/security/profile/password with unauthorized org C must return 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedPasswordPut))?.code).toBe('organization_selection_invalid')
    expect(rejectedPasswordPut.headers()['set-cookie']).toBeUndefined()

    const rejectedSudoInit = await apiRequestWithSelectedOrg(request, 'POST', '/api/security/sudo', {
      token: multiOrgLogin.token,
      selectedOrgId: orgCId,
      data: { targetIdentifier: targetOrgB },
    })
    expect(rejectedSudoInit.status(), 'POST /api/security/sudo with unauthorized org C must return 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(rejectedSudoInit))?.code).toBe('organization_selection_invalid')
    expect(rejectedSudoInit.headers()['set-cookie']).toBeUndefined()

    const rejectedSudoVerify = await verifySudoChallenge(request, {
      token: multiOrgLogin.token,
      sessionId: orgBSessionId,
      targetIdentifier: targetOrgB,
      password: initialPassword,
      cookie: orgCSudoCookie,
    })
    expect(rejectedSudoVerify.status, 'POST /api/security/sudo/verify with unauthorized org C must return 422').toBe(422)

    // 4. Org-B-only user (home org A, role ONLY in org B):
    // 4a. Without cookie: resolves org B (never falls back to home org A!)
    const orgBOnlyNoCookieProviders = await fetchJson<ProvidersResponse>(request, 'GET', '/api/security/mfa/providers', {
      token: orgBOnlyLogin.token,
    })
    expect(orgBOnlyNoCookieProviders.status).toBe(200)
    expect(orgBOnlyNoCookieProviders.body.providers.map((provider) => provider.type)).toEqual(['otp_email'])

    const orgBOnlyNoCookieSudo = await initiateSudoChallenge(request, {
      token: orgBOnlyLogin.token,
      targetIdentifier: targetOrgB,
    })
    expect(orgBOnlyNoCookieSudo.status).toBe(200)
    expect(orgBOnlyNoCookieSudo.body.required).toBe(true)
    if (orgBOnlyNoCookieSudo.body.sessionId) createdSudoSessionIds.push(orgBOnlyNoCookieSudo.body.sessionId)

    // 4b. Selecting unauthorized home org A fails closed with 422
    const orgBOnlyRejectedProfile = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/profile', {
      token: orgBOnlyLogin.token,
      selectedOrgId: orgAId,
    })
    expect(orgBOnlyRejectedProfile.status(), 'org-B-only user selecting home org A must return 422').toBe(422)
    expect((await readJsonSafe<{ code?: string }>(orgBOnlyRejectedProfile))?.code).toBe('organization_selection_invalid')

    // 4c. Selecting authorized org B succeeds for profile & password change (and audit log records org B, NOT home org A)
    const orgBOnlyProfile = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/profile', {
      token: orgBOnlyLogin.token,
      selectedOrgId: orgBId,
    })
    expect(orgBOnlyProfile.status()).toBe(200)
    expect((await readJsonSafe<{ userId?: string }>(orgBOnlyProfile))?.userId).toBe(orgBOnlyUserId)

    const orgBOnlyPasswordChange = await apiRequestWithSelectedOrg(request, 'PUT', '/api/security/profile/password', {
      token: orgBOnlyLogin.token,
      selectedOrgId: orgBId,
      data: { currentPassword: initialPassword, newPassword: rotatedPassword },
    })
    expect(orgBOnlyPasswordChange.status(), 'password change under authorized org B should succeed').toBe(200)

    const auditLogsOrgBRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.profile&resourceId=${encodeURIComponent(orgBOnlyUserId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgBId },
    )
    expect(auditLogsOrgBRes.status()).toBe(200)
    const auditLogsOrgB = await readJsonSafe<AuditActionLogListResponse>(auditLogsOrgBRes)
    const passwordChangeLog = auditLogsOrgB?.items.find((entry) => entry.commandId === 'security.password.change')
    expect(passwordChangeLog?.organizationId, 'password change audit log must record authorized org B, not home org A').toBe(orgBId)

    const auditLogsOrgARes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/audit_logs/audit-logs/actions?resourceKind=security.profile&resourceId=${encodeURIComponent(orgBOnlyUserId)}&pageSize=20`,
      { token: superadminToken, selectedOrgId: orgAId },
    )
    expect(auditLogsOrgARes.status()).toBe(200)
    const auditLogsOrgA = await readJsonSafe<AuditActionLogListResponse>(auditLogsOrgARes)
    expect(
      auditLogsOrgA?.items.find((entry) => entry.commandId === 'security.password.change'),
      'password change audit log must not be stamped under unauthorized home org A',
    ).toBeUndefined()

    // 5. Explicitly empty organization scope fails closed with 403 across MFA, sudo, and profile routes
    for (const [method, path, data] of [
      ['GET', '/api/security/mfa/providers', undefined],
      ['GET', '/api/security/mfa', undefined],
      ['GET', '/api/security/profile', undefined],
      ['PUT', '/api/security/profile/password', { currentPassword: initialPassword, newPassword: rotatedPassword }],
      ['POST', '/api/security/sudo', { targetIdentifier: targetOrgA }],
    ] as const) {
      const res = await apiRequest(request, method, path, {
        token: emptyOrgLogin.token,
        ...(data ? { data } : {}),
      })
      expect(res.status(), `${method} ${path} for empty org scope must return 403`).toBe(403)
    }

    // 6. Superadmin All-Organizations (__all__) preserves null semantics (tenant-wide scope)
    const superadminAllProviders = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/mfa/providers', {
      token: superadminToken,
      selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
    })
    expect(superadminAllProviders.status()).toBe(200)
    const superadminProvidersBody = await readJsonSafe<ProvidersResponse>(superadminAllProviders)
    expect(superadminProvidersBody?.providers.map((provider) => provider.type)).toEqual(
      expect.arrayContaining(['totp', 'otp_email']),
    )

    const superadminAllProfile = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/profile', {
      token: superadminToken,
      selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE,
    })
    expect(superadminAllProfile.status()).toBe(200)

    const superadminAllSudo = await initiateSudoChallenge(request, {
      token: superadminToken,
      targetIdentifier: targetOrgB,
      cookie: `${SELECTED_ORGANIZATION_COOKIE}=${ALL_ORGANIZATIONS_COOKIE_VALUE}`,
    })
    expect(superadminAllSudo.status).toBe(200)
    expect(superadminAllSudo.body.required, 'org-B-only sudo config must not match superadmin All-Organizations scope').toBe(false)

    // 7. Sign-in MFA completion token flow succeeds even with a stale/nonexistent om_selected_org cookie
    const mfaLoginEmail = `qa-sec-030-mfa-login-${stamp}@example.test`
    mfaLoginUserId = await createUserFixture(request, superadminToken, {
      email: mfaLoginEmail,
      password: initialPassword,
      organizationId: orgAId,
      roles: [multiOrgRoleName],
    })
    registerFixturePassword(mfaLoginUserId, initialPassword)
    const preEnrollLogin = await loginViaApi(request, mfaLoginEmail, initialPassword)
    const totpEnrollment = await enrollTotp(request, preEnrollLogin.token)

    const pendingLogin = await loginViaApi(request, mfaLoginEmail, initialPassword)
    expect(pendingLogin.mfa_required).toBe(true)
    const challengeId = expectId(pendingLogin.challenge_id, 'MFA login challenge_id')
    const staleCookie = `${SELECTED_ORGANIZATION_COOKIE}=${randomUUID()}`

    const challengeLookup = await fetchJson<{ ok?: boolean; challengeId?: string }>(
      request,
      'GET',
      `/api/security/mfa/challenge?challengeId=${encodeURIComponent(challengeId)}`,
      { token: pendingLogin.token, headers: { Cookie: staleCookie } },
    )
    expect(challengeLookup.status, 'MFA challenge lookup with stale om_selected_org cookie must succeed').toBe(200)

    const challengeVerify = await fetchJson<{ ok?: boolean; token?: string }>(
      request,
      'POST',
      '/api/security/mfa/verify',
      {
        token: pendingLogin.token,
        headers: { Cookie: staleCookie },
        data: {
          challengeId,
          methodType: 'totp',
          payload: { code: generateNextTotpCode(totpEnrollment.secret) },
        },
      },
    )
    expect(challengeVerify.status, 'MFA verify with stale om_selected_org cookie must complete sign-in').toBe(200)
    expect(challengeVerify.body.ok).toBe(true)
    expect(typeof challengeVerify.body.token).toBe('string')
  } finally {
    const userIds = [multiOrgUserId, orgBOnlyUserId, emptyOrgUserId, mfaLoginUserId].filter((id): id is string => Boolean(id))
    await withClient(async (client) => {
      if (userIds.length > 0) {
        await client.query('delete from sudo_sessions where user_id = any($1::uuid[])', [userIds])
        await client.query('delete from mfa_challenges where user_id = any($1::uuid[])', [userIds])
        await client.query('delete from mfa_recovery_codes where user_id = any($1::uuid[])', [userIds])
        await client.query('delete from user_mfa_methods where user_id = any($1::uuid[])', [userIds])
      }
      if (createdPolicyIds.length > 0) {
        await client.query('delete from mfa_enforcement_policies where id = any($1::uuid[])', [createdPolicyIds])
      }
    }).catch(() => undefined)
    await deleteSudoFixtures({
      configIds: createdSudoConfigIds,
      sessionIds: createdSudoSessionIds,
    }).catch(() => undefined)
    for (const userId of userIds) {
      clearFixtureCredentials(userId)
      await deleteUserIfExists(request, superadminToken, userId)
    }
    await deleteRoleIfExists(request, superadminToken, multiOrgRoleId)
    await deleteRoleIfExists(request, superadminToken, orgBOnlyRoleId)
    await deleteRoleIfExists(request, superadminToken, emptyOrgRoleId)
    await deleteOrganizationIfExists(request, superadminToken, orgAId)
    await deleteOrganizationIfExists(request, superadminToken, orgBId)
    await deleteOrganizationIfExists(request, superadminToken, orgCId)
  }
})
