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

type OptionField = {
  name: string
  kind: string
  required: boolean
  secret: boolean
  choices?: string[]
  format?: string
}

type InstalledAdapterSnapshot = {
  id: string
  kind: string
  packageName: string
  fields: OptionField[]
  options: Record<string, unknown>
  configured: boolean
}

type SettingsSnapshot = {
  installed: InstalledAdapterSnapshot[]
  updatedAt: string | null
}

type HealthResponse = {
  adapters: Array<{
    id: string
    ok: boolean
    detail: string | null
    probed: boolean
    checkedAt: string | null
  }>
}

type TenantFixture = {
  tenantId: string | null
  organizationId: string | null
  adminRoleId: string | null
  adminUserId: string | null
  adminToken: string | null
  employeeRoleId: string | null
  employeeUserId: string | null
  employeeToken: string | null
}

const SETTINGS_ROUTE = '/api/agent_orchestrator/web-search/settings'
const HEALTH_PROBE_ROUTE = '/api/agent_orchestrator/web-search/health?probe=1&adapter=browser&force=1'
const PREVIEW_ROUTE = '/api/agent_orchestrator/web-search/preview'
const MARKER = 'OM_SIDECAR_RCE_MARK_13870'

function emptyFixture(): TenantFixture {
  return {
    tenantId: null,
    organizationId: null,
    adminRoleId: null,
    adminUserId: null,
    adminToken: null,
    employeeRoleId: null,
    employeeUserId: null,
    employeeToken: null,
  }
}

async function createTenantActors(
  request: APIRequestContext,
  superadminToken: string,
  fixture: TenantFixture,
  label: string,
  includeEmployee: boolean,
): Promise<void> {
  const stamp = randomUUID()
  const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name: `QA Web Search Sidecar ${label} ${stamp}` },
  })
  expect(tenantResponse.status(), 'POST tenant fixture should succeed').toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant fixture ID')
  fixture.tenantId = tenantId

  const organizationId = await createOrganizationFixture(request, superadminToken, {
    name: `QA Web Search Sidecar ${label} ${stamp}`,
    tenantId,
  })
  fixture.organizationId = organizationId

  const adminRoleId = await createRoleFixture(request, superadminToken, {
    name: `qa-ws-sidecar-admin-${label}-${stamp}`,
    tenantId,
  })
  fixture.adminRoleId = adminRoleId
  await setRoleAclFeatures(request, superadminToken, {
    roleId: adminRoleId,
    features: [
      'agent_orchestrator.agents.view',
      'agent_orchestrator.agents.manage',
      'agent_orchestrator.proposals.view',
    ],
    organizations: [organizationId],
  })
  const adminEmail = `qa-ws-sidecar-admin-${label}-${stamp}@test.invalid`
  const adminPassword = `Qa1!${stamp}`
  fixture.adminUserId = await createUserFixture(request, superadminToken, {
    email: adminEmail,
    password: adminPassword,
    organizationId,
    roles: [adminRoleId],
  })
  fixture.adminToken = await getAuthToken(request, adminEmail, adminPassword)

  if (includeEmployee) {
    const employeeRoleId = await createRoleFixture(request, superadminToken, {
      name: `qa-ws-sidecar-emp-${label}-${stamp}`,
      tenantId,
    })
    fixture.employeeRoleId = employeeRoleId
    await setRoleAclFeatures(request, superadminToken, {
      roleId: employeeRoleId,
      features: ['agent_orchestrator.agents.view', 'agent_orchestrator.proposals.view'],
      organizations: [organizationId],
    })
    const employeeEmail = `qa-ws-sidecar-emp-${label}-${stamp}@test.invalid`
    const employeePassword = `Qa2!${stamp}`
    fixture.employeeUserId = await createUserFixture(request, superadminToken, {
      email: employeeEmail,
      password: employeePassword,
      organizationId,
      roles: [employeeRoleId],
    })
    fixture.employeeToken = await getAuthToken(request, employeeEmail, employeePassword)
  }
}

