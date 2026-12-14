import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readRequestCost } from '@open-mercato/core/helpers/integration/requestBudget'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customer_accounts'] }

test('TC-CACC-12414: selected organization scopes role list, detail, edits and ACL writes', async ({ request }, testInfo) => {
  const admin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(admin)
  const suffix = randomUUID()
  const organizations: string[] = []
  const staffRoles: string[] = []
  const staffUsers: string[] = []
  const customerRoles: Array<{ id: string; organizationId: string }> = []
  const costs: Record<string, ReturnType<typeof readRequestCost>> = {}
  const select = (organizationId: string) => ({ Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` })
  const recordCost = (name: string, response: APIResponse) => { costs[name] = readRequestCost(response) }
  const path = '/api/customer_accounts/admin/roles'

  try {
    for (const name of ['home', 'branch', 'outside']) {
      organizations.push(await createOrganizationFixture(request, admin, { name: `Role scope ${name} ${suffix}`, tenantId }))
    }
    const [home, branch, outside] = organizations
    const createActor = async (name: string, features: string[]) => {
      const roleId = await createRoleFixture(request, admin, { name: `role-scope-${name}-${suffix}`, tenantId })
      staffRoles.push(roleId)
      await setRoleAclFeatures(request, admin, { roleId, features, organizations: [home, branch] })
      const email = `role-scope-${name}-${suffix}@example.com`
      const password = `Fixture-${randomBytes(20).toString('hex')}-Aa1!`
      staffUsers.push(await createUserFixture(request, admin, { email, password, organizationId: home, roles: [roleId] }))
      return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    }
    const manager = await createActor('manager', ['customer_accounts.view', 'customer_accounts.roles.manage'])
    const viewer = await createActor('viewer', ['customer_accounts.view'])
    expect(getTokenContext(manager)).toEqual({ tenantId, organizationId: home })

    const createCustomerRole = async (organizationId: string, name: string) => {
      const response = await apiRequest(request, 'POST', path, {
        token: manager, headers: select(organizationId), data: { name, slug: `role-scope-${name}-${suffix}` },
      })
      expect(response.status()).toBe(201)
      const body = await readJsonSafe<{ role?: { id?: string } }>(response)
      const id = expectId(body?.role?.id, 'Customer role fixture must have an ID')
      customerRoles.push({ id, organizationId })
      return id
    }
    const homeRole = await createCustomerRole(home, 'home')
    const branchRole = await createCustomerRole(branch, 'branch')

    const list = await apiRequest(request, 'GET', `${path}?pageSize=100`, { token: manager, headers: select(branch) })
    expect(list.status()).toBe(200)
    recordCost('selected-organization-list', list)
    const listed = await readJsonSafe<{ items?: Array<{ id: string }> }>(list)
    expect(listed?.items?.map((role) => role.id)).toContain(branchRole)
    expect(listed?.items?.map((role) => role.id)).not.toContain(homeRole)

    const readBranch = () => apiRequest(request, 'GET', `${path}/${branchRole}`, { token: manager, headers: select(branch) })
    const detail = await readBranch()
    expect(detail.status()).toBe(200)
    recordCost('selected-organization-detail', detail)
    const initial = await readJsonSafe<{ id: string; name: string; updatedAt: string }>(detail)
    expect(initial).toMatchObject({ id: branchRole, name: 'branch' })
    const initialVersion = expectId(initial?.updatedAt, 'Role detail must expose its lock version')

    const wrongScope = await apiRequest(request, 'GET', `${path}/${homeRole}`, { token: manager, headers: select(branch) })
    expect(wrongScope.status()).toBe(404)
    const rejectedSelection = await apiRequest(request, 'GET', `${path}/${branchRole}`, { token: manager, headers: select(outside) })
    expect(rejectedSelection.status()).toBe(400)

    const renamed = await apiRequest(request, 'PUT', `${path}/${branchRole}`, {
      token: manager, headers: { ...select(branch), [OPTIMISTIC_LOCK_HEADER_NAME]: initialVersion }, data: { name: 'branch-renamed' },
    })
    expect(renamed.status()).toBe(200)
    recordCost('selected-organization-edit', renamed)
    const afterRename = await readJsonSafe<{ updatedAt: string }>(renamed)
    const savedVersion = expectId(afterRename?.updatedAt, 'Role edit must return its new lock version')
    expect(savedVersion).not.toBe(initialVersion)
    const savedAcl = await apiRequest(request, 'PUT', `${path}/${branchRole}/acl`, {
      token: manager, headers: { ...select(branch), [OPTIMISTIC_LOCK_HEADER_NAME]: savedVersion },
      data: { features: ['portal.account.view'], isPortalAdmin: false },
    })
    expect(savedAcl.status()).toBe(200)
    recordCost('selected-organization-acl-write', savedAcl)
    const saved = await readBranch()
    expect(saved.status()).toBe(200)
    expect(await readJsonSafe(saved)).toMatchObject({ id: branchRole, name: 'branch-renamed', features: ['portal.account.view'] })

    for (const [endpoint, data] of [
      [`${path}/${branchRole}`, { name: 'denied-overwrite' }],
      [`${path}/${branchRole}/acl`, { features: ['portal.users.manage'] }],
    ] as const) {
      const denied = await apiRequest(request, 'PUT', endpoint, { token: viewer, headers: select(branch), data })
      expect(denied.status()).toBe(403)
    }
    expect(await readJsonSafe(await readBranch())).toMatchObject({ name: 'branch-renamed', features: ['portal.account.view'] })
    const homeDetail = await apiRequest(request, 'GET', `${path}/${homeRole}`, { token: manager, headers: select(home) })
    expect(homeDetail.status()).toBe(200)
    expect(await readJsonSafe(homeDetail)).toMatchObject({ id: homeRole, name: 'home', features: [] })

    await testInfo.attach('role-scope-request-costs', { body: JSON.stringify(costs, null, 2), contentType: 'application/json' })
  } finally {
    for (const { id, organizationId } of customerRoles.reverse()) {
      await apiRequest(request, 'DELETE', `${path}/${id}`, { token: admin, headers: select(organizationId) })
    }
    for (const id of staffUsers.reverse()) await deleteUserIfExists(request, admin, id)
    for (const id of staffRoles.reverse()) await deleteRoleIfExists(request, admin, id)
    for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, admin, id)
  }
})
