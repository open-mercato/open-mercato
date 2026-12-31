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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { clearFixtureCredentials, fetchJson, loginViaApi } from './helpers/securityFixtures'
import { createSudoTestContext, deleteSudoFixtures, initiateSudoChallenge, verifySudoChallenge } from './helpers/sudoFixtures'

type SudoConfigListItem = {
  id: string
  tenantId: string | null
  tenantName: string | null
  organizationId: string | null
  organizationName: string | null
  targetIdentifier: string
  updatedAt: string
}

async function createTenantFixture(request: APIRequestContext, superadminToken: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name },
  })
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'tenant fixture id')
}

async function deleteTenantIfExists(
  request: APIRequestContext,
  superadminToken: string | null,
  tenantId: string | null,
): Promise<void> {
  if (!superadminToken || !tenantId) return
  await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
    token: superadminToken,
  }).catch(() => undefined)
}

async function obtainPasswordSudoToken(
  request: APIRequestContext,
  token: string,
  password: string,
  targetIdentifier: string,
  createdSessionIds: string[],
): Promise<string> {
  const initiated = await initiateSudoChallenge(request, { token, targetIdentifier })
  expect(initiated.status, `sudo challenge init for ${targetIdentifier}`).toBe(200)
  expect(initiated.body.required).toBe(true)
  expect(initiated.body.method).toBe('password')
  const sessionId = expectId(initiated.body.sessionId, 'sudo sessionId')
  createdSessionIds.push(sessionId)
  const verified = await verifySudoChallenge(request, {
    token,
    sessionId,
    targetIdentifier,
    password,
  })
  expect(verified.status, `sudo verify for ${targetIdentifier}`).toBe(200)
  return expectId(verified.body.sudoToken, 'sudo token')
}