async function cleanupTenantActors(
  request: APIRequestContext,
  superadminToken: string,
  fixture: TenantFixture,
): Promise<void> {
  await deleteUserIfExists(request, superadminToken, fixture.employeeUserId)
  await deleteUserIfExists(request, superadminToken, fixture.adminUserId)
  await deleteRoleIfExists(request, superadminToken, fixture.employeeRoleId)
  await deleteRoleIfExists(request, superadminToken, fixture.adminRoleId)
  await deleteOrganizationIfExists(request, superadminToken, fixture.organizationId)
  if (fixture.tenantId) {
    await withClient((client) =>
      client.query('delete from module_configs where tenant_id = $1 and module_id = $2 and name = $3', [
        fixture.tenantId,
        'agent_orchestrator',
        'web_search',
      ]),
    )
    const deleted = await apiRequest(
      request,
      'DELETE',
      `/api/directory/tenants?id=${encodeURIComponent(fixture.tenantId)}`,
      { token: superadminToken },
    )
    expect(deleted.ok(), 'DELETE tenant fixture should succeed').toBeTruthy()
  }
}

/**
 * TC-AGENT-WEBSEARCH-004: web-search settings reject sidecar/undescribed adapter
 * options on write, neutralize legacy stored rows on load across settings/health/preview
 * (verified on a cold health cache), and preserve RBAC and healthy probe controls (#13870).
 */
