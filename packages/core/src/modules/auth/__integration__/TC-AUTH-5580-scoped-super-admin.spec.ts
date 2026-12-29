import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, retryApiKeyVerification } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'api_keys'] }

const PASSWORD = 'StrongSecret123!'
const ALL_ORGS = '__all__'

type OrganizationListResponse = {
  items?: Array<{ id?: string }>
}

test.describe('TC-AUTH-5580: organization-restricted super-admin grants stay scoped', () => {
  test('org-restricted super-admin role does not grant global super-admin to staff sessions or API keys, and soft-deleted RoleAcl does not resurrect', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID()
    const email = `qa-tc-auth-5580-${stamp}@example.com`

    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let apiKeyId: string | null = null
    let revokedKeyId: string | null = null
    const keyContexts: APIRequestContext[] = []

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 5580 Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA 5580 Org B ${stamp}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-5580-scoped-super-${stamp}`,
        tenantId,
      })

      const aclResponse = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: {
          roleId,
          isSuperAdmin: true,
          features: ['auth.users.list', 'directory.organizations.view'],
          organizations: [orgAId],
        },
      })
      expect(aclResponse.status()).toBe(200)

      userId = await createUserFixture(request, superadminToken, {
        email,
        password: PASSWORD,
        organizationId: orgAId,
        roles: [roleId],
        name: 'QA TC-AUTH-5580',
      })

      // 1. Staff session scoped to Org A must NOT gain global super-admin or see Org B even with __all__.
      const userToken = await getAuthToken(request, email, PASSWORD)

      const tenantsResponse = await apiRequest(request, 'GET', '/api/directory/tenants', {
        token: userToken,
      })
      expect(tenantsResponse.status(), 'org-restricted super-admin must not access superadmin tenant CRUD').toBe(403)

      const foreignTenantOrgs = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&tenantId=${randomUUID()}`,
        { token: userToken },
      )
      expect(foreignTenantOrgs.status(), 'org-restricted super-admin must not query another tenant').toBe(403)

      const userOrgBList = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/directory/organizations?view=options&includeInactive=true&ids=${encodeURIComponent(orgBId)}`,
        { token: userToken, selectedOrgId: ALL_ORGS },
      )
      const userOrgBBody = await readJsonSafe<OrganizationListResponse>(userOrgBList)
      expect(userOrgBList.status()).toBe(200)
      expect(userOrgBBody?.items ?? [], 'org-restricted super-admin must not see Org B under __all__').toEqual([])

      const userOrgAList = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/directory/organizations?view=options&includeInactive=true&ids=${encodeURIComponent(orgAId)}`,
        { token: userToken, selectedOrgId: ALL_ORGS },
      )
      const userOrgABody = await readJsonSafe<OrganizationListResponse>(userOrgAList)
      expect(userOrgAList.status()).toBe(200)
      expect((userOrgABody?.items ?? []).map((item) => item.id), 'org-restricted super-admin should see Org A').toContain(orgAId)

      // 2. Unbound API key with org-restricted super-admin role must NOT receive global super-admin access.
      const keyCreate = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: superadminToken,
        data: {
          name: `QA 5580 key ${stamp}`,
          roles: [roleId],
          organizationId: null,
        },
      })
      const keyBody = await readJsonSafe<{ id?: string; secret?: string }>(keyCreate)
      if (keyBody?.id) apiKeyId = keyBody.id
      expect(keyCreate.status()).toBe(201)
      expect(typeof keyBody?.id).toBe('string')
      expect(typeof keyBody?.secret).toBe('string')

      const keyContext = await playwrightRequest.newContext({
        baseURL: process.env.BASE_URL,
        extraHTTPHeaders: { 'x-api-key': keyBody!.secret! },
      })
      keyContexts.push(keyContext)

      const keyTenantsResponse = await retryApiKeyVerification(() => keyContext.get('/api/directory/tenants'))
      expect(keyTenantsResponse.status(), 'API key with org-restricted super-admin role must not access superadmin tenant CRUD').toBe(403)

      const keyOrgBList = await retryApiKeyVerification(() =>
        keyContext.get(`/api/directory/organizations?view=options&includeInactive=true&ids=${encodeURIComponent(orgBId!)}`, {
          headers: { cookie: `om_selected_org=${ALL_ORGS}` },
        }),
      )
      const keyOrgBBody = await readJsonSafe<OrganizationListResponse>(keyOrgBList)
      expect(keyOrgBList.status()).toBe(200)
      expect(keyOrgBBody?.items ?? [], 'API key with org-restricted super-admin role must not see Org B under __all__').toEqual([])

      const keyFeatureOrgA = await retryApiKeyVerification(() =>
        keyContext.post('/api/auth/feature-check', {
          headers: { cookie: `om_selected_org=${orgAId}` },
          data: { features: ['auth.users.list'] },
        }),
      )
      const keyFeatureOrgABody = await readJsonSafe<{ ok?: boolean }>(keyFeatureOrgA)
      expect(keyFeatureOrgA.status()).toBe(200)
      expect(keyFeatureOrgABody?.ok, 'API key with org-restricted super-admin role should still work in Org A before revocation').toBe(true)

      // 3. Soft-deleted RoleAcl must not resurrect in API-key ACL resolution.
      await withClient(async (client) => {
        const updated = await client.query(
          'update role_acls set deleted_at = now() where role_id = $1 and tenant_id = $2 and deleted_at is null',
          [roleId, tenantId],
        )
        expect(updated.rowCount).toBe(1)
      })

      const revokedKeyCreate = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: superadminToken,
        data: {
          name: `QA 5580 revoked key ${stamp}`,
          roles: [roleId],
          organizationId: null,
        },
      })
      const revokedKeyBody = await readJsonSafe<{ id?: string; secret?: string }>(revokedKeyCreate)
      if (revokedKeyBody?.id) revokedKeyId = revokedKeyBody.id
      expect(revokedKeyCreate.status()).toBe(201)
      expect(typeof revokedKeyBody?.id).toBe('string')
      expect(typeof revokedKeyBody?.secret).toBe('string')

      const revokedContext = await playwrightRequest.newContext({
        baseURL: process.env.BASE_URL,
        extraHTTPHeaders: { 'x-api-key': revokedKeyBody!.secret! },
      })
      keyContexts.push(revokedContext)
      const revokedFeature = await retryApiKeyVerification(() =>
        revokedContext.post('/api/auth/feature-check', {
          headers: { cookie: `om_selected_org=${orgAId}` },
          data: { features: ['auth.users.list'] },
        }),
      )
      const revokedFeatureBody = await readJsonSafe<{ ok?: boolean }>(revokedFeature)
      expect(revokedFeature.status()).toBe(200)
      expect(revokedFeatureBody?.ok, 'soft-deleted RoleAcl must not grant features to a fresh API key').toBe(false)
    } finally {
      const cleanupErrors: unknown[] = []
      for (const ctx of keyContexts) {
        try {
          await ctx.dispose()
        } catch (err) {
          cleanupErrors.push(err)
        }
      }
      for (const keyId of [revokedKeyId, apiKeyId]) {
        if (!keyId) continue
        try {
          const deleted = await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
            token: superadminToken,
          })
          if (!deleted.ok()) {
            cleanupErrors.push(new Error(`API key cleanup failed for ${keyId}: HTTP ${deleted.status()}`))
          }
        } catch (err) {
          cleanupErrors.push(err)
        }
      }
      for (const teardown of [
        () => deleteUserIfExists(request, superadminToken, userId),
        () => deleteRoleIfExists(request, superadminToken, roleId),
        () => deleteOrganizationIfExists(request, superadminToken, orgBId),
        () => deleteOrganizationIfExists(request, superadminToken, orgAId),
      ]) {
        try {
          await teardown()
        } catch (err) {
          cleanupErrors.push(err)
        }
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, 'TC-AUTH-5580 cleanup failed')
      }
    }
  })
})
