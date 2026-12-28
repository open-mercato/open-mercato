import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'api_keys', 'ai_assistant'],
}

test.describe('TC-AI-MCP-KEY-ORG-SCOPE-14624: POST /api/ai_assistant/mcp-key organization isolation', () => {
  test('scopes minted MCP keys to the authorized selected org B (never home org A) and fails closed on invalid or empty org scopes', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const password = `McpOrgScope-${stamp}!`

    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleBId: string | null = null
    let userId: string | null = null
    const createdKeyIds: string[] = []

    try {
      orgAId = await createOrganizationFixture(request, adminToken, {
        name: `MCP Key Home Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, adminToken, {
        name: `MCP Key Target Org B ${stamp}`,
        tenantId,
      })

      roleBId = await createRoleFixture(request, adminToken, {
        name: `mcp-key-org-b-only-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: roleBId,
        features: ['api_keys.create', 'ai_assistant.view'],
        organizations: [orgBId],
      })

      const email = `mcp-key-scope-${stamp}@example.com`
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleBId],
      })

      const userToken = await getAuthToken(request, email, password)

      // 1. User has home org A and api_keys.create only in org B: selecting org B must mint key scoped to org B, never org A.
      await withCredentialIsolatedRequest(async (isolated) => {
        const created = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: userToken,
          selectedOrgId: orgBId!,
          data: {
            name: `MCP Org B Key ${stamp}`,
            organizationId: orgAId,
          },
        })
        expect(created.status(), 'Authorized org B key creation should succeed').toBe(200)
        expect(created.headers()['cache-control']).toBe('no-store')
        const body = await readJsonSafe<{
          id?: string
          secret?: string
          tenantId?: string | null
          organizationId?: string | null
        }>(created)
        const keyId = expectId(body?.id, 'MCP key id')
        createdKeyIds.push(keyId)
        expect(body?.secret).toMatch(/^omk_/)
        expect(body?.tenantId).toBe(tenantId)
        expect(body?.organizationId).toBe(orgBId)
        expect(body?.organizationId).not.toBe(orgAId)

        const persisted = await withClient((client) => client.query<{ organization_id: string | null; tenant_id: string | null }>(
          'select organization_id, tenant_id from api_keys where id = $1',
          [keyId],
        ))
        expect(persisted.rows).toHaveLength(1)
        expect(persisted.rows[0].organization_id).toBe(orgBId)
        expect(persisted.rows[0].tenant_id).toBe(tenantId)
      })

      // 2. Selecting home org A (outside authorized org B scope) must fail closed and never mint a key.
      await withCredentialIsolatedRequest(async (isolated) => {
        const deniedHomeOrg = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: userToken,
          selectedOrgId: orgAId!,
          data: { name: `MCP Denied Org A ${stamp}` },
        })
        expect([403, 422]).toContain(deniedHomeOrg.status())
      })

      // 3. Selecting a non-existent organization must fail closed for both non-superadmin and superadmin (never 401 or 200).
      const nonexistentOrgId = randomUUID()
      await withCredentialIsolatedRequest(async (isolated) => {
        const deniedUnknownUser = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: userToken,
          selectedOrgId: nonexistentOrgId,
          data: { name: `MCP Unknown Org User ${stamp}` },
        })
        expect([403, 422]).toContain(deniedUnknownUser.status())

        const deniedUnknownAdmin = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: adminToken,
          selectedOrgId: nonexistentOrgId,
          data: { name: `MCP Unknown Org Admin ${stamp}` },
        })
        expect(deniedUnknownAdmin.status(), 'Superadmin with non-existent selected org must fail closed with 422').toBe(422)
        const adminBody = await readJsonSafe<{ code?: string }>(deniedUnknownAdmin)
        expect(adminBody?.code).toBe('organization_selection_invalid')

        const adminSelectedOrgB = await apiRequestWithSelectedOrg(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: adminToken,
          selectedOrgId: orgBId!,
          data: { name: `MCP Admin Org B ${stamp}` },
        })
        expect(adminSelectedOrgB.status(), 'Superadmin selecting valid org B should succeed').toBe(200)
        const adminKeyBody = await readJsonSafe<{ id?: string; organizationId?: string | null }>(adminSelectedOrgB)
        createdKeyIds.push(expectId(adminKeyBody?.id, 'Superadmin MCP key id'))
        expect(adminKeyBody?.organizationId).toBe(orgBId)
      })

      // 4. Explicitly empty organization scope must fail closed with 403.
      await setUserAclVisibility(request, adminToken, {
        userId,
        features: ['api_keys.create', 'ai_assistant.view'],
        organizations: [],
      })
      await withCredentialIsolatedRequest(async (isolated) => {
        const deniedEmpty = await apiRequest(isolated, 'POST', '/api/ai_assistant/mcp-key', {
          token: userToken,
          data: { name: `MCP Empty Scope ${stamp}` },
        })
        expect(deniedEmpty.status(), 'Empty organization scope must fail closed with 403').toBe(403)
      })

      // Verify no key was ever created for org A.
      const orgAKeys = await withClient((client) => client.query<{ id: string }>(
        'select id from api_keys where session_user_id = $1 and organization_id = $2 and deleted_at is null',
        [userId, orgAId],
      ))
      expect(orgAKeys.rows).toHaveLength(0)
    } finally {
      if (createdKeyIds.length > 0) {
        await withClient((client) => client.query(
          'delete from api_keys where id = any($1::uuid[])',
          [createdKeyIds],
        )).catch(() => undefined)
      }
      if (userId) {
        await withClient((client) => client.query(
          'delete from api_keys where session_user_id = $1 and tenant_id = $2',
          [userId, tenantId],
        )).catch(() => undefined)
        await deleteUserAclInDb(userId).catch(() => undefined)
      }
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleBId)
      await deleteOrganizationIfExists(request, adminToken, orgBId)
      await deleteOrganizationIfExists(request, adminToken, orgAId)
    }
  })
})
