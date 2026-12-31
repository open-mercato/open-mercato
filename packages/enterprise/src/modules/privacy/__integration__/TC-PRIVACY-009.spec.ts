import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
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
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { readRetentionDays } from '@open-mercato/shared/lib/retention/windows'
import { runPrivacyOperationStatusCli, runPrivacyRetentionCli } from '../cli'
import {
  PRIVACY_DATA_RETENTION_SCHEDULE_ID,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
} from '../lib/constants'
import type { PrivacyRetentionRunnerService } from '../lib/retentionRunnerService'
import { Migration20261214120000_privacy_governance_operations } from '../migrations/Migration20261214120000_privacy_governance_operations'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'audit_logs', 'auth', 'directory', 'api_keys', 'configs', 'scheduler'],
}

test.describe.configure({ timeout: 90_000 })

type RetentionClassItem = {
  classId: string
  settingKey: string
  days: number | null
  installationDefaultDays?: number | null
  moduleId: string
  minDays: number
  recommendedDays: number | null
  labelKey: string | null
}

type RetentionSettingsBody = {
  classes: RetentionClassItem[]
  updatedAt: string | null
}

const ACTION_LOG_SETTING_KEY = 'audit_logs.retention.actionLogDays'

async function createIsolatedTenantFixture(
  request: APIRequestContext,
  superToken: string,
  cleanup: Array<() => Promise<unknown>>,
  orgCount: 1 | 2 = 2,
): Promise<{ tenantId: string; orgIds: string[] }> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const createdTenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superToken,
    data: { name: `QA Privacy Retention ${suffix}` },
  })
  expect(createdTenant.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(createdTenant))?.id, 'tenant id')

  cleanup.unshift(async () => {
    await withClient(async (client) => {
      await client.query('delete from privacy_governance_operations where tenant_id = $1', [tenantId])
      await client.query('delete from privacy_governance_plans where tenant_id = $1', [tenantId])
      await client.query('delete from action_logs where tenant_id = $1', [tenantId])
      await client.query('delete from module_configs where tenant_id = $1', [tenantId])
    }).catch(() => undefined)
    await deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', tenantId)
  })

  const orgIds: string[] = []
  for (let idx = 1; idx <= orgCount; idx += 1) {
    const orgId = await createOrganizationFixture(request, superToken, {
      name: `QA Privacy Org ${idx} ${suffix}`,
      tenantId,
    })
    cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, orgId))
    orgIds.push(orgId)
  }

  return { tenantId, orgIds }
}

async function createTenantUserWithRole(
  request: APIRequestContext,
  superToken: string,
  input: {
    tenantId: string
    organizationId: string
    features: string[]
    roleOrganizations: string[] | null
  },
  cleanup: Array<() => Promise<unknown>>,
): Promise<{ token: string; email: string; password: string; roleId: string; userId: string }> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
  const roleId = await createRoleFixture(request, superToken, {
    name: `qa_privacy_ret_${suffix}`,
    tenantId: input.tenantId,
  })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  await setRoleAclFeatures(request, superToken, {
    roleId,
    features: input.features,
    organizations: input.roleOrganizations,
  })

  const email = `qa-privacy-ret-${suffix}@example.com`
  const password = `Aa1!${randomUUID()}`
  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: input.organizationId,
    roles: [roleId],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))

  const token = await getAuthToken(request, email, password)
  return { token, email, password, roleId, userId }
}

