import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

type OrgListBody = { items?: Array<{ id: string; tenantId?: string }>; error?: string }

/**
 * TC-DIR-020: Organization list `?ids=` cross-tenant isolation and scoped derivation (#2826)
 * Covers: GET /api/directory/organizations?ids=...
 *
 * Verifies:
 * 1. A tenant-scoped non-super-admin cannot read another tenant's organization via `?ids=`
 *    (returns empty list, no foreign org leaked) or pivot with `?tenantId=` + `?ids=` (403).
 * 2. Mixed own + foreign `?ids=` (including uppercase UUIDs) only returns the caller's org.
 * 3. Super-admin aggregate `manage` view (no `tenantId`) matches uppercase UUIDs across tenants.
 * 4. Super-admin explicit single-tenant `options` and `manage` views match uppercase UUIDs.
 * (Tenantless non-super-admin refusal and multi-tenant ambiguous `?ids=` 400 are covered in unit tests.)
 */
test.describe('TC-DIR-020: Organizations ?ids= scoped tenant derivation (#2826)', () => {
  test('isolates cross-tenant ?ids= requests and preserves super-admin discovery', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID().slice(0, 8)
    const email = `qa-dir-020-${stamp}@example.test`
    const password = `Qa1!${randomUUID()}`
    const cleanups: Array<() => Promise<unknown>> = []

    const createTenant = async (label: string): Promise<string> => {
      const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: adminToken,
        data: { name: `QA TC-DIR-020 ${label} ${stamp}` },
      })
      expect(response.status(), `POST /api/directory/tenants (${label}) should return 201`).toBe(201)
      const body = await readJsonSafe<{ id?: string }>(response)
      const id = expectId(body?.id, `Tenant ${label} creation response should include id`)
      cleanups.push(() => deleteGeneralEntityIfExists(request, adminToken, '/api/directory/tenants', id))
      return id
    }

    try {
      const tenantAId = await createTenant('A')
      const tenantBId = await createTenant('B')

      const orgAId = await createOrganizationFixture(request, adminToken, {
        tenantId: tenantAId,
        name: `QA TC-DIR-020 Org A ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgAId))

      const orgBId = await createOrganizationFixture(request, adminToken, {
        tenantId: tenantBId,
        name: `QA TC-DIR-020 Org B ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgBId))

      const roleAId = await createRoleFixture(request, adminToken, {
        tenantId: tenantAId,
        name: `QA TC-DIR-020 Viewer ${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, roleAId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: roleAId,
        features: ['directory.organizations.view'],
        organizations: [orgAId],
      })

      const userAId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleAId],
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, userAId))
      const userAToken = await getAuthToken(request, email, password)

      // 1. Non-super-admin in Tenant A passing Tenant B's org UUID gets no rows.
      const crossTenantOptions = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&ids=${encodeURIComponent(orgBId)}`,
        { token: userAToken },
      )
      expect(crossTenantOptions.status()).toBe(200)
      const crossTenantBody = await readJsonSafe<OrgListBody>(crossTenantOptions)
      expect(crossTenantBody?.items ?? []).toHaveLength(0)

      // 2. Non-super-admin in Tenant A attempting explicit Tenant B pivot is rejected with 403.
      const pivotAttempt = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&tenantId=${encodeURIComponent(tenantBId)}&ids=${encodeURIComponent(orgBId)}`,
        { token: userAToken },
      )
      expect(pivotAttempt.status()).toBe(403)

      // 3. Non-super-admin passing mixed own + foreign ids only sees own org (case-insensitive).
      const mixedIds = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&ids=${encodeURIComponent(`${orgAId.toUpperCase()},${orgBId}`)}`,
        { token: userAToken },
      )
      expect(mixedIds.status()).toBe(200)
      const mixedBody = await readJsonSafe<OrgListBody>(mixedIds)
      expect(mixedBody?.items?.map((item) => item.id)).toEqual([orgAId])

      // 4. Super-admin aggregate manage view (no tenantId) matches uppercase UUIDs across tenants.
      const aggregateManage = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=manage&ids=${encodeURIComponent(`${orgAId.toUpperCase()},${orgBId.toUpperCase()}`)}&status=all`,
        { token: adminToken },
      )
      expect(aggregateManage.status()).toBe(200)
      const aggregateBody = await readJsonSafe<OrgListBody>(aggregateManage)
      expect((aggregateBody?.items ?? []).map((item) => item.id).sort()).toEqual([orgAId, orgBId].sort())

      // 5. Super-admin preserves explicit single-tenant ?ids= lookup with uppercase UUIDs in options and manage views.
      for (const view of ['options', 'manage'] as const) {
        const response = await apiRequest(
          request,
          'GET',
          `/api/directory/organizations?view=${view}&tenantId=${encodeURIComponent(tenantBId)}&ids=${encodeURIComponent(orgBId.toUpperCase())}&status=all`,
          { token: adminToken },
        )
        expect(response.status(), `view=${view} should return 200`).toBe(200)
        const body = await readJsonSafe<OrgListBody>(response)
        expect(body?.items?.map((item) => item.id)).toEqual([orgBId])
      }
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
