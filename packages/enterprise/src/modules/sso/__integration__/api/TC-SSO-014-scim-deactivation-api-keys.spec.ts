import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
import {
  createScimTokenFixture,
  createSsoConfigFixture,
  scimRequest,
} from '../helpers/ssoFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'api_keys', 'ai_assistant', 'customers', 'sso'],
}

test.describe('TC-SSO-014: SCIM deactivation revokes session-bound API keys', () => {
  test('revokes MCP session-bound API keys on SCIM PATCH active:false and DELETE while preserving controls', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const domain = `scim-apikey-${stamp}.example.com`
    const password = `ScimKey-${randomUUID()}!`

    let organizationId: string | null = null
    let roleId: string | null = null
    let patchUserId: string | null = null
    let deleteUserId: string | null = null
    let activeControlUserId: string | null = null
    let adminControlUserId: string | null = null
    let patchIdentityId: string | null = null
    let deleteIdentityId: string | null = null
    let activeControlIdentityId: string | null = null
    let cleanupConfig: (() => Promise<void>) | undefined
    let cleanupScimToken: (() => Promise<void>) | undefined
    let rawScimToken: string | null = null
    const keyIdsToCleanup: string[] = []

    const createMcpKey = async (userToken: string, name: string) => {
      return withCredentialIsolatedRequest(async (isolated) => {
        const response = await apiRequest(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: userToken,
          data: { name, password },
        })
        expect(response.status(), `MCP key "${name}" creation should succeed`).toBe(200)
        const body = await readJsonSafe<{ id?: string; secret?: string }>(response)
        const id = expectId(body?.id, `MCP key id (${name})`)
        const secret = expectId(body?.secret, `MCP key secret (${name})`)
        keyIdsToCleanup.push(id)
        return { id, secret }
      })
    }

    try {
      organizationId = await createOrganizationFixture(request, adminToken, {
        name: `SCIM API Key ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, adminToken, { name: `scim-apikey-${stamp}` })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['api_keys.create', 'api_keys.view', 'customers.people.view', 'ai_assistant.view'],
        organizations: [organizationId],
      })

      const patchEmail = `scim-patch-${stamp}@${domain}`
      const deleteEmail = `scim-delete-${stamp}@${domain}`
      const activeControlEmail = `scim-active-${stamp}@${domain}`
      const adminControlEmail = `admin-deactivate-${stamp}@${domain}`

      patchUserId = await createUserFixture(request, adminToken, {
        email: patchEmail, password, organizationId, roles: [roleId],
      })
      deleteUserId = await createUserFixture(request, adminToken, {
        email: deleteEmail, password, organizationId, roles: [roleId],
      })
      activeControlUserId = await createUserFixture(request, adminToken, {
        email: activeControlEmail, password, organizationId, roles: [roleId],
      })
      adminControlUserId = await createUserFixture(request, adminToken, {
        email: adminControlEmail, password, organizationId, roles: [roleId],
      })

      const config = await createSsoConfigFixture(request, adminToken, {
        organizationId,
        tenantId,
        jitEnabled: false,
        issuer: 'https://idp.example.com',
        allowedDomains: [domain],
      })
      cleanupConfig = config.cleanup

      const scimToken = await createScimTokenFixture(request, adminToken, config.configId)
      rawScimToken = scimToken.rawToken
      cleanupScimToken = scimToken.cleanup

      await withClient(async (client) => {
        await client.query(
          'update sso_configs set is_active = true where id = $1 and organization_id = $2 and tenant_id = $3',
          [config.configId, organizationId, tenantId],
        )
      })

      // Link SCIM-managed users
      for (const [email, extId, assign] of [
        [patchEmail, `patch-${stamp}`, (id: string) => { patchIdentityId = id }],
        [deleteEmail, `delete-${stamp}`, (id: string) => { deleteIdentityId = id }],
        [activeControlEmail, `active-${stamp}`, (id: string) => { activeControlIdentityId = id }],
      ] as const) {
        const res = await scimRequest(request, 'POST', '/api/sso/scim/v2/Users', rawScimToken, {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          userName: email,
          externalId: extId,
          active: true,
        })
        expect(res.status(), `SCIM link for ${email} should succeed`).toBe(201)
        const body = await readJsonSafe<{ id?: string }>(res)
        assign(expectId(body?.id, `SCIM identity id for ${email}`))
      }

      const patchUserToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, patchEmail, password))
      const deleteUserToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, deleteEmail, password))
      const activeControlToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, activeControlEmail, password))
      const adminControlToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, adminControlEmail, password))

      // Mint MCP keys (session-bound, no expiry)
      const patchWarmKey = await createMcpKey(patchUserToken, `Patch warm ${stamp}`)
      const patchColdKey = await createMcpKey(patchUserToken, `Patch cold ${stamp}`)
      const deleteWarmKey = await createMcpKey(deleteUserToken, `Delete warm ${stamp}`)
      const deleteColdKey = await createMcpKey(deleteUserToken, `Delete cold ${stamp}`)
      const activeControlKey = await createMcpKey(activeControlToken, `Active control ${stamp}`)
      const adminControlKey = await createMcpKey(adminControlToken, `Admin control ${stamp}`)

      // Mint a regular (non-session-bound) API key control owned by patchUser
      const regularKey = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await apiRequest(isolated, 'POST', '/api/api_keys/keys', {
          token: patchUserToken,
          data: { name: `Regular control ${stamp}`, tenantId, organizationId, roles: [roleId] },
        })
        expect(res.status()).toBe(201)
        const body = await readJsonSafe<{ id?: string; secret?: string }>(res)
        return {
          id: expectId(body?.id, 'Regular API key id'),
          secret: expectId(body?.secret, 'Regular API key secret'),
        }
      })
      const regularKeySecret = regularKey.secret
      keyIdsToCleanup.push(regularKey.id)

      // Mint an extra key for deleteUser to verify live SSO deactivation lookup even if a row survives a race
      const survivingKey = await withCredentialIsolatedRequest(async (isolated) => {
        const res = await apiRequest(isolated, 'POST', '/api/api_keys/keys', {
          token: deleteUserToken,
          data: { name: `Surviving session key ${stamp}`, tenantId, organizationId, roles: [roleId] },
        })
        expect(res.status()).toBe(201)
        const body = await readJsonSafe<{ id?: string; secret?: string }>(res)
        return {
          id: expectId(body?.id, 'Surviving API key id'),
          secret: expectId(body?.secret, 'Surviving API key secret'),
        }
      })
      const survivingKeyId = survivingKey.id
      const survivingKeySecret = survivingKey.secret
      keyIdsToCleanup.push(survivingKeyId)

      await withCredentialIsolatedRequest(async (isolated) => {
        const callWithKey = (secret: string) =>
          isolated.get('/api/customers/people?pageSize=1', { headers: { 'x-api-key': secret } })
        const callWithBearer = (token: string) =>
          apiRequest(isolated, 'GET', '/api/customers/people?pageSize=1', { token })

        // Baseline: sessions and keys authenticate (200), warming the API-key cache
        expect((await callWithBearer(patchUserToken)).status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(patchWarmKey.secret))).status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(patchWarmKey.secret))).status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(deleteWarmKey.secret))).status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(activeControlKey.secret))).status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(adminControlKey.secret))).status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(regularKeySecret))).status()).toBe(200)

        // 1. SCIM PATCH active: false revokes session + warm & cold MCP keys immediately
        const patchDeactivate = await scimRequest(
          request,
          'PATCH',
          `/api/sso/scim/v2/Users/${patchIdentityId}`,
          rawScimToken!,
          {
            schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
            Operations: [{ op: 'replace', path: 'active', value: false }],
          },
        )
        expect(patchDeactivate.status()).toBe(200)

        expect((await callWithBearer(patchUserToken)).status()).toBe(401)
        expect((await retryApiKeyVerification(() => callWithKey(patchWarmKey.secret))).status(), 'warm MCP key must fail immediately after SCIM PATCH').toBe(401)
        expect((await retryApiKeyVerification(() => callWithKey(patchColdKey.secret))).status(), 'cold MCP key must fail after SCIM PATCH').toBe(401)

        // Controls remain intact after SCIM PATCH
        expect((await retryApiKeyVerification(() => callWithKey(activeControlKey.secret))).status(), 'active SCIM user key must keep working').toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(regularKeySecret))).status(), 'regular non-session API key policy must stay unchanged').toBe(200)

        // Reactivating via SCIM must NOT revive pre-deactivation MCP keys
        const patchReactivate = await scimRequest(
          request,
          'PATCH',
          `/api/sso/scim/v2/Users/${patchIdentityId}`,
          rawScimToken!,
          {
            schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
            Operations: [{ op: 'replace', path: 'active', value: true }],
          },
        )
        expect(patchReactivate.status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(patchWarmKey.secret))).status(), 'old MCP key must stay revoked after reactivation').toBe(401)

        // 2. SCIM DELETE revokes session + warm & cold MCP keys immediately
        const scimDelete = await scimRequest(
          request,
          'DELETE',
          `/api/sso/scim/v2/Users/${deleteIdentityId}`,
          rawScimToken!,
        )
        expect(scimDelete.status()).toBe(204)

        expect((await callWithBearer(deleteUserToken)).status()).toBe(401)
        expect((await retryApiKeyVerification(() => callWithKey(deleteWarmKey.secret))).status(), 'warm MCP key must fail immediately after SCIM DELETE').toBe(401)
        expect((await retryApiKeyVerification(() => callWithKey(deleteColdKey.secret))).status(), 'cold MCP key must fail after SCIM DELETE').toBe(401)
        expect((await retryApiKeyVerification(() => callWithKey(activeControlKey.secret))).status(), 'active SCIM user key must still work after sibling DELETE').toBe(200)

        // Even if a session-bound API key row still exists while SSO deactivation is active, owner lookup must reject it
        await withClient(async (client) => {
          await client.query(
            'update api_keys set session_user_id = $1 where id = $2 and tenant_id = $3',
            [deleteUserId, survivingKeyId, tenantId],
          )
        })
        expect(
          (await retryApiKeyVerification(() => callWithKey(survivingKeySecret))).status(),
          'surviving session-bound key row must still be rejected by live SSO deactivation check',
        ).toBe(401)

        // 3. Control: admin deactivation via PUT /api/auth/users isConfirmed: false still returns 401
        const adminDeactivate = await apiRequest(request, 'PUT', '/api/auth/users', {
          token: adminToken,
          data: { id: adminControlUserId, isConfirmed: false },
        })
        expect(adminDeactivate.status()).toBe(200)
        expect((await retryApiKeyVerification(() => callWithKey(adminControlKey.secret))).status(), 'admin-deactivated user MCP key must still return 401').toBe(401)
      })
    } finally {
      for (const keyId of keyIdsToCleanup) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${keyId}`, { token: adminToken }).catch(() => undefined)
      }
      if (rawScimToken) {
        for (const identityId of [patchIdentityId, deleteIdentityId, activeControlIdentityId]) {
          if (identityId) {
            await scimRequest(request, 'DELETE', `/api/sso/scim/v2/Users/${identityId}`, rawScimToken).catch(() => undefined)
          }
        }
      }
      await cleanupScimToken?.()
      await cleanupConfig?.()
      await deleteUserIfExists(request, adminToken, patchUserId)
      await deleteUserIfExists(request, adminToken, deleteUserId)
      await deleteUserIfExists(request, adminToken, activeControlUserId)
      await deleteUserIfExists(request, adminToken, adminControlUserId)
      await deleteRoleIfExists(request, adminToken, roleId)
      await deleteOrganizationIfExists(request, adminToken, organizationId)
    }
  })
})
