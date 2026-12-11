import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { loginAs } from './helpers/evalReportFixtures'

type InstalledAdapterSnapshot = {
  id: string
  configured: boolean
  options: Record<string, unknown>
}

type SettingsSnapshot = {
  installed: InstalledAdapterSnapshot[]
  secretsEncrypted?: boolean
  updatedAt: string | null
}

type TenantFixture = {
  tenantId: string | null
  organizationId: string | null
  managerRoleId: string | null
  managerUserId: string | null
  managerToken: string | null
  managerCredentials: { email: string; password: string } | null
  readerRoleId: string | null
  readerUserId: string | null
  readerToken: string | null
}

function emptyFixture(): TenantFixture {
  return {
    tenantId: null,
    organizationId: null,
    managerRoleId: null,
    managerUserId: null,
    managerToken: null,
    managerCredentials: null,
    readerRoleId: null,
    readerUserId: null,
    readerToken: null,
  }
}

const ROUTE = '/api/agent_orchestrator/web-search/settings'
const SECRET_PLACEHOLDER = '__om_secret_unchanged__'
const ORIGINAL_URL = 'https://original.websearch.test'
const RETARGET_URL = 'https://retargeted.websearch.test'
const ALT_URL = 'https://alternate.websearch.test'

async function readSettings(request: APIRequestContext, token: string): Promise<SettingsSnapshot> {
  const response = await apiRequest(request, 'GET', ROUTE, { token })
  expect(response.status(), 'GET web-search settings should succeed').toBe(200)
  return (await readJsonSafe<SettingsSnapshot>(response)) as SettingsSnapshot
}

function saveSettings(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
) {
  return apiRequest(request, 'PUT', ROUTE, { token, data })
}

function adapterOf(snapshot: SettingsSnapshot, id: string): InstalledAdapterSnapshot {
  const entry = snapshot.installed.find((candidate) => candidate.id === id)
  expect(entry, `Expected installed adapter "${id}"`).toBeDefined()
  return entry as InstalledAdapterSnapshot
}

async function populateTenantActors(
  request: APIRequestContext,
  superadminToken: string,
  fixture: TenantFixture,
  label: string,
  includeReader: boolean,
): Promise<void> {
  const stamp = randomUUID()
  const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name: `QA Web Search ${label} ${stamp}` },
  })
  expect(tenantResponse.status(), 'POST tenant fixture should succeed').toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant fixture ID')
  fixture.tenantId = tenantId

  const organizationId = await createOrganizationFixture(request, superadminToken, {
    name: `QA Web Search ${label} ${stamp}`,
    tenantId,
  })
  fixture.organizationId = organizationId

  const managerRoleId = await createRoleFixture(request, superadminToken, {
    name: `qa-ws-mgr-${label}-${stamp}`,
    tenantId,
  })
  fixture.managerRoleId = managerRoleId
  await setRoleAclFeatures(request, superadminToken, {
    roleId: managerRoleId,
    features: ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.manage'],
    organizations: [organizationId],
  })
  const managerEmail = `qa-ws-mgr-${label}-${stamp}@test.invalid`
  const managerPassword = `Qa1!${stamp}`
  fixture.managerUserId = await createUserFixture(request, superadminToken, {
    email: managerEmail,
    password: managerPassword,
    organizationId,
    roles: [managerRoleId],
  })
  fixture.managerToken = await getAuthToken(request, managerEmail, managerPassword)
  fixture.managerCredentials = { email: managerEmail, password: managerPassword }

  if (includeReader) {
    const readerRoleId = await createRoleFixture(request, superadminToken, {
      name: `qa-ws-rdr-${label}-${stamp}`,
      tenantId,
    })
    fixture.readerRoleId = readerRoleId
    await setRoleAclFeatures(request, superadminToken, {
      roleId: readerRoleId,
      features: ['agent_orchestrator.agents.view'],
      organizations: [organizationId],
    })
    const readerEmail = `qa-ws-rdr-${label}-${stamp}@test.invalid`
    const readerPassword = `Qa2!${stamp}`
    fixture.readerUserId = await createUserFixture(request, superadminToken, {
      email: readerEmail,
      password: readerPassword,
      organizationId,
      roles: [readerRoleId],
    })
    fixture.readerToken = await getAuthToken(request, readerEmail, readerPassword)
  }
}