test('TC-SEC-028: sudo config create/update reject foreign-tenant organizations and list scopes organization names by tenant (#14667)', async ({ request }) => {
  test.slow()
  const superadminCtx = await createSudoTestContext(request)
  const superadminToken = superadminCtx.token
  const { tenantId: ownTenantId } = getTokenContext(superadminToken)
  const stamp = randomUUID()
  const password = `Qa1!${stamp}`

  const ownOrgAName = `qa-sec-14667-own-a-${stamp}`
  const ownOrgBName = `qa-sec-14667-own-b-${stamp}`
  const deletedOwnOrgName = `qa-sec-14667-deleted-own-${stamp}`
  const foreignOrgName = `qa-sec-14667-secret-foreign-org-${stamp}`

  let ownOrgAId: string | null = null
  let ownOrgBId: string | null = null
  let deletedOwnOrgId: string | null = null
  let foreignTenantId: string | null = null
  let foreignOrgId: string | null = null
  let unrestrictedRoleId: string | null = null
  let tenantAdminUserId: string | null = null
  const createdSudoConfigIds: string[] = []
  const createdSudoSessionIds: string[] = []

  try {
    ownOrgAId = await createOrganizationFixture(request, superadminToken, { name: ownOrgAName, tenantId: ownTenantId })
    ownOrgBId = await createOrganizationFixture(request, superadminToken, { name: ownOrgBName, tenantId: ownTenantId })
    deletedOwnOrgId = await createOrganizationFixture(request, superadminToken, { name: deletedOwnOrgName, tenantId: ownTenantId })
    await deleteOrganizationIfExists(request, superadminToken, deletedOwnOrgId)
    foreignTenantId = await createTenantFixture(request, superadminToken, `qa-sec-14667-foreign-tenant-${stamp}`)
    foreignOrgId = await createOrganizationFixture(request, superadminToken, { name: foreignOrgName, tenantId: foreignTenantId })

    const unrestrictedRoleName = `qa-sec-14667-sudo-all-${stamp}`
    unrestrictedRoleId = await createRoleFixture(request, superadminToken, {
      name: unrestrictedRoleName,
      tenantId: ownTenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedRoleId,
      features: ['security.sudo.view', 'security.sudo.manage'],
      organizations: null,
    })

    const tenantAdminEmail = `qa-sec-14667-admin-${stamp}@example.com`
    tenantAdminUserId = await createUserFixture(request, superadminToken, {
      email: tenantAdminEmail,
      password,
      organizationId: ownOrgAId,
      roles: [unrestrictedRoleName],
    })
    const adminSession = await loginViaApi(request, tenantAdminEmail, password)

    // 1. Create with a foreign tenant's organization id returns 404 and persists nothing.
    const foreignTarget = `qa.issue14667.foreign.${stamp}`
    const sudoToken1 = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const foreignCreate = await fetchJson<{ id?: string; error?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: adminSession.token,
      headers: { 'x-sudo-token': sudoToken1 },
      data: {
        tenantId: ownTenantId,
        organizationId: foreignOrgId,
        targetIdentifier: foreignTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(foreignCreate.status, 'creating a sudo rule with another tenant organization must return 404').toBe(404)
    expect(foreignCreate.body.id).toBeUndefined()

    const storedForeignRows = await withClient(async (client) => {
      const res = await client.query<{ id: string }>(
        'select id from sudo_challenge_configs where target_identifier = $1 and deleted_at is null',
        [foreignTarget],
      )
      return res.rows
    })
    expect(storedForeignRows, 'no sudo config row should be stored for a foreign organization').toHaveLength(0)

    // 2. Create with a nonexistent random organization id or soft-deleted own organization also returns 404 (no existence oracle).
    const nonexistentTarget = `qa.issue14667.missing.${stamp}`
    const sudoToken2 = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const missingCreate = await fetchJson<{ id?: string; error?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: adminSession.token,
      headers: { 'x-sudo-token': sudoToken2 },
      data: {
        tenantId: ownTenantId,
        organizationId: randomUUID(),
        targetIdentifier: nonexistentTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(missingCreate.status, 'creating a sudo rule with a nonexistent organization must return 404').toBe(404)
    expect(missingCreate.body.error).toBe(foreignCreate.body.error)

    const sudoTokenDeleted = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const deletedOrgCreate = await fetchJson<{ id?: string; error?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: adminSession.token,
      headers: { 'x-sudo-token': sudoTokenDeleted },
      data: {
        tenantId: ownTenantId,
        organizationId: deletedOwnOrgId,
        targetIdentifier: `qa.issue14667.deleted.${stamp}`,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(deletedOrgCreate.status, 'creating a sudo rule with a soft-deleted own organization must return 404').toBe(404)

    // 3. Control: create for an organization of the own tenant returns 201 and resolves its real name in the list.
    const ownTarget = `qa.issue14667.own.${stamp}`
    const sudoToken3 = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const ownCreate = await fetchJson<{ id?: string }>(request, 'POST', '/api/security/sudo/configs', {
      token: adminSession.token,
      headers: { 'x-sudo-token': sudoToken3 },
      data: {
        tenantId: ownTenantId,
        organizationId: ownOrgAId,
        targetIdentifier: ownTarget,
        isEnabled: true,
        ttlSeconds: 300,
        challengeMethod: 'password',
      },
    })
    expect(ownCreate.status, 'creating a sudo rule for an own-tenant organization should return 201').toBe(201)
    const ownConfigId = expectId(ownCreate.body.id, 'own sudo config id')
    createdSudoConfigIds.push(ownConfigId)

    const ownDetailBefore = await fetchJson<SudoConfigListItem>(
      request,
      'GET',
      `/api/security/sudo/configs/${ownConfigId}`,
      { token: adminSession.token },
    )
    expect(ownDetailBefore.status).toBe(200)
    expect(ownDetailBefore.body.organizationId).toBe(ownOrgAId)

    const listAfterOwnCreate = await fetchJson<{ items: SudoConfigListItem[] }>(
      request,
      'GET',
      '/api/security/sudo/configs',
      { token: adminSession.token },
    )
    expect(listAfterOwnCreate.status).toBe(200)
    const ownListEntry = listAfterOwnCreate.body.items.find((item) => item.id === ownConfigId)
    expect(ownListEntry?.organizationName).toBe(ownOrgAName)
    expect(JSON.stringify(listAfterOwnCreate.body)).not.toContain(foreignOrgName)

    // 4. Update existing own-tenant rule to foreign or soft-deleted organization id returns 404 and leaves the row unchanged.
    const sudoToken4 = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const foreignUpdate = await fetchJson<{ error?: string }>(
      request,
      'PUT',
      `/api/security/sudo/configs/${ownConfigId}`,
      {
        token: adminSession.token,
        headers: {
          'x-sudo-token': sudoToken4,
          [OPTIMISTIC_LOCK_HEADER_NAME]: ownDetailBefore.body.updatedAt,
        },
        data: { organizationId: foreignOrgId },
      },
    )
    expect(foreignUpdate.status, 'updating a sudo rule to another tenant organization must return 404').toBe(404)

    const sudoTokenDeletedUpdate = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const deletedOrgUpdate = await fetchJson<{ error?: string }>(
      request,
      'PUT',
      `/api/security/sudo/configs/${ownConfigId}`,
      {
        token: adminSession.token,
        headers: {
          'x-sudo-token': sudoTokenDeletedUpdate,
          [OPTIMISTIC_LOCK_HEADER_NAME]: ownDetailBefore.body.updatedAt,
        },
        data: { organizationId: deletedOwnOrgId },
      },
    )
    expect(deletedOrgUpdate.status, 'updating a sudo rule to a soft-deleted own organization must return 404').toBe(404)

    const ownDetailAfterRejectedUpdate = await fetchJson<SudoConfigListItem>(
      request,
      'GET',
      `/api/security/sudo/configs/${ownConfigId}`,
      { token: adminSession.token },
    )
    expect(ownDetailAfterRejectedUpdate.status).toBe(200)
    expect(ownDetailAfterRejectedUpdate.body.organizationId).toBe(ownOrgAId)
    expect(ownDetailAfterRejectedUpdate.body.updatedAt).toBe(ownDetailBefore.body.updatedAt)

    // 5. Control: update existing own-tenant rule to another active organization in the own tenant returns 200.
    const sudoToken5 = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const ownUpdate = await fetchJson<{ ok?: boolean; updatedAt?: string }>(
      request,
      'PUT',
      `/api/security/sudo/configs/${ownConfigId}`,
      {
        token: adminSession.token,
        headers: {
          'x-sudo-token': sudoToken5,
          [OPTIMISTIC_LOCK_HEADER_NAME]: ownDetailBefore.body.updatedAt,
        },
        data: { organizationId: ownOrgBId },
      },
    )
    expect(ownUpdate.status, 'updating a sudo rule to another own-tenant organization should return 200').toBe(200)
    const updatedVersionAfterOwnUpdate = expectId(ownUpdate.body.updatedAt, 'updatedAt after own-org update')

    const listAfterOwnUpdate = await fetchJson<{ items: SudoConfigListItem[] }>(
      request,
      'GET',
      '/api/security/sudo/configs',
      { token: adminSession.token },
    )
    expect(listAfterOwnUpdate.status).toBe(200)
    expect(listAfterOwnUpdate.body.items.find((item) => item.id === ownConfigId)?.organizationName).toBe(ownOrgBName)

    // 6. Superadmin platform branch: cannot create cross-tenant (ownTenantId, foreignOrgId) pair or change tenantId leaving an org from the old tenant.
    const superadminSudoCreate = await obtainPasswordSudoToken(
      request,
      superadminToken,
      superadminCtx.password,
      'security.sudo.manage',
      createdSudoSessionIds,
    )
    const superadminForeignCreate = await fetchJson<{ id?: string; error?: string }>(
      request,
      'POST',
      '/api/security/sudo/configs',
      {
        token: superadminToken,
        headers: { 'x-sudo-token': superadminSudoCreate },
        data: {
          tenantId: ownTenantId,
          organizationId: foreignOrgId,
          targetIdentifier: `qa.issue14667.superadmin.${stamp}`,
          isEnabled: true,
          ttlSeconds: 300,
          challengeMethod: 'password',
        },
      },
    )
    expect(superadminForeignCreate.status, 'superadmin must not create a mismatched tenant/organization pair').toBe(404)

    const superadminSudoUpdate = await obtainPasswordSudoToken(
      request,
      superadminToken,
      superadminCtx.password,
      'security.sudo.manage',
      createdSudoSessionIds,
    )
    const superadminPartialTenantMove = await fetchJson<{ error?: string }>(
      request,
      'PUT',
      `/api/security/sudo/configs/${ownConfigId}`,
      {
        token: superadminToken,
        headers: {
          'x-sudo-token': superadminSudoUpdate,
          [OPTIMISTIC_LOCK_HEADER_NAME]: updatedVersionAfterOwnUpdate,
        },
        data: { tenantId: foreignTenantId },
      },
    )
    expect(
      superadminPartialTenantMove.status,
      'superadmin changing tenantId while leaving previous tenant organizationId must return 404',
    ).toBe(404)

    // 7. Listing defense-in-depth: even if a legacy pre-fix row pairs ownTenantId with foreignOrgId,
    //    GET /api/security/sudo/configs never resolves the foreign organization's name.
    const legacyConfigId = randomUUID()
    createdSudoConfigIds.push(legacyConfigId)
    await withClient(async (client) => {
      await client.query(
        `insert into sudo_challenge_configs (
           id, tenant_id, organization_id, label, target_identifier, is_enabled,
           is_developer_default, ttl_seconds, challenge_method, configured_by,
           created_at, updated_at
         ) values ($1, $2, $3, $4, $5, true, false, 300, 'password', $6, now(), now())`,
        [
          legacyConfigId,
          ownTenantId,
          foreignOrgId,
          `Legacy cross-tenant fixture ${stamp}`,
          `qa.issue14667.legacy.${stamp}`,
          tenantAdminUserId,
        ],
      )
    })

    const listWithLegacy = await fetchJson<{ items: SudoConfigListItem[] }>(
      request,
      'GET',
      '/api/security/sudo/configs',
      { token: adminSession.token },
    )
    expect(listWithLegacy.status).toBe(200)
    const legacyItem = listWithLegacy.body.items.find((item) => item.id === legacyConfigId)
    expect(legacyItem).toBeTruthy()
    expect(legacyItem?.organizationId).toBe(foreignOrgId)
    expect(legacyItem?.organizationName).toBe(foreignOrgId)
    expect(JSON.stringify(listWithLegacy.body)).not.toContain(foreignOrgName)

    // Tenant admin can still delete the legacy row to remediate it.
    const sudoToken6 = await obtainPasswordSudoToken(request, adminSession.token, password, 'security.sudo.manage', createdSudoSessionIds)
    const deleteLegacy = await fetchJson<{ ok?: boolean }>(
      request,
      'DELETE',
      `/api/security/sudo/configs/${legacyConfigId}`,
      {
        token: adminSession.token,
        headers: {
          'x-sudo-token': sudoToken6,
          [OPTIMISTIC_LOCK_HEADER_NAME]: legacyItem!.updatedAt,
        },
      },
    )
    expect(deleteLegacy.status, 'tenant admin should still be able to delete a legacy mis-scoped rule').toBe(200)
  } finally {
    if (createdSudoConfigIds.length > 0 || createdSudoSessionIds.length > 0) {
      await deleteSudoFixtures({
        configIds: createdSudoConfigIds,
        sessionIds: createdSudoSessionIds,
      }).catch(() => undefined)
    }
    if (tenantAdminUserId) {
      clearFixtureCredentials(tenantAdminUserId)
    }
    await deleteUserIfExists(request, superadminToken, tenantAdminUserId)
    await deleteRoleIfExists(request, superadminToken, unrestrictedRoleId)
    await deleteOrganizationIfExists(request, superadminToken, ownOrgAId)
    await deleteOrganizationIfExists(request, superadminToken, ownOrgBId)
    await deleteOrganizationIfExists(request, superadminToken, deletedOwnOrgId)
    await deleteOrganizationIfExists(request, superadminToken, foreignOrgId)
    await deleteTenantIfExists(request, superadminToken, foreignTenantId)
  }
})