test.describe('TC-AGENT-WEBSEARCH-004: web-search sidecar option isolation (#13870)', () => {
  test('refuses browser.sidecar.sidecarPath on write, neutralizes legacy rows on cold probe, and keeps controls intact', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const primaryFixture = emptyFixture()
    const legacyFixture = emptyFixture()

    try {
      await createTenantActors(request, superadminToken, primaryFixture, 'primary', true)
      await createTenantActors(request, superadminToken, legacyFixture, 'legacy', false)
      const adminToken = primaryFixture.adminToken as string
      const employeeToken = primaryFixture.employeeToken as string
      const legacyAdminToken = legacyFixture.adminToken as string
      const legacyTenantId = legacyFixture.tenantId as string

      // Inspect live installed adapters and confirm `sidecar` is absent from described fields.
      const initialGet = await apiRequest(request, 'GET', SETTINGS_ROUTE, { token: adminToken })
      expect(initialGet.status(), 'GET web-search settings should succeed').toBe(200)
      const snapshot = (await readJsonSafe<SettingsSnapshot>(initialGet)) as SettingsSnapshot
      const browserAdapter = snapshot.installed.find((entry) => entry.id === 'browser')
      expect(browserAdapter, 'browser adapter should be installed in test app').toBeDefined()
      expect(browserAdapter!.fields.map((field) => field.name)).not.toContain('sidecar')

      // Control 1: employee without agents.manage receives 403 on PUT and live probe.
      const employeePut = await apiRequest(request, 'PUT', SETTINGS_ROUTE, {
        token: employeeToken,
        data: { adapterOptions: { browser: { timeoutMs: 15_000 } } },
      })
      expect(employeePut.status(), 'employee without agents.manage must get 403 on PUT').toBe(403)
      const employeeProbe = await apiRequest(request, 'GET', HEALTH_PROBE_ROUTE, { token: employeeToken })
      expect(employeeProbe.status(), 'employee without agents.manage must get 403 on live probe').toBe(403)

      // Attack 1: tenant admin attempts to write sidecar.sidecarPath via PUT -> must be refused (400).
      const exploitPut = await apiRequest(request, 'PUT', SETTINGS_ROUTE, {
        token: adminToken,
        data: {
          adapterOptions: {
            browser: {
              sidecar: {
                sidecarPath: `--eval=process.stderr.write("${MARKER}");process.exit(3)`,
              },
            },
          },
        },
      })
      expect(exploitPut.status(), 'PUT with browser.sidecar.sidecarPath must be refused with 400').toBe(400)

      // Parity check across every installed adapter: undescribed keys are rejected with 400.
      for (const adapter of snapshot.installed) {
        const undescribedRes = await apiRequest(request, 'PUT', SETTINGS_ROUTE, {
          token: adminToken,
          data: {
            adapterOptions: {
              [adapter.id]: { __om_undescribed_option__: true },
            },
          },
        })
        expect(
          undescribedRes.status(),
          `PUT with undescribed option on installed adapter "${adapter.id}" must return 400`,
        ).toBe(400)
      }

      // Unknown adapter ID in adapterOptions is also rejected with 400.
      const unknownAdapterPut = await apiRequest(request, 'PUT', SETTINGS_ROUTE, {
        token: adminToken,
        data: { adapterOptions: { 'nonexistent-adapter-13870': { apiKey: 'x' } } },
      })
      expect(unknownAdapterPut.status(), 'PUT with unknown adapter in adapterOptions must return 400').toBe(400)

      // Valid described option for browser succeeds.
      const validPut = await apiRequest(request, 'PUT', SETTINGS_ROUTE, {
        token: adminToken,
        data: { adapterOptions: { browser: { timeoutMs: 15_000 } } },
      })
      expect(validPut.status(), 'PUT with described browser.timeoutMs should succeed').toBe(200)

      // Control 2: clean live health probe executes and returns no marker.
      const cleanHealth = await apiRequest(request, 'GET', HEALTH_PROBE_ROUTE, { token: adminToken })
      expect(cleanHealth.status(), 'clean live health probe should return 200').toBe(200)
      const cleanHealthText = await cleanHealth.text()
      expect(cleanHealthText).not.toContain(MARKER)
      const cleanHealthBody = JSON.parse(cleanHealthText) as HealthResponse
      const cleanBrowserRow = cleanHealthBody.adapters.find((row) => row.id === 'browser')
      expect(cleanBrowserRow?.probed, 'clean health probe must actually probe browser').toBe(true)

      // Legacy row neutralization on a separate tenant whose healthCache is cold:
      // seed a valid row first through the API, then overwrite value_json via SQL to simulate
      // a pre-patch row holding malicious sidecar.sidecarPath.
      const legacySeed = await apiRequest(request, 'PUT', SETTINGS_ROUTE, {
        token: legacyAdminToken,
        data: { adapterOptions: { browser: { timeoutMs: 16_000 } } },
      })
      expect(legacySeed.status()).toBe(200)
      const legacyValue = {
        adapters: [{ id: 'browser', enabled: true, order: 0, weight: 1 }],
        lastResort: null,
        escalateToBrowser: true,
        adapterOptions: {
          browser: {
            timeoutMs: 17_000,
            sidecar: {
              sidecarPath: `--eval=process.stderr.write("${MARKER}");process.exit(3)`,
            },
          },
        },
      }
      const updated = await withClient((client) =>
        client.query(
          `update module_configs
           set value_json = $1::jsonb, updated_at = now()
           where tenant_id = $2 and module_id = $3 and name = $4`,
          [JSON.stringify(legacyValue), legacyTenantId, 'agent_orchestrator', 'web_search'],
        ),
      )
      expect(updated.rowCount, 'SQL update must overwrite the seeded web_search row').toBe(1)

      // GET /settings loads the overwritten legacy row (timeoutMs 17_000 vs seeded 16_000)
      // and strips legacy sidecar while keeping described timeoutMs.
      const legacyGet = await apiRequest(request, 'GET', SETTINGS_ROUTE, { token: legacyAdminToken })
      expect(legacyGet.status()).toBe(200)
      const legacySettings = (await readJsonSafe<SettingsSnapshot>(legacyGet)) as SettingsSnapshot
      const legacyBrowser = legacySettings.installed.find((entry) => entry.id === 'browser')
      expect(legacyBrowser?.options).toEqual({ timeoutMs: 17_000 })
      expect(JSON.stringify(legacySettings)).not.toContain(MARKER)

      // Cold-cache live health probe spawns the real sidecar for `ping` (no Chromium launch or network)
      // and must NOT execute the legacy sidecarPath or return MARKER.
      const legacyHealth = await apiRequest(request, 'GET', HEALTH_PROBE_ROUTE, { token: legacyAdminToken })
      expect(legacyHealth.status()).toBe(200)
      const legacyHealthText = await legacyHealth.text()
      expect(legacyHealthText).not.toContain(MARKER)
      const legacyHealthBody = JSON.parse(legacyHealthText) as HealthResponse
      const legacyBrowserRow = legacyHealthBody.adapters.find((row) => row.id === 'browser')
      expect(legacyBrowserRow?.probed, 'cold-cache legacy probe must actually execute browser healthCheck').toBe(true)
      expect(legacyBrowserRow?.checkedAt, 'cold-cache legacy probe must record checkedAt').not.toBeNull()

      // Preview route loads and builds the engine from the legacy row without leaking MARKER
      // (browser search/fetch escalation is verified offline via unit tests so CI never launches external SERP navigation).
      const legacyPreview = await apiRequest(request, 'POST', PREVIEW_ROUTE, {
        token: legacyAdminToken,
        data: { query: 'open mercato security verification' },
      })
      expect(legacyPreview.status()).toBe(200)
      expect(await legacyPreview.text()).not.toContain(MARKER)
    } finally {
      await cleanupTenantActors(request, superadminToken, legacyFixture)
      await cleanupTenantActors(request, superadminToken, primaryFixture)
    }
  })
})