async function cleanupTenantActors(
  request: APIRequestContext,
  superadminToken: string,
  fixture: TenantFixture,
): Promise<void> {
  await deleteUserIfExists(request, superadminToken, fixture.readerUserId)
  await deleteUserIfExists(request, superadminToken, fixture.managerUserId)
  await deleteRoleIfExists(request, superadminToken, fixture.readerRoleId)
  await deleteRoleIfExists(request, superadminToken, fixture.managerRoleId)
  await deleteOrganizationIfExists(request, superadminToken, fixture.organizationId)
  if (fixture.tenantId) {
    const deleted = await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(fixture.tenantId)}`, {
      token: superadminToken,
    })
    expect(deleted.ok(), 'DELETE tenant fixture should succeed').toBeTruthy()
    await withClient((client) => client.query(
      'delete from module_configs where tenant_id = $1 and module_id = $2 and name = $3',
      [fixture.tenantId, 'agent_orchestrator', 'web_search'],
    ))
  }
}

/**
 * TC-AGENT-WEBSEARCH-002: web-search settings refuse masked-key URL retargeting,
 * enforce RBAC and tenant isolation, and preserve unchanged-URL credentials (#9118).
 */
test.describe('TC-AGENT-WEBSEARCH-002: web-search credential retargeting protection', () => {
  test('enforces credential re-entry on URL changes, RBAC, and tenant isolation', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const tenantA = emptyFixture()
    const tenantB = emptyFixture()

    try {
      await populateTenantActors(request, superadminToken, tenantA, 'a', true)
      await populateTenantActors(request, superadminToken, tenantB, 'b', false)

      const tenantAManagerToken = tenantA.managerToken as string
      const tenantAReaderToken = tenantA.readerToken as string
      const tenantBManagerToken = tenantB.managerToken as string
      const tenantAId = tenantA.tenantId as string

      const initialKey = `fixture-secret-a-${randomUUID()}`
      const replacementKey = `fixture-secret-b-${randomUUID()}`
      const defaultUrlKey = `fixture-secret-c-${randomUUID()}`

      const initialSave = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: initialKey, baseUrl: ORIGINAL_URL, timeoutMs: 10000 },
        },
      })
      expect(initialSave.status(), 'initial credential save should succeed').toBe(200)
      const initialBody = (await readJsonSafe<SettingsSnapshot>(initialSave)) as SettingsSnapshot
      expect(JSON.stringify(initialBody)).not.toContain(initialKey)
      expect(adapterOf(initialBody, 'tavily')).toMatchObject({
        configured: true,
        options: { apiKey: SECRET_PLACEHOLDER, baseUrl: ORIGINAL_URL, timeoutMs: 10000 },
      })

      if (initialBody.secretsEncrypted) {
        const storedRow = await withClient((client) => client.query(
          'select value_json from module_configs where tenant_id = $1 and module_id = $2 and name = $3',
          [tenantAId, 'agent_orchestrator', 'web_search'],
        ))
        expect(storedRow.rows.length).toBe(1)
        expect(JSON.stringify(storedRow.rows[0]?.value_json)).not.toContain(initialKey)
      }

      // Permission boundary: view-only actor reads masked settings but cannot write.
      const readerRead = await readSettings(request, tenantAReaderToken)
      expect(adapterOf(readerRead, 'tavily').options).toMatchObject({
        apiKey: SECRET_PLACEHOLDER,
        baseUrl: ORIGINAL_URL,
      })
      expect(JSON.stringify(readerRead)).not.toContain(initialKey)
      const readerWrite = await saveSettings(request, tenantAReaderToken, {
        adapterOptions: {
          tavily: { apiKey: replacementKey, baseUrl: RETARGET_URL },
        },
      })
      expect(readerWrite.status(), 'view-only user must receive 403 on PUT').toBe(403)

      // Tenant isolation: tenant B cannot read or overwrite tenant A's stored configuration.
      const tenantBRead = await readSettings(request, tenantBManagerToken)
      expect(adapterOf(tenantBRead, 'tavily').options).toEqual({})
      const tenantBSave = await saveSettings(request, tenantBManagerToken, {
        adapterOptions: {
          tavily: { apiKey: `fixture-tenant-b-${randomUUID()}`, baseUrl: ALT_URL },
        },
      })
      expect(tenantBSave.status(), 'tenant B save should succeed in its own scope').toBe(200)
      const tenantAAfterB = await readSettings(request, tenantAManagerToken)
      expect(adapterOf(tenantAAfterB, 'tavily').options).toMatchObject({
        apiKey: SECRET_PLACEHOLDER,
        baseUrl: ORIGINAL_URL,
      })

      // Changing baseUrl with the masked placeholder must be refused with 400 and leave config intact.
      const retargetWithPlaceholder = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: SECRET_PLACEHOLDER, baseUrl: RETARGET_URL },
        },
      })
      expect(retargetWithPlaceholder.status(), 'masked key with changed URL must return 400').toBe(400)
      const retargetError = await readJsonSafe<{ error?: string }>(retargetWithPlaceholder)
      expect(typeof retargetError?.error).toBe('string')
      expect((retargetError?.error ?? '').length).toBeGreaterThan(0)

      // Removing baseUrl (reverting to default) with the masked placeholder must also return 400.
      const removeUrlWithPlaceholder = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: SECRET_PLACEHOLDER },
        },
      })
      expect(removeUrlWithPlaceholder.status(), 'masked key with removed URL must return 400').toBe(400)

      const afterRefusals = await readSettings(request, tenantAManagerToken)
      expect(adapterOf(afterRefusals, 'tavily').options).toMatchObject({
        apiKey: SECRET_PLACEHOLDER,
        baseUrl: ORIGINAL_URL,
        timeoutMs: 10000,
      })

      // Saving an unrelated option with the unchanged URL preserves the masked key.
      const unchangedUrlSave = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: SECRET_PLACEHOLDER, baseUrl: ORIGINAL_URL, timeoutMs: 15000 },
        },
      })
      expect(unchangedUrlSave.status(), 'unchanged URL save with masked key should succeed').toBe(200)
      expect(adapterOf(await readSettings(request, tenantAManagerToken), 'tavily')).toMatchObject({
        configured: true,
        options: { apiKey: SECRET_PLACEHOLDER, baseUrl: ORIGINAL_URL, timeoutMs: 15000 },
      })

      // Retargeting with a fresh credential succeeds and masks the replacement key.
      const freshRetarget = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: replacementKey, baseUrl: RETARGET_URL },
        },
      })
      expect(freshRetarget.status(), 'retargeting with fresh key should succeed').toBe(200)
      const afterFresh = await readSettings(request, tenantAManagerToken)
      expect(JSON.stringify(afterFresh)).not.toContain(replacementKey)
      expect(adapterOf(afterFresh, 'tavily')).toMatchObject({
        configured: true,
        options: { apiKey: SECRET_PLACEHOLDER, baseUrl: RETARGET_URL },
      })

      // Retargeting while omitting the secret succeeds and clears the prior credential.
      const omittedSecretRetarget = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { baseUrl: ALT_URL },
        },
      })
      expect(omittedSecretRetarget.status(), 'retargeting without secret should succeed').toBe(200)
      const afterOmit = adapterOf(await readSettings(request, tenantAManagerToken), 'tavily')
      expect(afterOmit.configured).toBe(false)
      expect(afterOmit.options.apiKey).toBeUndefined()
      expect(afterOmit.options.baseUrl).toBe(ALT_URL)

      // Adding an explicit URL to a previously default-URL key while echoing the placeholder must return 400.
      const defaultUrlSave = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: defaultUrlKey },
        },
      })
      expect(defaultUrlSave.status(), 'saving key with default URL should succeed').toBe(200)
      const addUrlWithPlaceholder = await saveSettings(request, tenantAManagerToken, {
        adapterOptions: {
          tavily: { apiKey: SECRET_PLACEHOLDER, baseUrl: RETARGET_URL },
        },
      })
      expect(addUrlWithPlaceholder.status(), 'adding explicit URL with masked key must return 400').toBe(400)
    } finally {
      await cleanupTenantActors(request, superadminToken, tenantB)
      await cleanupTenantActors(request, superadminToken, tenantA)
    }
  })
})

test('the web-search settings UI persists an override and clears it when restored to Default', async ({ page, request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const fixture = emptyFixture()
  try {
    await populateTenantActors(request, superadminToken, fixture, 'defaults', false)
    const credentials = fixture.managerCredentials
    const token = fixture.managerToken
    if (!credentials || !token) throw new Error('[internal] Web-search manager fixture was not created')

    await loginAs(page, credentials.email, credentials.password)
    await page.goto('/backend/settings/web-search')
    const adapter = page.getByRole('group', { name: 'tavily', exact: true })
    await adapter.getByRole('button', { name: 'Configure', exact: true }).click()
    const content = adapter.getByRole('combobox', { name: 'Include content' })
    const save = page.getByRole('button', { name: 'Save', exact: true })
    await expect(content).toHaveText('Default (Off)')
    await expect(save).toBeDisabled()

    await content.click()
    await page.getByRole('option', { name: 'On', exact: true }).click()
    const saved = page.waitForResponse((response) =>
      response.url().endsWith(ROUTE) && response.request().method() === 'PUT',
    )
    await save.click()
    expect((await saved).status()).toBe(200)
    await expect(save).toBeDisabled()
    expect(adapterOf(await readSettings(request, token), 'tavily').options).toMatchObject({ includeContent: true })

    await page.reload()
    await adapter.getByRole('button', { name: 'Configure', exact: true }).click()
    await expect(content).toHaveText('On')
    await content.click()
    await page.getByRole('option', { name: 'Default (Off)', exact: true }).click()
    const reset = page.waitForResponse((response) =>
      response.url().endsWith(ROUTE) && response.request().method() === 'PUT',
    )
    await save.click()
    expect((await reset).status()).toBe(200)
    await expect(save).toBeDisabled()
    expect(adapterOf(await readSettings(request, token), 'tavily').options).not.toHaveProperty('includeContent')
  } finally {
    await cleanupTenantActors(request, superadminToken, fixture)
  }
})
