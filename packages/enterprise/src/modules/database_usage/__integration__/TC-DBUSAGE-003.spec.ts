import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type KeyResponse = { status: number; headers: Record<string, string>; body: unknown }

async function callWithApiKey(
  secret: string,
  method: 'GET' | 'POST',
  path: string,
): Promise<KeyResponse> {
  return withCredentialIsolatedRequest(async (keyRequest) => {
    const response = await retryApiKeyVerification(() => keyRequest.fetch(path, {
      method,
      headers: { 'x-api-key': secret, 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { data: {} } : {}),
    }))
    return { status: response.status(), headers: response.headers(), body: await readJsonSafe<unknown>(response) }
  })
}

async function createKey(
  request: APIRequestContext,
  token: string,
  name: string,
  roleIds: string[],
): Promise<{ status: number; id: string | null; secret: string | null }> {
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token,
    data: { name, organizationId: null, roles: roleIds },
  })
  const body = await readJsonSafe<{ id?: string; secret?: string }>(response)
  return { status: response.status(), id: body?.id ?? null, secret: body?.secret ?? null }
}

/**
 * TC-DBUSAGE-003: Database Usage maintenance access for API keys bound to an installation superadmin
 */
test.describe('TC-DBUSAGE-003: Database Usage API key access requires database_usage.automation', () => {
  test.describe.configure({ timeout: 120_000 })

  test('allows bound superadmin keys with automation and denies keys without it or owned by tenant admins', async ({
    request,
  }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID()
    let automationRoleId: string | null = null
    let viewOnlyRoleId: string | null = null
    const keys: Array<{ id: string; token: string }> = []

    try {
      automationRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-dbusage-003-automation-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: automationRoleId,
        features: ['database_usage.view', 'database_usage.refresh', 'database_usage.automation'],
        organizations: null,
      })
      viewOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-dbusage-003-view-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewOnlyRoleId,
        features: ['database_usage.view', 'database_usage.refresh'],
        organizations: null,
      })

      const automationKey = await createKey(request, superadminToken, `QA DBUSAGE-003 automation ${stamp}`, [automationRoleId])
      expect(automationKey.status).toBe(201)
      keys.push({ id: expectId(automationKey.id, 'automation key id'), token: superadminToken })
      const automationSecret = expectId(automationKey.secret, 'automation key secret')

      const viewOnlyKey = await createKey(request, superadminToken, `QA DBUSAGE-003 view ${stamp}`, [viewOnlyRoleId])
      expect(viewOnlyKey.status).toBe(201)
      keys.push({ id: expectId(viewOnlyKey.id, 'view-only key id'), token: superadminToken })
      const viewOnlySecret = expectId(viewOnlyKey.secret, 'view-only key secret')

      const overview = await callWithApiKey(automationSecret, 'GET', '/api/database_usage/overview?metric=size&pageSize=5')
      expect(overview.status).toBe(200)
      expect(overview.headers['cache-control']).toBe('private, no-store')
      const overviewBody = overview.body as { items?: Array<{ id: string }> }
      expect(Array.isArray(overviewBody.items)).toBe(true)

      const firstEntityId = overviewBody.items?.[0]?.id
      if (firstEntityId) {
        const detail = await callWithApiKey(
          automationSecret,
          'GET',
          `/api/database_usage/entities/${encodeURIComponent(firstEntityId)}`,
        )
        expect(detail.status).toBe(200)
        expect(detail.headers['cache-control']).toBe('private, no-store')
      }

      const deniedOverview = await callWithApiKey(viewOnlySecret, 'GET', '/api/database_usage/overview')
      expect(deniedOverview.status).toBe(403)
      expect(deniedOverview.headers['cache-control']).toBe('private, no-store')

      const deniedRefresh = await callWithApiKey(viewOnlySecret, 'POST', '/api/database_usage/refresh')
      expect(deniedRefresh.status).toBe(403)

      const refresh = await callWithApiKey(automationSecret, 'POST', '/api/database_usage/refresh')
      expect([200, 429]).toContain(refresh.status)
      expect(refresh.headers['cache-control']).toBe('private, no-store')
      const secondRefresh = await callWithApiKey(automationSecret, 'POST', '/api/database_usage/refresh')
      expect(secondRefresh.status).toBe(429)
      expect(Number(secondRefresh.headers['retry-after'])).toBeGreaterThan(0)

      const adminSession = await apiRequest(request, 'GET', '/api/database_usage/overview', { token: adminToken })
      expect(adminSession.status()).toBe(403)

      const adminKey = await createKey(request, adminToken, `QA DBUSAGE-003 admin ${stamp}`, [automationRoleId])
      if (adminKey.status === 201 && adminKey.id && adminKey.secret) {
        keys.push({ id: adminKey.id, token: adminToken })
        const adminKeyOverview = await callWithApiKey(adminKey.secret, 'GET', '/api/database_usage/overview')
        expect(adminKeyOverview.status).toBe(403)
        expect(adminKeyOverview.headers['cache-control']).toBe('private, no-store')
      } else {
        expect(adminKey.status).toBeGreaterThanOrEqual(400)
      }
    } finally {
      for (const key of keys) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(key.id)}`, {
          token: key.token,
        }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, superadminToken, viewOnlyRoleId)
      await deleteRoleIfExists(request, superadminToken, automationRoleId)
    }
  })
})
