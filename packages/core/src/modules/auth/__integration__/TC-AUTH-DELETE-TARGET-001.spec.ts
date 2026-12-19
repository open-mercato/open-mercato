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
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type AuthResource = 'users' | 'roles'
type ListedRecord = { id: string; email?: string; name?: string; updatedAt?: string }

async function readRecord(request: APIRequestContext, token: string, resource: AuthResource, id: string, scope: { tenantId: string; organizationId: string }) {
  const response = await apiRequest(request, 'GET', `/api/auth/${resource}?id=${id}&tenantId=${scope.tenantId}`, {
    token, headers: { Cookie: `om_selected_tenant=${scope.tenantId}; om_selected_org=${scope.organizationId}` },
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items: ListedRecord[] }>(response)
  const record = body?.items.find((item) => item.id === id)
  expect(record, `${resource} target must remain readable`).toBeDefined()
  return record
}

for (const resource of ['users', 'roles'] as const) {
  test(`${resource} DELETE rejects missing permission and foreign scope without changing the target`, async ({ request }) => {
    test.slow()
    const superadmin = await getAuthToken(request, 'superadmin')
    const reader = await createMultiOrgAdmin(request, {
      label: `delete-target-reader-${resource}`,
      features: ['auth.users.list', 'auth.roles.list'],
    })
    let deleter: Awaited<ReturnType<typeof createMultiOrgAdmin>> | null = null
    let localId: string | null = null
    let foreignId: string | null = null
    let foreignTenantId: string | null = null
    let foreignOrganizationId: string | null = null
    const suffix = randomUUID()
    const cleanupTarget = resource === 'users' ? deleteUserIfExists : deleteRoleIfExists

    try {
      deleter = await createMultiOrgAdmin(request, {
        label: `delete-target-writer-${resource}`,
        features: ['auth.users.list', 'auth.users.delete', 'auth.roles.list', 'auth.roles.manage'],
      })
      const featureCheck = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token: deleter.token,
        headers: deleter.selectedOrgHeaders,
        data: { features: [resource === 'users' ? 'auth.users.delete' : 'auth.roles.manage'] },
      })
      expect(featureCheck.status()).toBe(200)
      expect(await readJsonSafe(featureCheck)).toMatchObject({ ok: true })
      localId = resource === 'users'
        ? await createUserFixture(request, superadmin, {
          email: `delete-local-${suffix}@example.test`, password: `Delete!9-${suffix}`,
          organizationId: expectId(reader.otherOrgId, 'Selected non-home organization'), roles: [],
        })
        : await createRoleFixture(request, superadmin, { name: `delete-local-${suffix}`, tenantId: reader.tenantId })
      const localScope = { tenantId: reader.tenantId, organizationId: expectId(reader.otherOrgId, 'Local organization') }
      const before = await readRecord(request, superadmin, resource, localId, localScope)
      for (const source of ['query', 'body', 'matching'] as const) {
        const response = await apiRequest(request, 'DELETE', `/api/auth/${resource}${source === 'body' ? '' : `?id=${localId}`}`, {
          token: reader.token,
          headers: reader.selectedOrgHeaders,
          ...(source === 'query' ? {} : { data: { id: localId } }),
        })
        expect(response.status(), `Missing delete feature: ${source}`).toBe(403)
        expect(await readRecord(request, superadmin, resource, localId, localScope)).toEqual(before)
      }

      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadmin, data: { name: `Delete target tenant ${suffix}` },
      })
      expect(tenantResponse.status()).toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id: string }>(tenantResponse))?.id, 'Foreign tenant')
      foreignOrganizationId = await createOrganizationFixture(request, superadmin, {
        name: `Delete target organization ${suffix}`, tenantId: foreignTenantId,
      })
      foreignId = resource === 'users'
        ? await createUserFixture(request, superadmin, {
          email: `delete-foreign-${suffix}@example.test`, password: `Delete!9-${suffix}`,
          organizationId: foreignOrganizationId, roles: [],
        })
        : await createRoleFixture(request, superadmin, { name: `delete-foreign-${suffix}`, tenantId: foreignTenantId })
      const foreignScope = { tenantId: foreignTenantId, organizationId: foreignOrganizationId }
      const foreignBefore = await readRecord(request, superadmin, resource, foreignId, foreignScope)
      for (const source of ['query', 'body', 'matching'] as const) {
        const response = await apiRequest(request, 'DELETE', `/api/auth/${resource}${source === 'body' ? '' : `?id=${foreignId}`}`, {
          token: deleter.token,
          headers: deleter.selectedOrgHeaders,
          ...(source === 'query' ? {} : { data: { id: foreignId } }),
        })
        expect(response.status(), `Foreign tenant target: ${source}`).toBe(404)
        expect(await readRecord(request, superadmin, resource, foreignId, foreignScope)).toEqual(foreignBefore)
      }

      const mismatched = await apiRequest(request, 'DELETE', `/api/auth/${resource}?id=${localId}`, {
        token: superadmin, data: { id: foreignId },
      })
      expect(mismatched.status()).toBe(400)
      expect(await readRecord(request, superadmin, resource, localId, localScope)).toEqual(before)
      expect(await readRecord(request, superadmin, resource, foreignId, foreignScope)).toEqual(foreignBefore)
    } finally {
      await cleanupTarget(request, superadmin, foreignId)
      await cleanupTarget(request, superadmin, localId)
      await deleteOrganizationIfExists(request, superadmin, foreignOrganizationId)
      await deleteGeneralEntityIfExists(request, superadmin, '/api/directory/tenants', foreignTenantId)
      await deleter?.cleanup()
      await reader.cleanup()
    }
  })
}
