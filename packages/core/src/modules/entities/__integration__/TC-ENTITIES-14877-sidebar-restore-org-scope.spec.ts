import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { uniqueEntityId } from './helpers/entitiesApi'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'entities'],
}

type SidebarEntitiesPayload = {
  items?: Array<{ entityId: string; label: string; href: string }>
}

type DefinitionsManagePayload = {
  items?: Array<{ key: string; isActive?: boolean }>
  deletedKeys?: string[]
}

/**
 * TC-ENTITIES-14877: Verify GHSA-gc7f-6wj9-chc2 cross-organization scope enforcement on:
 * - GET /api/entities/sidebar-entities
 * - POST /api/entities/definitions.restore (and its mutation guard)
 */
test.describe('TC-ENTITIES-14877: entities sidebar and definitions restore authorized org scope', () => {
  test('enforces authorized selected organization on sidebar-entities and definitions.restore', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    expectId(tenantId, 'superadmin token should carry a tenant id')

    const suffix = randomUUID().slice(0, 8)
    const restrictedEntityId = uniqueEntityId(`sb_res_${suffix}`)
    const publicEntityId = uniqueEntityId(`sb_pub_${suffix}`)
    const orgAFieldKey = `orga_secret_${suffix}`
    const orgBFieldKey = `orgb_restore_${suffix}`

    const organizations: string[] = []
    const roles: string[] = []
    const users: string[] = []
    let restrictedEntityCreated = false
    let publicEntityCreated = false
    let orgAFieldCreated = false
    let orgBFieldCreated = false
    let orgAId = ''
    let orgBId = ''

    const selectOrg = (organizationId: string): Record<string, string> => ({
      Cookie: `om_selected_tenant=${encodeURIComponent(tenantId!)}; om_selected_org=${encodeURIComponent(organizationId)}`,
    })
    const selectAllOrgs: Record<string, string> = {
      Cookie: `om_selected_tenant=${encodeURIComponent(tenantId!)}; om_selected_org=__all__`,
    }

    const createActor = async (
      label: string,
      homeOrgId: string,
      roleSpecs: Array<{ features: string[]; organizations: string[] | null }>,
    ): Promise<string> => {
      const roleIds: string[] = []
      for (let idx = 0; idx < roleSpecs.length; idx++) {
        const roleId = await createRoleFixture(request, superadminToken, {
          name: `ent-14877-${label}-${idx}-${suffix}`,
          tenantId,
        })
        roles.push(roleId)
        await setRoleAclFeatures(request, superadminToken, {
          roleId,
          features: roleSpecs[idx].features,
          organizations: roleSpecs[idx].organizations,
        })
        roleIds.push(roleId)
      }
      const email = `ent-14877-${label}-${suffix}@example.com`
      const password = `Fixture-${randomBytes(16).toString('hex')}-Aa1!`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: roleIds,
      })
      users.push(userId)
      return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    }

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Entities 14877 OrgA ${suffix}`,
        tenantId,
      })
      organizations.push(orgAId)
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Entities 14877 OrgB ${suffix}`,
        tenantId,
      })
      organizations.push(orgBId)
      const orgCId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Entities 14877 OrgC ${suffix}`,
        tenantId,
      })
      organizations.push(orgCId)

      // Seed one restricted and one non-restricted sidebar custom entity.
      const restrictedCreateRes = await apiRequest(request, 'POST', '/api/entities/entities', {
        token: superadminToken,
        headers: selectOrg(orgAId),
        data: {
          entityId: restrictedEntityId,
          label: `Restricted Sidebar ${suffix}`,
          showInSidebar: true,
          accessRestricted: true,
        },
      })
      expect(restrictedCreateRes.status(), 'creating restricted sidebar custom entity should return 200').toBe(200)
      restrictedEntityCreated = true

      const publicCreateRes = await apiRequest(request, 'POST', '/api/entities/entities', {
        token: superadminToken,
        headers: selectOrg(orgAId),
        data: {
          entityId: publicEntityId,
          label: `Public Sidebar ${suffix}`,
          showInSidebar: true,
          accessRestricted: false,
        },
      })
      expect(publicCreateRes.status(), 'creating public sidebar custom entity should return 200').toBe(200)
      publicEntityCreated = true

      // Seed and soft-delete field definitions in Org A and Org B separately.
      const createOrgAFieldRes = await apiRequest(request, 'POST', '/api/entities/definitions', {
        token: superadminToken,
        headers: selectOrg(orgAId),
        data: {
          entityId: publicEntityId,
          key: orgAFieldKey,
          kind: 'text',
          configJson: { label: 'Org A Secret Field' },
        },
      })
      expect(createOrgAFieldRes.status(), 'creating Org A field definition should return 200').toBe(200)
      orgAFieldCreated = true

      const deleteOrgAFieldRes = await apiRequest(request, 'DELETE', '/api/entities/definitions', {
        token: superadminToken,
        headers: selectOrg(orgAId),
        data: { entityId: publicEntityId, key: orgAFieldKey },
      })
      expect(deleteOrgAFieldRes.status(), 'soft-deleting Org A field definition should return 200').toBe(200)

      const createOrgBFieldRes = await apiRequest(request, 'POST', '/api/entities/definitions', {
        token: superadminToken,
        headers: selectOrg(orgBId),
        data: {
          entityId: publicEntityId,
          key: orgBFieldKey,
          kind: 'text',
          configJson: { label: 'Org B Restore Field' },
        },
      })
      expect(createOrgBFieldRes.status(), 'creating Org B field definition should return 200').toBe(200)
      orgBFieldCreated = true

      const deleteOrgBFieldRes = await apiRequest(request, 'DELETE', '/api/entities/definitions', {
        token: superadminToken,
        headers: selectOrg(orgBId),
        data: { entityId: publicEntityId, key: orgBFieldKey },
      })
      expect(deleteOrgBFieldRes.status(), 'soft-deleting Org B field definition should return 200').toBe(200)

      // Actor 1: Home org = Org A.
      // Holds per-entity restricted view ONLY in Org A, and coarse entities.records.view in Org B.
      const splitSidebarToken = await createActor('split-sidebar', orgAId, [
        {
          features: ['entities.records.view', `entities.records.${restrictedEntityId}.view`],
          organizations: [orgAId],
        },
        {
          features: ['entities.records.view'],
          organizations: [orgBId],
        },
      ])

      // Actor 2: Home org = Org A, explicitly empty organization scope ([]).
      const emptyScopeToken = await createActor('empty-scope', orgAId, [
        {
          features: ['entities.records.view', 'entities.definitions.manage'],
          organizations: [],
        },
      ])

      // Actor 3: Home org = Org A, holds entities.definitions.view + manage ONLY in Org B.
      const orgBDefsManagerToken = await createActor('orgb-defs-mgr', orgAId, [
        {
          features: ['entities.definitions.view', 'entities.definitions.manage'],
          organizations: [orgBId],
        },
      ])

      await withCredentialIsolatedRequest(async (isolated) => {
        // ─── 1. GET /api/entities/sidebar-entities ──────────────────────────────────

        // 1a. In Org A, splitSidebarToken sees BOTH restrictedEntityId and publicEntityId.
        const orgASidebarRes = await apiRequest(isolated, 'GET', '/api/entities/sidebar-entities', {
          token: splitSidebarToken,
          headers: selectOrg(orgAId),
        })
        expect(orgASidebarRes.status(), 'GET sidebar-entities in Org A should return 200').toBe(200)
        const orgASidebarBody = await readJsonSafe<SidebarEntitiesPayload>(orgASidebarRes)
        const orgAEntityIds = (orgASidebarBody?.items ?? []).map((item) => item.entityId)
        expect(orgAEntityIds).toContain(restrictedEntityId)
        expect(orgAEntityIds).toContain(publicEntityId)

        // 1b. In Org B, splitSidebarToken MUST NOT see Org A's restrictedEntityId (prevents raw auth.orgId leak),
        // while non-restricted publicEntityId remains visible.
        const orgBSidebarRes = await apiRequest(isolated, 'GET', '/api/entities/sidebar-entities', {
          token: splitSidebarToken,
          headers: selectOrg(orgBId),
        })
        expect(orgBSidebarRes.status(), 'GET sidebar-entities in Org B should return 200').toBe(200)
        const orgBSidebarBody = await readJsonSafe<SidebarEntitiesPayload>(orgBSidebarRes)
        const orgBEntityIds = (orgBSidebarBody?.items ?? []).map((item) => item.entityId)
        expect(orgBEntityIds).toContain(publicEntityId)
        expect(orgBEntityIds).not.toContain(restrictedEntityId)

        // 1c. Selecting an inaccessible organization (Org C) returns 422 organization_selection_invalid
        // and expires the stale om_selected_org cookie.
        const rejectedSidebarRes = await apiRequest(isolated, 'GET', '/api/entities/sidebar-entities', {
          token: splitSidebarToken,
          headers: selectOrg(orgCId),
        })
        expect(rejectedSidebarRes.status(), 'GET sidebar-entities with inaccessible org must return 422').toBe(422)
        const rejectedSidebarBody = await readJsonSafe<{ code?: string }>(rejectedSidebarRes)
        expect(rejectedSidebarBody?.code).toBe('organization_selection_invalid')
        expect(rejectedSidebarRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=; Path=/; Max-Age=0')

        // 1d. Explicitly empty organization scope fails closed with 403.
        const emptySidebarRes = await apiRequest(isolated, 'GET', '/api/entities/sidebar-entities', {
          token: emptyScopeToken,
        })
        expect(emptySidebarRes.status(), 'GET sidebar-entities with empty org scope must return 403').toBe(403)

        // 1e. Superadmin under All organizations (__all__, auth.orgId=null) succeeds with 200.
        const superadminAllRes = await apiRequest(isolated, 'GET', '/api/entities/sidebar-entities', {
          token: superadminToken,
          headers: selectAllOrgs,
        })
        expect(superadminAllRes.status(), 'superadmin GET sidebar-entities under __all__ should return 200').toBe(200)
        const superadminAllBody = await readJsonSafe<SidebarEntitiesPayload>(superadminAllRes)
        const superadminIds = (superadminAllBody?.items ?? []).map((item) => item.entityId)
        expect(superadminIds).toContain(restrictedEntityId)
        expect(superadminIds).toContain(publicEntityId)

        // ─── 2. POST /api/entities/definitions.restore ──────────────────────────────

        // 2a. orgBDefsManagerToken (home=Org A, manage ONLY in Org B) restores Org B's soft-deleted field.
        const restoreOrgBRes = await apiRequest(isolated, 'POST', '/api/entities/definitions.restore', {
          token: orgBDefsManagerToken,
          headers: selectOrg(orgBId),
          data: { entityId: publicEntityId, key: orgBFieldKey },
        })
        expect(restoreOrgBRes.status(), 'POST definitions.restore in authorized Org B should return 200').toBe(200)
        await expect(restoreOrgBRes.json()).resolves.toEqual({ ok: true })

        const manageOrgBAfterRes = await apiRequest(
          isolated,
          'GET',
          `/api/entities/definitions.manage?entityId=${encodeURIComponent(publicEntityId)}`,
          { token: superadminToken, headers: selectOrg(orgBId) },
        )
        expect(manageOrgBAfterRes.status()).toBe(200)
        const manageOrgBAfter = await readJsonSafe<DefinitionsManagePayload>(manageOrgBAfterRes)
        expect((manageOrgBAfter?.items ?? []).map((item) => item.key)).toContain(orgBFieldKey)
        expect(manageOrgBAfter?.deletedKeys ?? []).not.toContain(orgBFieldKey)

        // 2b. orgBDefsManagerToken selecting unauthorized home Org A or inaccessible Org C cannot restore Org A's field.
        const restoreUnauthorizedHomeRes = await apiRequest(isolated, 'POST', '/api/entities/definitions.restore', {
          token: orgBDefsManagerToken,
          headers: selectOrg(orgAId),
          data: { entityId: publicEntityId, key: orgAFieldKey },
        })
        expect([403, 422]).toContain(restoreUnauthorizedHomeRes.status())

        const restoreInaccessibleOrgRes = await apiRequest(isolated, 'POST', '/api/entities/definitions.restore', {
          token: orgBDefsManagerToken,
          headers: selectOrg(orgCId),
          data: { entityId: publicEntityId, key: orgAFieldKey },
        })
        expect(restoreInaccessibleOrgRes.status(), 'POST definitions.restore with inaccessible org must return 422').toBe(422)
        const restoreInaccessibleBody = await readJsonSafe<{ code?: string }>(restoreInaccessibleOrgRes)
        expect(restoreInaccessibleBody?.code).toBe('organization_selection_invalid')
        expect(restoreInaccessibleOrgRes.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

        // 2c. Explicitly empty scope fails closed with 403 on restore.
        const emptyRestoreRes = await apiRequest(isolated, 'POST', '/api/entities/definitions.restore', {
          token: emptyScopeToken,
          data: { entityId: publicEntityId, key: orgAFieldKey },
        })
        expect(emptyRestoreRes.status(), 'POST definitions.restore with empty org scope must return 403').toBe(403)

        // Verify Org A's tombstoned field remained soft-deleted across all rejected attempts.
        const manageOrgAAfterRes = await apiRequest(
          isolated,
          'GET',
          `/api/entities/definitions.manage?entityId=${encodeURIComponent(publicEntityId)}`,
          { token: superadminToken, headers: selectOrg(orgAId) },
        )
        expect(manageOrgAAfterRes.status()).toBe(200)
        const manageOrgAAfter = await readJsonSafe<DefinitionsManagePayload>(manageOrgAAfterRes)
        expect((manageOrgAAfter?.items ?? []).map((item) => item.key)).not.toContain(orgAFieldKey)
        expect(manageOrgAAfter?.deletedKeys ?? []).toContain(orgAFieldKey)
      })
    } finally {
      if (orgBFieldCreated && orgBId) {
        await apiRequest(request, 'DELETE', '/api/entities/definitions', {
          token: superadminToken,
          headers: selectOrg(orgBId),
          data: { entityId: publicEntityId, key: orgBFieldKey },
        }).catch(() => undefined)
      }
      if (orgAFieldCreated && orgAId) {
        await apiRequest(request, 'DELETE', '/api/entities/definitions', {
          token: superadminToken,
          headers: selectOrg(orgAId),
          data: { entityId: publicEntityId, key: orgAFieldKey },
        }).catch(() => undefined)
      }
      if (publicEntityCreated && orgAId) {
        await apiRequest(request, 'DELETE', '/api/entities/entities', {
          token: superadminToken,
          headers: selectOrg(orgAId),
          data: { entityId: publicEntityId },
        }).catch(() => undefined)
      }
      if (restrictedEntityCreated && orgAId) {
        await apiRequest(request, 'DELETE', '/api/entities/entities', {
          token: superadminToken,
          headers: selectOrg(orgAId),
          data: { entityId: restrictedEntityId },
        }).catch(() => undefined)
      }
      for (const userId of users) {
        await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
      }
      for (const roleId of roles) {
        await deleteRoleIfExists(request, superadminToken, roleId).catch(() => undefined)
      }
      for (const orgId of organizations) {
        await deleteOrganizationIfExists(request, superadminToken, orgId).catch(() => undefined)
      }
    }
  })
})
