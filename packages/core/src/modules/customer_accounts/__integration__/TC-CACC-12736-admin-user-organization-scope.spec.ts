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

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customer_accounts'] }

test('TC-CACC-12736: non-superadmin selected organization scopes role options and customer user creation', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadminToken)
  expectId(tenantId, 'superadmin token should carry a tenant')

  const suffix = randomUUID()
  const organizations: string[] = []
  const customerRoles: Array<{ id: string; organizationId: string }> = []
  let staffRoleId: string | null = null
  let staffUserId: string | null = null
  let createdCustomerUser: { id: string; organizationId: string } | null = null

  const select = (organizationId: string) => ({
    Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
  })

  try {
    const homeOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 12736 Home ${suffix}`,
      tenantId,
    })
    organizations.push(homeOrgId)
    const otherOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 12736 Other ${suffix}`,
      tenantId,
    })
    organizations.push(otherOrgId)

    staffRoleId = await createRoleFixture(request, superadminToken, {
      name: `cacc-12736-${suffix}`,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: staffRoleId,
      features: ['customer_accounts.view', 'customer_accounts.manage'],
      organizations: [homeOrgId, otherOrgId],
    })

    const staffEmail = `cacc-12736-staff-${suffix}@example.com`
    const staffPassword = `Fixture-${randomBytes(20).toString('hex')}-Aa1!`
    staffUserId = await createUserFixture(request, superadminToken, {
      email: staffEmail,
      password: staffPassword,
      organizationId: homeOrgId,
      roles: [staffRoleId],
    })
    const actorToken = await withCredentialIsolatedRequest((isolated) =>
      getAuthToken(isolated, staffEmail, staffPassword),
    )
    expect(getTokenContext(actorToken)).toEqual({ tenantId, organizationId: homeOrgId })

    const createCustomerRole = async (organizationId: string, label: string) => {
      const response = await apiRequest(request, 'POST', '/api/customer_accounts/admin/roles', {
        token: superadminToken,
        headers: select(organizationId),
        data: { name: `Role ${label} ${suffix}`, slug: `cacc-12736-${label}-${suffix}` },
      })
      expect(response.status(), `creating customer role in ${label} org should return 201`).toBe(201)
      const body = await readJsonSafe<{ role?: { id?: string } }>(response)
      const id = expectId(body?.role?.id, 'Customer role fixture must have an id')
      customerRoles.push({ id, organizationId })
      return id
    }

    const homeRoleId = await createCustomerRole(homeOrgId, 'home')
    const otherRoleId = await createCustomerRole(otherOrgId, 'other')

    const rolesResponse = await apiRequest(request, 'GET', '/api/customer_accounts/admin/roles?pageSize=100', {
      token: actorToken,
      headers: select(otherOrgId),
    })
    expect(rolesResponse.status(), 'GET /api/customer_accounts/admin/roles without organizationId should return 200').toBe(200)
    const rolesBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(rolesResponse)
    const listedRoleIds = (rolesBody?.items ?? []).map((role) => role.id)
    expect(listedRoleIds).toContain(otherRoleId)
    expect(listedRoleIds).not.toContain(homeRoleId)

    const createUserResponse = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users', {
      token: actorToken,
      headers: select(otherOrgId),
      data: {
        email: `cacc-12736-portal-${suffix}@example.com`,
        displayName: `CACC 12736 Portal ${suffix}`,
        password: `Portal-${randomBytes(16).toString('hex')}-Aa1!`,
      },
    })
    expect(createUserResponse.status(), 'POST /api/customer_accounts/admin/users without organizationId should return 201').toBe(201)
    const createUserBody = await readJsonSafe<{ user?: { id?: string } }>(createUserResponse)
    const createdUserId = expectId(createUserBody?.user?.id, 'Created customer user must have an id')

    const listResponse = await apiRequest(request, 'GET', '/api/customer_accounts/admin/users?pageSize=100', {
      token: superadminToken,
      headers: select('__all__'),
    })
    expect(listResponse.status()).toBe(200)
    const listBody = await readJsonSafe<{ items?: Array<{ id?: string; organizationId?: string | null }> }>(listResponse)
    const createdRecord = (listBody?.items ?? []).find((item) => item.id === createdUserId)
    expect(createdRecord, 'created customer user must be present in tenant user list').toBeDefined()
    createdCustomerUser = {
      id: createdUserId,
      organizationId: expectId(createdRecord?.organizationId, 'created customer user must have an organizationId'),
    }

    expect(createdCustomerUser.organizationId).toBe(otherOrgId)
  } finally {
    if (createdCustomerUser) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users/${createdCustomerUser.id}`, {
        token: superadminToken,
        headers: select(createdCustomerUser.organizationId),
      }).catch(() => undefined)
    }
    for (const { id, organizationId } of customerRoles.reverse()) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/roles/${id}`, {
        token: superadminToken,
        headers: select(organizationId),
      }).catch(() => undefined)
    }
    if (staffUserId) await deleteUserIfExists(request, superadminToken, staffUserId)
    if (staffRoleId) await deleteRoleIfExists(request, superadminToken, staffRoleId)
    for (const organizationId of organizations.reverse()) {
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
    }
  }
})