test('TC-PRIVACY-009: retention settings round-trip, unset, and action-log 90-day floor', async ({ request }) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenant = await createIsolatedTenantFixture(request, superToken, cleanup, 2)
    const admin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenant.tenantId,
        organizationId: tenant.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    const initialRes = await apiRequest(request, 'GET', '/api/privacy/settings', { token: admin.token })
    expect(initialRes.status()).toBe(200)
    expect(initialRes.headers()['cache-control']).toContain('no-store')
    const initialBody = (await initialRes.json()) as RetentionSettingsBody
    expect(initialBody.updatedAt).toBeNull()
    const actionLogClass = initialBody.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)
    const expectedInstallationDefaultDays = readRetentionDays('OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS', 365)
    expect(actionLogClass).toMatchObject({
      classId: 'audit_logs.action_logs',
      settingKey: ACTION_LOG_SETTING_KEY,
      days: null,
      installationDefaultDays: expectedInstallationDefaultDays,
      minDays: 90,
      recommendedDays: 365,
      labelKey: 'audit_logs.privacy.classes.action_logs',
    })

    // Action-log 90-day floor rejects positive values below 90 and negative numbers without mutating stored settings
    for (const invalidDays of [89, 1, -1]) {
      const floorRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
        token: admin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
        data: { days: { [ACTION_LOG_SETTING_KEY]: invalidDays } },
      })
      expect(floorRes.status()).toBe(422)
      const floorBody = await readJsonSafe<{ code?: string; fieldErrors?: Record<string, string[]> }>(floorRes)
      expect(floorBody?.code).toBe('validation_failed')
      expect(floorBody?.fieldErrors?.[ACTION_LOG_SETTING_KEY]?.length).toBeGreaterThan(0)
    }

    // Unknown setting key is rejected with 422
    const unknownRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { 'unknown.retention.days': 30 } },
    })
    expect(unknownRes.status()).toBe(422)

    // Still unset after rejected attempts
    const afterReject = (await (await apiRequest(request, 'GET', '/api/privacy/settings', { token: admin.token })).json()) as RetentionSettingsBody
    expect(afterReject.updatedAt).toBeNull()
    expect(afterReject.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBeNull()

    // Exact 90-day floor boundary succeeds on first save with version-zero lock
    const extraClass = initialBody.classes.find((c) => c.settingKey !== ACTION_LOG_SETTING_KEY)
    const firstPayload: Record<string, number | null> = { [ACTION_LOG_SETTING_KEY]: 90 }
    if (extraClass) firstPayload[extraClass.settingKey] = 365

    const firstSaveRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: firstPayload },
    })
    expect(firstSaveRes.status()).toBe(200)
    const firstSaved = (await firstSaveRes.json()) as RetentionSettingsBody
    expect(firstSaved.updatedAt).toBeTruthy()
    expect(firstSaved.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBe(90)
    if (extraClass) {
      expect(firstSaved.classes.find((c) => c.settingKey === extraClass.settingKey)?.days).toBe(365)
    }

    // Verify per-tenant storage in module_configs
    const dbRows = await withClient((client) =>
      client.query<{ module_id: string; name: string; value_json: unknown; organization_id: string | null }>(
        `select module_id, name, value_json, organization_id
         from module_configs
         where tenant_id = $1 and module_id = 'audit_logs' and name = 'retention.actionLogDays'`,
        [tenant.tenantId],
      ),
    )
    expect(dbRows.rows).toHaveLength(1)
    expect(dbRows.rows[0].value_json).toBe(90)
    expect(dbRows.rows[0].organization_id).toBeNull()

    // Update to 365, set explicit per-tenant opt-off (0), then unset to null (inherit)
    const updateRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: firstSaved.updatedAt! },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 365 } },
    })
    expect(updateRes.status()).toBe(200)
    const updated = (await updateRes.json()) as RetentionSettingsBody
    expect(updated.updatedAt).not.toBe(firstSaved.updatedAt)
    expect(updated.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBe(365)

    const optOffRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: updated.updatedAt! },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 0 } },
    })
    expect(optOffRes.status()).toBe(200)
    const optOffBody = (await optOffRes.json()) as RetentionSettingsBody
    expect(optOffBody.updatedAt).not.toBe(updated.updatedAt)
    expect(optOffBody.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBe(0)

    const optOffDbRows = await withClient((client) =>
      client.query<{ value_json: unknown }>(
        `select value_json
         from module_configs
         where tenant_id = $1 and module_id = 'audit_logs' and name = 'retention.actionLogDays'`,
        [tenant.tenantId],
      ),
    )
    expect(optOffDbRows.rows).toHaveLength(1)
    expect(optOffDbRows.rows[0].value_json).toBe(0)

    const unsetRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: optOffBody.updatedAt! },
      data: { days: { [ACTION_LOG_SETTING_KEY]: null } },
    })
    expect(unsetRes.status()).toBe(200)
    const unsetBody = (await unsetRes.json()) as RetentionSettingsBody
    expect(unsetBody.updatedAt).not.toBe(optOffBody.updatedAt)
    expect(unsetBody.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBeNull()

    const reloaded = (await (await apiRequest(request, 'GET', '/api/privacy/settings', { token: admin.token })).json()) as RetentionSettingsBody
    expect(reloaded.updatedAt).toBe(unsetBody.updatedAt)
    expect(reloaded.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBeNull()
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-009: stale-write and concurrent write optimistic concurrency conflicts', async ({ request }) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenant = await createIsolatedTenantFixture(request, superToken, cleanup, 1)
    const admin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenant.tenantId,
        organizationId: tenant.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // Two concurrent first saves both sending version-zero: exactly one wins, one gets 409
    const [firstA, firstB] = await Promise.all([
      apiRequest(request, 'PUT', '/api/privacy/settings', {
        token: admin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
        data: { days: { [ACTION_LOG_SETTING_KEY]: 120 } },
      }),
      apiRequest(request, 'PUT', '/api/privacy/settings', {
        token: admin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
        data: { days: { [ACTION_LOG_SETTING_KEY]: 240 } },
      }),
    ])
    expect([firstA.status(), firstB.status()].sort((a, b) => a - b)).toEqual([200, 409])
    const winnerRes = firstA.status() === 200 ? firstA : firstB
    const loserRes = firstA.status() === 409 ? firstA : firstB
    const winnerBody = (await winnerRes.json()) as RetentionSettingsBody
    const loserBody = await readJsonSafe<{
      code?: string
      currentUpdatedAt?: string
      expectedUpdatedAt?: string
    }>(loserRes)
    expect(loserBody).toMatchObject({
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      currentUpdatedAt: winnerBody.updatedAt,
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })

    // Advance version, then submit a stale write using the previous version
    const v1 = winnerBody.updatedAt!
    const nextRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: v1 },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 365 } },
    })
    expect(nextRes.status()).toBe(200)
    const v2Body = (await nextRes.json()) as RetentionSettingsBody
    const v2 = v2Body.updatedAt!
    expect(v2).not.toBe(v1)

    const staleRes = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: admin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: v1 },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 180 } },
    })
    expect(staleRes.status()).toBe(409)
    expect(await readJsonSafe(staleRes)).toMatchObject({
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      currentUpdatedAt: v2,
      expectedUpdatedAt: v1,
    })

    // Two concurrent updates at v2: exactly one wins, one gets 409
    const [raceA, raceB] = await Promise.all([
      apiRequest(request, 'PUT', '/api/privacy/settings', {
        token: admin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: v2 },
        data: { days: { [ACTION_LOG_SETTING_KEY]: 400 } },
      }),
      apiRequest(request, 'PUT', '/api/privacy/settings', {
        token: admin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: v2 },
        data: { days: { [ACTION_LOG_SETTING_KEY]: 500 } },
      }),
    ])
    expect([raceA.status(), raceB.status()].sort((a, b) => a - b)).toEqual([200, 409])
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-009: no feature, organization-only role, organization-scoped token, and cross-tenant scope', async ({ request }) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const defaultScope = getTokenScope(superToken)
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenantA = await createIsolatedTenantFixture(request, superToken, cleanup, 2)
    const tenantB = await createIsolatedTenantFixture(request, superToken, cleanup, 1)

    // User with request features but NO privacy.retention.manage
    const noFeatureUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgIds[0],
        features: ['privacy.requests.view', 'privacy.requests.execute'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // User with privacy.retention.manage restricted to only one organization
    const orgOnlyUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: [tenantA.orgIds[0]],
      },
      cleanup,
    )

    // Tenant-wide users in Tenant A and Tenant B
    const tenantAAdmin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )
    const tenantBAdmin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantB.tenantId,
        organizationId: tenantB.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // Organization-scoped API key (even with a role granting privacy.retention.manage)
    const apiKeyRoleId = await createRoleFixture(request, superToken, {
      name: `qa_privacy_ret_key_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      tenantId: defaultScope.tenantId,
    })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, apiKeyRoleId))
    await setRoleAclFeatures(request, superToken, {
      roleId: apiKeyRoleId,
      features: ['privacy.retention.manage'],
      organizations: null,
    })
    const createdKeyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
      token: superToken,
      data: {
        name: `QA Privacy Org Key ${randomUUID().slice(0, 8)}`,
        organizationId: defaultScope.organizationId,
        roles: [apiKeyRoleId],
      },
    })
    expect(createdKeyRes.status()).toBe(201)
    const createdKey = (await createdKeyRes.json()) as { id: string; secret: string }
    cleanup.unshift(() =>
      apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(createdKey.id)}`, {
        token: superToken,
      }),
    )

    // 1. Missing feature -> 403 on GET and PUT
    expect((await apiRequest(request, 'GET', '/api/privacy/settings', { token: noFeatureUser.token })).status()).toBe(403)
    expect(
      (
        await apiRequest(request, 'PUT', '/api/privacy/settings', {
          token: noFeatureUser.token,
          data: { days: { [ACTION_LOG_SETTING_KEY]: 180 } },
        })
      ).status(),
    ).toBe(403)

    // 2. Organization-only role -> 403 on GET and PUT
    expect((await apiRequest(request, 'GET', '/api/privacy/settings', { token: orgOnlyUser.token })).status()).toBe(403)
    expect(
      (
        await apiRequest(request, 'PUT', '/api/privacy/settings', {
          token: orgOnlyUser.token,
          data: { days: { [ACTION_LOG_SETTING_KEY]: 180 } },
        })
      ).status(),
    ).toBe(403)

    // 3. Organization-scoped API key -> 403 on GET and PUT
    await withCredentialIsolatedRequest(async (keyRequest) => {
      const orgKeyGet = await retryApiKeyVerification(() =>
        keyRequest.get('/api/privacy/settings', {
          headers: { 'x-api-key': createdKey.secret },
        }),
      )
      expect(orgKeyGet.status()).toBe(403)
      const orgKeyPut = await retryApiKeyVerification(() =>
        keyRequest.put('/api/privacy/settings', {
          headers: { 'x-api-key': createdKey.secret, 'content-type': 'application/json' },
          data: { days: { [ACTION_LOG_SETTING_KEY]: 180 } },
        }),
      )
      expect(orgKeyPut.status()).toBe(403)
    })

    // 4. Cross-tenant isolation and explicit cross-tenant refusal
    const saveA = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: tenantAAdmin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 180 } },
    })
    expect(saveA.status()).toBe(200)

    // Tenant A admin cannot read or write Tenant B by query or body tenantId
    expect(
      (
        await apiRequest(request, 'GET', `/api/privacy/settings?tenantId=${encodeURIComponent(tenantB.tenantId)}`, {
          token: tenantAAdmin.token,
        })
      ).status(),
    ).toBe(403)
    expect(
      (
        await apiRequest(request, 'PUT', '/api/privacy/settings', {
          token: tenantAAdmin.token,
          data: { tenantId: tenantB.tenantId, days: { [ACTION_LOG_SETTING_KEY]: 120 } },
        })
      ).status(),
    ).toBe(403)

    // Tenant B admin sees unset settings (isolated from Tenant A)
    const getB = await apiRequest(request, 'GET', '/api/privacy/settings', { token: tenantBAdmin.token })
    expect(getB.status()).toBe(200)
    const bodyB = (await getB.json()) as RetentionSettingsBody
    expect(bodyB.updatedAt).toBeNull()
    expect(bodyB.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBeNull()

    // Saving in Tenant B does not alter Tenant A
    const saveB = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: tenantBAdmin.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 365 } },
    })
    expect(saveB.status()).toBe(200)

    const verifyA = (await (await apiRequest(request, 'GET', '/api/privacy/settings', { token: tenantAAdmin.token })).json()) as RetentionSettingsBody
    expect(verifyA.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBe(180)
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-009: /backend/privacy settings UI enforces 90-day floor, sends optimistic lock header, and guards org-only users', async ({
  page,
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  const consoleErrors: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => consoleErrors.push(String(err)))
  let settingsPutCount = 0
  page.on('request', (req) => {
    if (req.method() === 'PUT' && req.url().includes('/api/privacy/settings')) settingsPutCount += 1
  })

  try {
    const tenant = await createIsolatedTenantFixture(request, superToken, cleanup, 2)
    const admin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenant.tenantId,
        organizationId: tenant.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )
    const orgOnlyUser = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenant.tenantId,
        organizationId: tenant.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: [tenant.orgIds[0]],
      },
      cleanup,
    )

    await acknowledgeGlobalNotices(page)
    await setAuthSessionCookies(page, admin.token)
    await page.goto('/backend/privacy')

    await expect(page.getByRole('heading', { level: 1, name: /Data retention/i })).toBeVisible()
    const actionLogInput = page.getByLabel(/Action logs \(days\)/i)
    await expect(actionLogInput).toBeVisible()
    const expectedInstallationDefaultDays = readRetentionDays('OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS', 365)
    if (expectedInstallationDefaultDays !== null) {
      await expect(actionLogInput).toHaveAttribute(
        'placeholder',
        new RegExp(`Inherited from installation default \\(${expectedInstallationDefaultDays} days\\)`, 'i'),
      )
    }

    // 1. Entering < 90 (1..89) shows inline validation error without mutating the server
    const saveButton = page.locator('#privacy-retention-settings').getByRole('button', { name: /Save retention settings/i })
    await actionLogInput.fill('89')
    await saveButton.click()
    await expect(page.getByText(/must be at least 90 days/i).first()).toBeVisible()
    expect(settingsPutCount).toBe(0)

    // 2. Entering 365 sends PUT with version-zero optimistic-lock header and persists
    await actionLogInput.fill('365')
    const firstPutPromise = page.waitForResponse(
      (res) => res.url().includes('/api/privacy/settings') && res.request().method() === 'PUT',
    )
    await saveButton.click()
    const firstPut = await firstPutPromise
    expect(firstPut.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
    expect(firstPut.status()).toBe(200)
    const firstSaved = (await firstPut.json()) as RetentionSettingsBody
    expect(firstSaved.updatedAt).toBeTruthy()
    expect(settingsPutCount).toBe(1)

    // 3. Reloading reflects persisted 365 days; entering 0 persists explicit opt-off; clearing unsets to inherit
    await page.reload()
    await expect(page.getByLabel(/Action logs \(days\)/i)).toHaveValue('365')

    await page.getByLabel(/Action logs \(days\)/i).fill('0')
    const optOffPutPromise = page.waitForResponse(
      (res) => res.url().includes('/api/privacy/settings') && res.request().method() === 'PUT',
    )
    await page.locator('#privacy-retention-settings').getByRole('button', { name: /Save retention settings/i }).click()
    const optOffPut = await optOffPutPromise
    expect(optOffPut.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(firstSaved.updatedAt)
    expect(optOffPut.status()).toBe(200)
    const optOffSaved = (await optOffPut.json()) as RetentionSettingsBody
    expect(optOffSaved.classes.find((c) => c.settingKey === ACTION_LOG_SETTING_KEY)?.days).toBe(0)

    await page.reload()
    await expect(page.getByLabel(/Action logs \(days\)/i)).toHaveValue('0')

    await page.getByLabel(/Action logs \(days\)/i).fill('')
    const unsetPutPromise = page.waitForResponse(
      (res) => res.url().includes('/api/privacy/settings') && res.request().method() === 'PUT',
    )
    await page.locator('#privacy-retention-settings').getByRole('button', { name: /Save retention settings/i }).click()
    const unsetPut = await unsetPutPromise
    expect(unsetPut.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(optOffSaved.updatedAt)
    expect(unsetPut.status()).toBe(200)
    await page.reload()
    await expect(page.getByLabel(/Action logs \(days\)/i)).toHaveValue('')

    // 4. Organization-only user sees scope denial warning and no settings form
    await setAuthSessionCookies(page, orgOnlyUser.token)
    await page.goto('/backend/privacy')
    await expect(page.getByTestId('privacy-retention-unauthorized')).toBeVisible()
    await expect(page.getByLabel(/Action logs \(days\)/i)).toHaveCount(0)

    expect(consoleErrors).toEqual([])
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

async function withContainer<T>(run: (container: AwilixContainer) => Promise<T>): Promise<T> {
  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const { createRequestContainer } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/di/container')
    >('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()
    try {
      return await run(container)
    } finally {
      await container.dispose()
    }
  })
}

async function runCliJson<T = Record<string, unknown>>(
  runner: (rest: string[], deps: { stdout: (line: string) => void }) => Promise<void>,
  args: string[],
  token: string,
  baseUrl: string,
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-privacy-tc009-'))
  const tokenFile = path.join(tmpDir, 'token')
  await fs.writeFile(tokenFile, token, { encoding: 'utf8', mode: 0o600 })
  await fs.chmod(tokenFile, 0o600)
  const output: string[] = []
  try {
    await runner([...args, '--url', baseUrl, '--token-file', tokenFile], {
      stdout: (line) => output.push(line),
    })
    return JSON.parse(output.join('\n')) as T
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

test('TC-PRIVACY-009: idempotent installation schedule registration (HTTP & CLI) and tenant-operator refusal', async ({
  request,
}, testInfo) => {
  const baseUrl = process.env.BASE_URL?.trim() || testInfo.project.use.baseURL || 'http://127.0.0.1:3000'
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenant = await createIsolatedTenantFixture(request, superToken, cleanup, 1)
    // Even granting privacy.retention.schedule to a tenant-scoped role MUST NOT permit installation schedule registration
    const tenantOperator = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenant.tenantId,
        organizationId: tenant.orgIds[0],
        features: ['privacy.retention.manage', 'privacy.retention.schedule'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // 1. Tenant-scoped operator refused on HTTP PUT /api/privacy/retention/schedule
    const deniedHttp = await apiRequest(request, 'PUT', '/api/privacy/retention/schedule', {
      token: tenantOperator.token,
      data: {},
    })
    expect(deniedHttp.status()).toBe(403)

    // 2. Tenant-scoped operator refused on CLI --register-schedule
    await expect(
      runCliJson(runPrivacyRetentionCli, ['--register-schedule'], tenantOperator.token, baseUrl),
    ).rejects.toMatchObject({ status: 403 })

    // 3. Installation superadmin registers schedule idempotently via HTTP twice
    const firstReg = await apiRequest(request, 'PUT', '/api/privacy/retention/schedule', {
      token: superToken,
      data: {},
    })
    expect(firstReg.status()).toBe(200)
    expect(firstReg.headers()['cache-control']).toContain('no-store')
    const firstBody = (await firstReg.json()) as { scheduleId: string; enabled: boolean; nextRunAt: string | null }
    expect(firstBody.scheduleId).toBe(PRIVACY_DATA_RETENTION_SCHEDULE_ID)
    expect(firstBody.enabled).toBe(true)
    expect(firstBody.nextRunAt).toBeTruthy()

    const secondReg = await apiRequest(request, 'PUT', '/api/privacy/retention/schedule', {
      token: superToken,
      data: {},
    })
    expect(secondReg.status()).toBe(200)
    const secondBody = (await secondReg.json()) as { scheduleId: string; enabled: boolean; nextRunAt: string | null }
    expect(secondBody.scheduleId).toBe(firstBody.scheduleId)
    expect(secondBody.enabled).toBe(true)

    // 4. CLI --register-schedule agrees identically and remains idempotent
    const cliBody = await runCliJson<{ scheduleId: string; enabled: boolean; nextRunAt: string | null }>(
      runPrivacyRetentionCli,
      ['--register-schedule'],
      superToken,
      baseUrl,
    )
    expect(cliBody.scheduleId).toBe(PRIVACY_DATA_RETENTION_SCHEDULE_ID)
    expect(cliBody.enabled).toBe(true)
    expect(cliBody.nextRunAt).toBeTruthy()

    // 5. Exactly one system-scoped row exists in scheduled_jobs targeting privacy-retention
    const rows = await withClient((client) =>
      client.query<{ id: string; scope_type: string; target_queue: string; is_enabled: boolean }>(
        `select id, scope_type, target_queue, is_enabled from scheduled_jobs where id = $1 and deleted_at is null`,
        [PRIVACY_DATA_RETENTION_SCHEDULE_ID],
      ),
    )
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0]).toMatchObject({
      id: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
      scope_type: 'system',
      target_queue: 'privacy-retention',
      is_enabled: true,
    })
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-009: HTTP & CLI parity for preview, apply, and status, and unset periods keep records', async ({
  request,
}, testInfo) => {
  const baseUrl = process.env.BASE_URL?.trim() || testInfo.project.use.baseURL || 'http://127.0.0.1:3000'
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenant = await createIsolatedTenantFixture(request, superToken, cleanup, 2)
    const admin = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenant.tenantId,
        organizationId: tenant.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // Seed an old ordinary action_log row (180 days old) while retention settings remain unset
    const oldLogId = randomUUID()
    await withClient((client) =>
      client.query(
        `insert into action_logs (id, tenant_id, organization_id, command_id, action_label, execution_state, created_at, updated_at)
         values ($1, $2, $3, 'customers.people.update', 'Old seeded record', 'done', now() - interval '180 days', now() - interval '180 days')`,
        [oldLogId, tenant.tenantId, tenant.orgIds[0]],
      ),
    )

    // 1. HTTP preview and CLI preview agree when settings are unset
    const httpPreviewRes = await apiRequest(request, 'POST', '/api/privacy/retention/preview', {
      token: admin.token,
      data: {},
    })
    expect(httpPreviewRes.status()).toBe(200)
    expect(httpPreviewRes.headers()['cache-control']).toContain('no-store')
    const httpPreview = (await httpPreviewRes.json()) as {
      planHash: string
      planDigest: string
      tenantId: string
      expiresAt: string
      classes: Array<{ classId: string; days: number | null; status: string; deleted: number; anonymized: number }>
      totals: { deleted: number; anonymized: number; activeClasses: number; unsetClasses: number }
      canApply: boolean
    }

    const cliPreview = await runCliJson<typeof httpPreview>(
      runPrivacyRetentionCli,
      [],
      admin.token,
      baseUrl,
    )
    expect(cliPreview.tenantId).toBe(tenant.tenantId)
    expect(cliPreview.planDigest).toBe(httpPreview.planDigest)
    expect(cliPreview.totals).toEqual(httpPreview.totals)
    expect(cliPreview.totals.deleted).toBe(0)
    expect(cliPreview.totals.anonymized).toBe(0)
    expect(cliPreview.canApply).toBe(true)
    expect(cliPreview.planHash).not.toBe(httpPreview.planHash)

    // 2. Installation-wide preview by superadmin lists separate per-tenant plans; tenant operator is refused
    const instDenied = await apiRequest(request, 'POST', '/api/privacy/retention/preview', {
      token: admin.token,
      data: { scope: 'installation' },
    })
    expect(instDenied.status()).toBe(403)

    const instCliPreview = await runCliJson<{
      scope: string
      tenants: Array<{ tenantId: string; planHash: string }>
    }>(runPrivacyRetentionCli, ['--all-tenants'], superToken, baseUrl)
    expect(instCliPreview.scope).toBe('installation')
    const tenantEntry = instCliPreview.tenants.find((entry) => entry.tenantId === tenant.tenantId)
    expect(tenantEntry?.planHash).toBeTruthy()

    // 3. Apply via CLI using CLI preview token -> execute worker -> HTTP & CLI status agree identically
    const cliApply = await runCliJson<{ operationId: string; status: string }>(
      runPrivacyRetentionCli,
      ['--apply', '--plan-hash', cliPreview.planHash],
      admin.token,
      baseUrl,
    )
    expect(cliApply.operationId).toBeTruthy()
    expect(cliApply.status).toBe('queued')

    await withContainer(async (container) => {
      const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
      const outcome = await runner.executeOperation(cliApply.operationId)
      if (outcome.status !== 'completed') {
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline) {
          const check = await apiRequest(request, 'GET', `/api/privacy/operations/${cliApply.operationId}`, {
            token: admin.token,
          })
          const body = (await check.json()) as { status?: string }
          if (body.status === 'completed') break
          await new Promise((r) => setTimeout(r, 200))
        }
      }
    })

    const httpStatusRes = await apiRequest(request, 'GET', `/api/privacy/operations/${cliApply.operationId}`, {
      token: admin.token,
    })
    expect(httpStatusRes.status()).toBe(200)
    expect(httpStatusRes.headers()['cache-control']).toContain('no-store')
    const httpStatus = (await httpStatusRes.json()) as Record<string, unknown>

    const cliStatus = await runCliJson<Record<string, unknown>>(
      runPrivacyOperationStatusCli,
      [cliApply.operationId],
      admin.token,
      baseUrl,
    )
    expect(cliStatus).toEqual(httpStatus)
    expect(httpStatus).toMatchObject({
      operationId: cliApply.operationId,
      kind: 'retention',
      tenantId: tenant.tenantId,
      status: 'completed',
      triggerSource: 'manual_cli',
      unresolvedStores: [],
    })

    // 4. Unset periods kept the 180-day-old action_log intact and wrote no privacy.retention.run entry
    const remaining = await withClient((client) =>
      client.query<{ id: string }>('select id from action_logs where id = $1', [oldLogId]),
    )
    expect(remaining.rows).toHaveLength(1)

    const runLogs = await withContainer(async (container) => {
      const actionLogService = container.resolve<{
        list: (query: Record<string, unknown>) => Promise<{ items: Array<{ commandId?: string }> }>
      }>('actionLogService')
      const { items } = await actionLogService.list({
        tenantId: tenant.tenantId,
        resourceKind: 'privacy.retention_operation',
      })
      return items.filter((row) => row.commandId === 'privacy.retention.run')
    })
    expect(runLogs).toHaveLength(0)

    // 5. Scheduled sweep also skips unset tenant and preserves old records
    await withContainer(async (container) => {
      const runner = container.resolve<PrivacyRetentionRunnerService>(PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY)
      await runner.runScheduledRetention()
    })
    const stillPresent = await withClient((client) =>
      client.query<{ id: string }>('select id from action_logs where id = $1', [oldLogId]),
    )
    expect(stillPresent.rows).toHaveLength(1)
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})

test('TC-PRIVACY-009: stale preview, expired token, active conflict (409), out-of-scope hiding (404), ineligible tenant (422), and migration round-trip', async ({
  request,
}) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const tenantA = await createIsolatedTenantFixture(request, superToken, cleanup, 1)
    const tenantB = await createIsolatedTenantFixture(request, superToken, cleanup, 1)
    const tenantSoftDeleted = await createIsolatedTenantFixture(request, superToken, cleanup, 1)

    const adminA1 = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )
    const adminA2 = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )
    const adminB = await createTenantUserWithRole(
      request,
      superToken,
      {
        tenantId: tenantB.tenantId,
        organizationId: tenantB.orgIds[0],
        features: ['privacy.retention.manage'],
        roleOrganizations: null,
      },
      cleanup,
    )

    // 1. Stale preview (settings changed between preview and apply) -> 409 plan_mismatch
    const preview1 = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/preview', { token: adminA1.token, data: {} })
    ).json()) as { planHash: string }
    const settingsUpdate = await apiRequest(request, 'PUT', '/api/privacy/settings', {
      token: adminA1.token,
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION },
      data: { days: { [ACTION_LOG_SETTING_KEY]: 365 } },
    })
    expect(settingsUpdate.status()).toBe(200)

    const staleApply = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA1.token,
      data: { planHash: preview1.planHash },
    })
    expect(staleApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(staleApply))?.code).toBe('plan_mismatch')

    // 2. Expired token -> 409 plan_expired
    const preview2 = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/preview', { token: adminA1.token, data: {} })
    ).json()) as { planHash: string }
    await withClient((client) =>
      client.query(
        `update privacy_governance_plans set expires_at = now() - interval '1 minute' where tenant_id = $1`,
        [tenantA.tenantId],
      ),
    )
    const expiredApply = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA1.token,
      data: { planHash: preview2.planHash },
    })
    expect(expiredApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(expiredApply))?.code).toBe('plan_expired')

    // 3. Another actor in the same tenant cannot use Admin A1's planHash -> 409 plan_mismatch
    const preview3 = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/preview', { token: adminA1.token, data: {} })
    ).json()) as { planHash: string }
    const wrongActorApply = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA2.token,
      data: { planHash: preview3.planHash },
    })
    expect(wrongActorApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(wrongActorApply))?.code).toBe('plan_mismatch')

    // 4. Consumed plan replay -> 409; active leased operation blocks concurrent apply -> 409 operation_in_progress
    const accepted = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA1.token,
      data: { planHash: preview3.planHash },
    })
    expect(accepted.status()).toBe(202)
    const { operationId } = (await accepted.json()) as { operationId: string; status: string }

    // Replaying the consumed token is refused with 409
    const replayApply = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA1.token,
      data: { planHash: preview3.planHash },
    })
    expect(replayApply.status()).toBe(409)

    // Hold the operation in an active leased running state so the background worker cannot complete it early
    await withClient((client) =>
      client.query(
        `update privacy_governance_operations
         set status = 'running', lease_id = $1, lease_expires_at = now() + interval '5 minutes', completed_at = null
         where id = $2`,
        [randomUUID(), operationId],
      ),
    )

    const preview4 = (await (
      await apiRequest(request, 'POST', '/api/privacy/retention/preview', { token: adminA1.token, data: {} })
    ).json()) as { planHash: string }
    const concurrentApply = await apiRequest(request, 'POST', '/api/privacy/retention/apply', {
      token: adminA1.token,
      data: { planHash: preview4.planHash },
    })
    expect(concurrentApply.status()).toBe(409)
    expect((await readJsonSafe<{ code?: string }>(concurrentApply))?.code).toBe('operation_in_progress')

    // 5. Out-of-scope tenant B admin gets 404 (hidden!) when reading Tenant A's operationId
    const crossTenantStatus = await apiRequest(request, 'GET', `/api/privacy/operations/${operationId}`, {
      token: adminB.token,
    })
    expect(crossTenantStatus.status()).toBe(404)

    // 6. Soft-deleted tenant returns 422 tenant_ineligible for superadmin
    await withClient((client) =>
      client.query('update tenants set deleted_at = now() where id = $1', [tenantSoftDeleted.tenantId]),
    )
    const ineligibleRes = await apiRequest(request, 'POST', '/api/privacy/retention/preview', {
      token: superToken,
      data: { tenantId: tenantSoftDeleted.tenantId },
    })
    expect(ineligibleRes.status()).toBe(422)
    expect((await readJsonSafe<{ code?: string }>(ineligibleRes))?.code).toBe('tenant_ineligible')

    // 7. Governance operations migration applies and rolls back cleanly in an isolated schema
    await withContainer(async (container) => {
      const em = container.resolve<EntityManager>('em')
      const migration = new Migration20261214120000_privacy_governance_operations(em.getDriver(), em.config)
      await withClient(async (client) => {
        const schema = `qa_privacy_ops_${randomUUID().replaceAll('-', '')}`
        await client.query('begin')
        try {
          await client.query(`create schema "${schema}"`)
          await client.query(`set local search_path to "${schema}"`)
          await migration.up()
          for (const sql of migration.getQueries()) {
            if (typeof sql !== 'string') throw new Error('Expected SQL string')
            await client.query(sql)
          }
          migration.reset()
          const tables = await client.query<{ tablename: string }>(
            'select tablename from pg_tables where schemaname = $1 order by tablename asc',
            [schema],
          )
          expect(tables.rows.map((r) => r.tablename)).toEqual([
            'privacy_governance_operations',
            'privacy_governance_plans',
          ])
          await migration.down()
          for (const sql of migration.getQueries()) {
            if (typeof sql !== 'string') throw new Error('Expected SQL string')
            await client.query(sql)
          }
          const afterDown = await client.query('select tablename from pg_tables where schemaname = $1', [schema])
          expect(afterDown.rows).toEqual([])
        } finally {
          await client.query('rollback')
        }
      })
    })
  } finally {
    for (const step of cleanup) await step().catch(() => undefined)
  }
})
