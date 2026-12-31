import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customers', 'sales'] }

test('grants are authorized in the organizations where they take effect', async ({ request }) => {
  test.slow()
  const superadmin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadmin)
  const suffix = randomUUID()
  const password = `Grant!9-${suffix}`
  const shared = 'customers.people.view'
  const homeOnly = 'sales.orders.view'
  const organizations: string[] = []
  const roles: string[] = []
  const users: string[] = []

  const createOrganization = async (label: string) => {
    const id = await createOrganizationFixture(request, superadmin, { tenantId, name: `QA grant ${label} ${suffix}` })
    organizations.push(id)
    return id
  }
  const createRole = async (label: string, features: string[], scope: string[] | null) => {
    const roleId = await createRoleFixture(request, superadmin, { tenantId, name: `qa-grant-${label}-${suffix}` })
    roles.push(roleId)
    await setRoleAclFeatures(request, superadmin, { roleId, features, organizations: scope })
    return roleId
  }
  const createUser = async (label: string, organizationId: string, assigned: string[]) => {
    const email = `qa-grant-${label}-${suffix}@example.test`
    const id = await createUserFixture(request, superadmin, { email, password, organizationId, roles: assigned })
    users.push(id)
    return { id, email }
  }

  try {
    const home = await createOrganization('home')
    const other = await createOrganization('other')
    const administration = ['auth.acl.manage', 'auth.users.list', 'auth.users.create', 'auth.users.edit']
    const homeAdminRole = await createRole('home-admin', [...administration, shared, homeOnly], [home])
    const otherMemberRole = await createRole('other-member', [shared], [other])
    const administrator = await createUser('administrator', home, [homeAdminRole, otherMemberRole])
    const token = await getAuthToken(request, administrator.email, password)
    const target = await createUser('target', home, [])

    const putUserAcl = (features: string[], scope: string[] | null) =>
      apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token, data: { userId: target.id, features, organizations: scope },
      })
    const readUserAcl = async () => {
      const response = await apiRequest(request, 'GET', `/api/auth/users/acl?userId=${target.id}`, { token: superadmin })
      expect(response.status()).toBe(200)
      return readJsonSafe<{ hasCustomAcl: boolean; features: string[]; organizations: string[] | null }>(response)
    }

    expect((await putUserAcl([homeOnly], [other])).status()).toBe(403)
    expect((await putUserAcl([homeOnly], [home, other])).status()).toBe(403)
    expect((await putUserAcl([homeOnly], null)).status()).toBe(403)
    expect(await readUserAcl()).toMatchObject({ hasCustomAcl: false })

    expect((await putUserAcl([shared], [home, other])).status()).toBe(200)
    expect((await putUserAcl([homeOnly], [home])).status()).toBe(200)
    expect(await readUserAcl()).toMatchObject({ hasCustomAcl: true, features: [homeOnly], organizations: [home] })

    const emptyRole = await createRole('editable', [], [home])
    const putRoleAcl = (features: string[], scope: string[]) =>
      apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token, data: { roleId: emptyRole, features, organizations: scope },
      })
    expect((await putRoleAcl([homeOnly], [other])).status()).toBe(403)
    expect((await putRoleAcl([homeOnly], [])).status()).toBe(403)
    expect((await putRoleAcl([shared], [home, other])).status()).toBe(200)

    const homeRole = await createRole('assign-home', [homeOnly], [home])
    const otherRole = await createRole('assign-other', [homeOnly], [other])
    const assignee = await createUser('assignee', home, [])
    const assign = (assigned: string[]) =>
      apiRequest(request, 'PUT', '/api/auth/users', { token, data: { id: assignee.id, roles: assigned } })
    expect((await assign([otherRole])).status()).toBe(403)
    expect((await assign([homeRole])).status()).toBe(200)

    const tenantWideMemberRole = await createRole('tenant-wide-member', [...administration, shared], null)
    const mixed = await createUser('mixed', home, [tenantWideMemberRole, homeAdminRole])
    const mixedToken = await getAuthToken(request, mixed.email, password)
    const mixedTarget = await createUser('mixed-target', home, [])
    const putMixed = (features: string[], scope: string[] | null) =>
      apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: mixedToken, data: { userId: mixedTarget.id, features, organizations: scope },
      })
    expect((await putMixed([homeOnly], null)).status()).toBe(403)
    expect((await putMixed([shared], null)).status()).toBe(200)
  } finally {
    for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
    for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
    for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
  }
})
