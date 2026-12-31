import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory'] }

test('a cross-tenant user ACL write refreshes guarded routes and organization visibility for the existing session', async ({ request }) => {
  const actor = await getAuthToken(request, 'superadmin')
  const stamp = randomUUID()
  const tenants: string[] = []
  const organizations: string[] = []
  const users: string[] = []
  const directory = 'directory.organizations.view'
  const listUsers = 'auth.users.list'

  const createOrg = async (tenantId: string, name: string) => {
    const id = await createOrganizationFixture(request, actor, { tenantId, name: `${name} ${stamp}` })
    organizations.push(id)
    return id
  }

  const createReader = async (name: string) => {
    const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: actor, data: { name: `ACL ${name} ${stamp}` },
    })
    expect(response.status()).toBe(201)
    const tenantId = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Tenant fixture has an id')
    tenants.push(tenantId)
    expect(tenantId).not.toBe(getTokenContext(actor).tenantId)
    const organizationId = await createOrg(tenantId, name)
    const email = `acl-${name}-${stamp}@example.com`
    const password = `Test-${randomUUID()}!`
    const userId = await createUserFixture(request, actor, { email, password, organizationId, roles: [] })
    users.push(userId)
    const write = async (token: string, features: string[], allowed: string[]) => {
      const result = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token, data: { userId, tenantId, organizations: allowed, features },
      })
      return result.status()
    }
    expect(await write(actor, [directory], [organizationId])).toBe(200)
    const token = await withCredentialIsolatedRequest((context) => getAuthToken(context, email, password))
    expect(getTokenContext(token)).toEqual({ tenantId, organizationId })
    const check = async (status: number, visible: string[]) => {
      const list = await apiRequest(request, 'GET', '/api/auth/users?pageSize=1', { token })
      expect(list.status()).toBe(status)
      const orgs = await apiRequest(request, 'GET', '/api/directory/organizations?view=options', { token })
      expect(orgs.status()).toBe(200)
      const body = await readJsonSafe<{ items: Array<{ id: string }> }>(orgs)
      expect(body?.items.map((item) => item.id).sort()).toEqual([...visible].sort())
    }
    return { tenantId, organizationId, token, write, check }
  }

  try {
    const target = await createReader('target')
    const control = await createReader('control')
    const extra = await createOrg(target.tenantId, 'extra')
    const expanded = [target.organizationId, extra]
    await target.check(403, [target.organizationId])
    await control.check(403, [control.organizationId])
    expect(await target.write(target.token, [directory, listUsers], expanded)).toBe(403)
    expect(await target.write(actor, [directory, listUsers], expanded)).toBe(200)
    await target.check(200, expanded)
    await control.check(403, [control.organizationId])
    expect(await target.write(actor, [directory], [target.organizationId])).toBe(200)
    await target.check(403, [target.organizationId])
  } finally {
    for (const id of users) await deleteUserIfExists(request, actor, id)
    for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, actor, id)
    for (const id of tenants) await deleteGeneralEntityIfExists(request, actor, '/api/directory/tenants', id)
  }
})
