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

type Settings = {
  policy: { softDeadlineMs: number; hardDeadlineMs: number }
  updatedAt: string | null
}

const ROUTE = '/api/agent_orchestrator/web-search/settings'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

async function readSettings(request: APIRequestContext, token: string): Promise<Settings> {
  const response = await apiRequest(request, 'GET', ROUTE, { token })
  expect(response.ok(), 'GET web-search settings should succeed').toBeTruthy()
  return (await readJsonSafe<Settings>(response)) as Settings
}

function saveSettings(request: APIRequestContext, token: string, data: Partial<Settings['policy']>, version?: string) {
  return apiRequest(request, 'PUT', ROUTE, {
    token,
    data,
    headers: version ? { [LOCK_HEADER]: version } : undefined,
  })
}

/**
 * TC-AGENT-WEBSEARCH-001: a web-search settings save from a stale page is rejected (#11736).
 */
test.describe('TC-AGENT-WEBSEARCH-001: web-search settings reject stale saves', () => {
  test('a stale save answers 409 and keeps the other admin’s change', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID()
    let tenantId: string | null = null
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      const tenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA Web Search ${stamp}` },
      })
      expect(tenant.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenant))?.id, 'Tenant fixture ID')
      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Web Search ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-web-search-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['agent_orchestrator.agents.view', 'agent_orchestrator.agents.manage'],
        organizations: [organizationId],
      })
      const email = `qa-web-search-${stamp}@test.invalid`
      const password = `Qa1!${stamp}`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })
      const token = await getAuthToken(request, email, password)
      expect((await readSettings(request, token)).updatedAt).toBeNull()

      const seed = await saveSettings(request, token, { softDeadlineMs: 4000, hardDeadlineMs: 60000 })
      expect(seed.status(), 'unversioned save keeps last-write-wins').toBe(200)
      const shared = (await readSettings(request, token)).updatedAt as string
      expect(typeof shared, 'GET exposes the stored version').toBe('string')

      const stalePage = await saveSettings(request, token, { hardDeadlineMs: 62000 }, new Date(0).toISOString())
      expect(stalePage.status(), 'a page loaded before the first save gets 409').toBe(409)

      const adminB = await saveSettings(request, token, { softDeadlineMs: 4000, hardDeadlineMs: 61000 }, shared)
      expect(adminB.status()).toBe(200)

      const adminA = await saveSettings(request, token, { softDeadlineMs: 5000, hardDeadlineMs: 60000 }, shared)
      expect(adminA.status()).toBe(409)
      expect(await readJsonSafe<{ code?: string }>(adminA)).toMatchObject({ code: 'optimistic_lock_conflict' })

      const after = await readSettings(request, token)
      expect(after.policy.hardDeadlineMs, 'B’s change survives').toBe(61000)
      expect(after.policy.softDeadlineMs).toBe(4000)

      const retry = await saveSettings(request, token, { softDeadlineMs: 5000 }, after.updatedAt as string)
      expect(retry.status(), 'saving with the refreshed version succeeds').toBe(200)
    } finally {
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
      if (tenantId) {
        const deleted = await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
          token: superadminToken,
        })
        expect(deleted.ok(), 'DELETE tenant fixture should succeed').toBeTruthy()
        await withClient((client) => client.query(
          'delete from module_configs where tenant_id = $1 and module_id = $2 and name = $3',
          [tenantId, 'agent_orchestrator', 'web_search'],
        ))
      }
    }
  })
})
