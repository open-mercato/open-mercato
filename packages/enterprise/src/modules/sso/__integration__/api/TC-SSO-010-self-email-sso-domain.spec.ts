import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

type RejectionBody = { error?: unknown; issues?: unknown }

async function changeOwnEmail(token: string, email: string, currentPassword: string) {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'PUT', '/api/auth/profile', {
      token,
      data: { email, currentPassword },
    })
    return { status: response.status(), body: await readJsonSafe<RejectionBody & { email?: unknown }>(response) }
  })
}

async function readOwnEmail(token: string): Promise<unknown> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await apiRequest(isolated, 'GET', '/api/auth/profile', { token })
    expect(response.status()).toBe(200)
    return (await readJsonSafe<{ email?: unknown }>(response))?.email
  })
}

async function cleanupSsoConfigs(
  request: APIRequestContext,
  adminToken: string,
  organizationId: string,
  tenantId: string,
  configIds: string[],
): Promise<void> {
  for (const configId of configIds) {
    await apiRequest(request, 'POST', `/api/sso/config/${configId}/activate`, {
      token: adminToken,
      data: { active: false },
    }).catch(() => undefined)
    await apiRequest(request, 'DELETE', `/api/sso/config/${configId}`, { token: adminToken }).catch(() => undefined)
  }
  await withClient(async (client) => {
    await client.query(
      'delete from sso_configs where organization_id = $1 and tenant_id = $2',
      [organizationId, tenantId],
    )
  })
}

test.describe('TC-SSO-010: self-service email changes into SSO-claimed domains (#12017)', () => {
  test('rejects a change of the caller’s own email into an active SSO domain and still allows other domains', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID()
    const claimedDomain = `sso-claimed-${stamp}.example`
    const password = `Test-${randomUUID()}!`
    const originalEmail = `sso-self-email-${stamp}@example.com`
    const unclaimedEmail = `sso-self-email-moved-${stamp}@unclaimed-${stamp}.example`
    const configIds: string[] = []
    let organizationId: string | null = null
    let userId: string | null = null
    try {
      organizationId = await createOrganizationFixture(request, adminToken, {
        name: `SSO self email ${stamp}`,
        tenantId,
      })
      userId = await createUserFixture(request, adminToken, {
        email: originalEmail,
        password,
        organizationId,
        roles: [],
        name: 'SSO self email fixture',
      })
      const created = await apiRequest(request, 'POST', '/api/sso/config', {
        token: adminToken,
        data: {
          name: `SSO self email ${stamp}`,
          organizationId,
          tenantId,
          protocol: 'oidc',
          issuer: 'https://idp.example.com',
          clientId: `self-email-${stamp}`,
          clientSecret: randomUUID(),
          allowedDomains: [claimedDomain],
          jitEnabled: false,
          autoLinkByEmail: true,
        },
      })
      expect(created.status()).toBe(201)
      const configId = (await readJsonSafe<{ id?: string }>(created))?.id
      expect(configId).toBeTruthy()
      configIds.push(configId!)
      await withClient(async (client) => {
        const activated = await client.query(
          'update sso_configs set is_active = true where id = $1 and organization_id = $2 and tenant_id = $3 and deleted_at is null',
          [configId, organizationId, tenantId],
        )
        expect(activated.rowCount).toBe(1)
      })

      const userToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, originalEmail, password))

      for (const claimedAddress of [`cfo-${stamp}@${claimedDomain}`, `CFO-${stamp}@${claimedDomain.toUpperCase()}`]) {
        const rejected = await changeOwnEmail(userToken, claimedAddress, password)
        expect(rejected.status).toBe(403)
        expect(typeof rejected.body?.error).toBe('string')
        expect(rejected.body?.error).not.toBe('sso.errors.profileEmailDomainManaged')
        expect(rejected.body?.issues).toEqual([{ path: ['email'], message: rejected.body?.error }])
      }
      expect(await readOwnEmail(userToken)).toBe(originalEmail)

      const allowed = await changeOwnEmail(userToken, unclaimedEmail, password)
      expect(allowed.status).toBe(200)
      expect(allowed.body?.email).toBe(unclaimedEmail)
    } finally {
      if (organizationId) {
        await cleanupSsoConfigs(request, adminToken, organizationId, tenantId, configIds)
      }
      await deleteUserIfExists(request, adminToken, userId)
      await deleteOrganizationIfExists(request, adminToken, organizationId)
    }
  })
})
