import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers', 'sales', 'catalog'],
}

const ROLE_ACL_PATH = '/api/auth/roles/acl'
const ALL_ORGS = '__all__'

test.describe('TC-AUTH-ROLES-ACL-ORG-SCOPE: authorized organization scope in /api/auth/roles/acl', () => {
  test('evaluates role ACL grant checks and audit scope against the authorized selected organization, failing closed on unauthorized orgs', async ({
    request,
  }) => {
    test.slow()
    const superadmin = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadmin)
    const suffix = randomUUID().slice(0, 8)
    const password = `AclScope!9-${suffix}`

    const organizations: string[] = []
    const roles: string[] = []
    const users: string[] = []

    const createOrg = async (label: string) => {
      const id = await createOrganizationFixture(request, superadmin, {
        tenantId,
        name: `QA RoleACL ${label} ${suffix}`,
      })
      organizations.push(id)
      return id
    }
    const createRole = async (label: string, features?: string[], scope?: string[] | null) => {
      const roleId = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-roleacl-${label}-${suffix}`,
      })
      roles.push(roleId)
      if (features !== undefined) {
        await setRoleAclFeatures(request, superadmin, { roleId, features, organizations: scope })
      }
      return roleId
    }
    const createUser = async (label: string, organizationId: string, assignedRoles: string[]) => {
      const email = `qa-roleacl-${label}-${suffix}@example.test`
      const id = await createUserFixture(request, superadmin, {
        email,
        password,
        organizationId,
        roles: assignedRoles,
      })
      users.push(id)
      return { id, email }
    }

    try {
      const orgA = await createOrg('OrgA')
      const orgB = await createOrg('OrgB')
      const orgC = await createOrg('OrgC')

      // Role 1: home org A only — holds sales.orders.view, NO auth.acl.manage
      const homeOrgARole = await createRole('home-orga', ['sales.orders.view'], [orgA])
      // Role 2: org B only — holds auth.acl.manage + catalog.products.view
      const orgBAdminRole = await createRole('orgb-admin', ['auth.acl.manage', 'catalog.products.view'], [orgB])
      // Role 3: tenant-wide — holds auth.acl.manage + customers.people.view across all organizations
      const tenantWideAdminRole = await createRole(
        'tenant-wide-admin',
        ['auth.acl.manage', 'customers.people.view'],
        null,
      )

      // Target roles
      const editableOrgBRole = await createRole('editable-orgb', [], [orgB])
      const existingOrgARole = await createRole('existing-orga', ['sales.orders.view'], [orgA])
      const tenantWideTargetRole = await createRole('editable-tenant-wide', [], null)

      // Actor 1: home org A, holds homeOrgARole (in A) + orgBAdminRole (in B)
      const splitActor = await createUser('split-actor', orgA, [homeOrgARole, orgBAdminRole])
      const splitToken = await getAuthToken(request, splitActor.email, password)

      // Actor 2: home org A, holds ONLY orgBAdminRole (in B) — no role in home org A
      const orgBOnlyActor = await createUser('orgb-only-actor', orgA, [orgBAdminRole])
      const orgBOnlyToken = await getAuthToken(request, orgBOnlyActor.email, password)

      // Actor 3: tenant-wide admin
      const tenantWideActor = await createUser('tenant-wide-actor', orgA, [tenantWideAdminRole])
      const tenantWideToken = await getAuthToken(request, tenantWideActor.email, password)

      // 1. Split actor selecting home org A (lacks auth.acl.manage there) fails closed with 403
      const orgAGet = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ROLE_ACL_PATH}?roleId=${encodeURIComponent(editableOrgBRole)}`,
        { token: splitToken, selectedOrgId: orgA },
      )
      expect(orgAGet.status(), 'GET with org A lacking auth.acl.manage must return 403').toBe(403)

      const orgAPut = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: splitToken,
        selectedOrgId: orgA,
        data: { roleId: editableOrgBRole, features: ['catalog.products.view'], organizations: [orgB] },
      })
      expect(orgAPut.status(), 'PUT with org A lacking auth.acl.manage must return 403').toBe(403)

      // 2. Split actor selecting authorized org B:
      // 2a. GET succeeds
      const orgBGet = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ROLE_ACL_PATH}?roleId=${encodeURIComponent(editableOrgBRole)}`,
        { token: splitToken, selectedOrgId: orgB },
      )
      expect(orgBGet.status(), 'GET with authorized selected org B must succeed').toBe(200)

      // 2b. Cross-org grant escalation: cannot grant home-org-A-only sales.orders.view to org A while acting in org B
      const crossOrgGrant = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: splitToken,
        selectedOrgId: orgB,
        data: { roleId: editableOrgBRole, features: ['sales.orders.view'], organizations: [orgA] },
      })
      expect(
        crossOrgGrant.status(),
        'PUT in selected org B must reject granting home-org-A-only feature to org A',
      ).toBe(403)

      // 2c. Cross-org existing-ACL overwrite: cannot overwrite existingOrgARole (which holds sales.orders.view in org A)
      const crossOrgOverwrite = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: splitToken,
        selectedOrgId: orgB,
        data: { roleId: existingOrgARole, features: ['catalog.products.view'], organizations: [orgB] },
      })
      expect(
        crossOrgOverwrite.status(),
        'PUT in selected org B must reject overwriting a role whose existing ACL holds home-org-A-only features',
      ).toBe(403)

      // 2d. Legitimate grant in authorized selected org B succeeds (previously failed because route checked home org A)
      const orgBGrant = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: splitToken,
        selectedOrgId: orgB,
        data: { roleId: editableOrgBRole, features: ['catalog.products.view'], organizations: [orgB] },
      })
      const orgBGrantBody = await readJsonSafe<{ ok?: boolean; actionLogId?: string | null }>(orgBGrant)
      expect(orgBGrant.status(), 'PUT granting org B feature to org B under selected org B must succeed').toBe(200)
      expect(orgBGrantBody?.ok).toBe(true)

      // Verify persisted ACL
      const verifyOrgB = await apiRequest(
        request,
        'GET',
        `${ROLE_ACL_PATH}?roleId=${encodeURIComponent(editableOrgBRole)}`,
        { token: superadmin },
      )
      expect(verifyOrgB.status()).toBe(200)
      expect(await readJsonSafe(verifyOrgB)).toMatchObject({
        features: ['catalog.products.view'],
        organizations: [orgB],
      })

      // Verify audit log row was stamped with authorized selected org B, not raw home org A
      expect(orgBGrantBody?.actionLogId, 'PUT role ACL change must return actionLogId').toBeTruthy()
      await withClient(async (client) => {
        const rows = await client.query<{ organization_id: string | null }>(
          'select organization_id from action_logs where id = $1',
          [orgBGrantBody!.actionLogId],
        )
        expect(rows.rows).toHaveLength(1)
        expect(rows.rows[0]?.organization_id).toBe(orgB)
      })

      // 3. Actor with auth.acl.manage ONLY in org B (no role in home org A):
      // 3a. Unauthorized selected org C fails closed (422 organization_selection_invalid)
      const unauthOrgCGet = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ROLE_ACL_PATH}?roleId=${encodeURIComponent(editableOrgBRole)}`,
        { token: orgBOnlyToken, selectedOrgId: orgC },
      )
      expect(unauthOrgCGet.status(), 'GET with unauthorized org C must fail closed').toBe(422)
      expect(await readJsonSafe(unauthOrgCGet)).toMatchObject({ code: 'organization_selection_invalid' })

      const unauthOrgCPut = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: orgBOnlyToken,
        selectedOrgId: orgC,
        data: { roleId: editableOrgBRole, features: [], organizations: [orgB] },
      })
      expect(unauthOrgCPut.status(), 'PUT with unauthorized org C must fail closed').toBe(422)
      expect(await readJsonSafe(unauthOrgCPut)).toMatchObject({ code: 'organization_selection_invalid' })

      // 3b. Selecting unauthorized home org A also fails closed (422)
      const unauthHomeOrgPut = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: orgBOnlyToken,
        selectedOrgId: orgA,
        data: { roleId: editableOrgBRole, features: [], organizations: [orgB] },
      })
      expect(unauthHomeOrgPut.status(), 'PUT selecting unauthorized home org A must fail closed').toBe(422)

      // 3c. Without selection cookie, dispatcher resolves first allowed org B and route honors org B (not raw home org A)
      const defaultOrgBPut = await apiRequest(request, 'PUT', ROLE_ACL_PATH, {
        token: orgBOnlyToken,
        data: { roleId: editableOrgBRole, features: [], organizations: [orgB] },
      })
      const defaultOrgBBody = await readJsonSafe<{ ok?: boolean; actionLogId?: string | null }>(defaultOrgBPut)
      expect(defaultOrgBPut.status(), 'PUT without cookie should authorize via first allowed org B').toBe(200)
      expect(defaultOrgBBody?.actionLogId, 'PUT without cookie should emit actionLogId for real ACL change').toBeTruthy()
      await withClient(async (client) => {
        const rows = await client.query<{ organization_id: string | null }>(
          'select organization_id from action_logs where id = $1',
          [defaultOrgBBody!.actionLogId],
        )
        expect(rows.rows).toHaveLength(1)
        expect(rows.rows[0]?.organization_id).toBe(orgB)
      })

      // 4. Tenant-wide role ACL management under All Organizations (__all__) remains supported
      const tenantWidePut = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: tenantWideToken,
        selectedOrgId: ALL_ORGS,
        data: { roleId: tenantWideTargetRole, features: ['customers.people.view'], organizations: null },
      })
      expect(tenantWidePut.status(), 'Tenant-wide admin under __all__ must be able to manage tenant-wide role ACL').toBe(200)

      const tenantWideGet = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${ROLE_ACL_PATH}?roleId=${encodeURIComponent(tenantWideTargetRole)}`,
        { token: tenantWideToken, selectedOrgId: ALL_ORGS },
      )
      expect(tenantWideGet.status()).toBe(200)
      expect(await readJsonSafe(tenantWideGet)).toMatchObject({
        features: ['customers.people.view'],
        organizations: null,
      })

      // 5. Superadmin under __all__ stamps null organization_id and under explicit org B stamps org B
      const superAllOrgsPut = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: superadmin,
        selectedOrgId: ALL_ORGS,
        data: {
          roleId: tenantWideTargetRole,
          features: ['customers.people.view', 'catalog.products.view'],
          organizations: null,
        },
      })
      const superAllOrgsBody = await readJsonSafe<{ ok?: boolean; actionLogId?: string | null }>(superAllOrgsPut)
      expect(superAllOrgsPut.status(), 'Superadmin under __all__ must succeed').toBe(200)
      expect(superAllOrgsBody?.actionLogId, 'Superadmin __all__ ACL change must emit actionLogId').toBeTruthy()
      await withClient(async (client) => {
        const rows = await client.query<{ organization_id: string | null }>(
          'select organization_id from action_logs where id = $1',
          [superAllOrgsBody!.actionLogId],
        )
        expect(rows.rows).toHaveLength(1)
        expect(rows.rows[0]?.organization_id).toBeNull()
      })

      const superOrgBPut = await apiRequestWithSelectedOrg(request, 'PUT', ROLE_ACL_PATH, {
        token: superadmin,
        selectedOrgId: orgB,
        data: {
          roleId: tenantWideTargetRole,
          features: ['customers.people.view'],
          organizations: null,
        },
      })
      const superOrgBBody = await readJsonSafe<{ ok?: boolean; actionLogId?: string | null }>(superOrgBPut)
      expect(superOrgBPut.status(), 'Superadmin under explicit org B must succeed').toBe(200)
      expect(superOrgBBody?.actionLogId, 'Superadmin org B ACL change must emit actionLogId').toBeTruthy()
      await withClient(async (client) => {
        const rows = await client.query<{ organization_id: string | null }>(
          'select organization_id from action_logs where id = $1',
          [superOrgBBody!.actionLogId],
        )
        expect(rows.rows).toHaveLength(1)
        expect(rows.rows[0]?.organization_id).toBe(orgB)
      })
    } finally {
      for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
      for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
      for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
    }
  })
})
