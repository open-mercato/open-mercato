import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customers'] }

async function createOrg(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  name: string,
  parentId?: string | null,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/organizations', {
    token,
    data: {
      name,
      parentId: parentId ?? null,
      isActive: true,
    },
  })
  expect(response.status(), `POST /api/directory/organizations (${name}) should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string; organizationId?: string }>(response)
  return expectId(body?.id ?? body?.organizationId, 'Organization creation response should return id')
}

async function deleteOrgIfExists(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  orgId: string | null,
): Promise<void> {
  if (!orgId) return
  try {
    await apiRequest(request, 'DELETE', `/api/directory/organizations?id=${encodeURIComponent(orgId)}`, { token })
  } catch {
    // ignore cleanup failures
  }
}

async function loginForToken(
  request: Parameters<typeof apiRequest>[0],
  email: string,
  password: string,
): Promise<string> {
  const response = await request.post('/api/auth/login', {
    form: { email, password },
  })
  expect(response.status(), `POST /api/auth/login (${email}) should return 200`).toBe(200)
  const body = await readJsonSafe<{ token?: string }>(response)
  return expectId(body?.token, 'Login response should return token')
}

test.describe('TC-AUTH-7369: Parent-restricted user ACL inherits descendant child organizations', () => {
  test('allows features in parent and child organizations while denying unrelated sibling organizations', async ({ request }) => {
    const adminToken = await withCredentialIsolatedRequest((admin) => getAuthToken(admin, 'admin'))
    const { tenantId } = getTokenContext(adminToken)
    const stamp = Date.now()
    const password = 'QaValid1!Pass'
    const email = `qa-tc-auth-7369-${stamp}@example.com`

    let parentOrgId: string | null = null
    let childOrgId: string | null = null
    let siblingOrgId: string | null = null
    let siblingPersonId: string | null = null
    let userId: string | null = null

    try {
      parentOrgId = await createOrg(request, adminToken, `QA 7369 Parent ${stamp}`)
      childOrgId = await createOrg(request, adminToken, `QA 7369 Child ${stamp}`, parentOrgId)
      siblingOrgId = await createOrg(request, adminToken, `QA 7369 Sibling ${stamp}`)

      const siblingRecord = await apiRequest(request, 'POST', '/api/customers/people', {
        token: adminToken,
        headers: { cookie: `om_selected_org=${siblingOrgId}` },
        data: { organizationId: siblingOrgId, firstName: 'Sibling', lastName: String(stamp), displayName: `Sibling ${stamp}` },
      })
      expect(siblingRecord.status()).toBe(201)
      const created = await readJsonSafe<{ entityId?: string; id?: string }>(siblingRecord)
      siblingPersonId = expectId(created?.entityId ?? created?.id, 'sibling fixture id')
      const siblingPath = `/api/customers/people?ids=${encodeURIComponent(siblingPersonId)}`
      const adminRead = await apiRequest(request, 'GET', siblingPath, {
        token: adminToken,
        headers: { cookie: `om_selected_org=${siblingOrgId}` },
      })
      expect(adminRead.status()).toBe(200)
      expect(await adminRead.text()).toContain(siblingPersonId)

      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: parentOrgId,
        roles: ['employee'],
        name: `QA 7369 User ${stamp}`,
      })

      const aclRes = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: adminToken,
        data: {
          userId,
          tenantId,
          isSuperAdmin: false,
          features: ['auth.users.list', 'customers.people.view'],
          organizations: [parentOrgId],
        },
      })
      expect(aclRes.ok(), `PUT /api/auth/users/acl failed with ${aclRes.status()}`).toBe(true)

      const userToken = await withCredentialIsolatedRequest((loginRequest) => loginForToken(loginRequest, email, password))

      // Parent selected: allowed
      const parentCheck = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token: userToken,
        headers: { cookie: `om_selected_org=${parentOrgId}` },
        data: { features: ['auth.users.list', 'customers.people.view'] },
      })
      expect(parentCheck.status()).toBe(200)
      expect(await readJsonSafe(parentCheck)).toMatchObject({ ok: true })

      // Child selected (descendant of Parent): allowed (#7369)
      const childCheck = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token: userToken,
        headers: { cookie: `om_selected_org=${childOrgId}` },
        data: { features: ['auth.users.list', 'customers.people.view'] },
      })
      expect(childCheck.status()).toBe(200)
      expect(await readJsonSafe(childCheck)).toMatchObject({ ok: true })

      const childUsers = await apiRequest(request, 'GET', '/api/auth/users?pageSize=1', {
        token: userToken,
        headers: { cookie: `om_selected_org=${childOrgId}` },
      })
      expect(childUsers.status()).toBe(200)

      const childPeople = await apiRequest(request, 'GET', '/api/customers/people?pageSize=1', {
        token: userToken,
        headers: { cookie: `om_selected_org=${childOrgId}` },
      })
      expect(childPeople.status()).toBe(200)

      const siblingPeople = await apiRequest(request, 'GET', siblingPath, {
        token: userToken,
        headers: { cookie: `om_selected_org=${siblingOrgId}` },
      })
      if (siblingPeople.status() === 200) {
        expect(await readJsonSafe(siblingPeople)).toMatchObject({ items: [], total: 0 })
      } else {
        expect([403, 422]).toContain(siblingPeople.status())
      }

      const siblingUsers = await apiRequest(request, 'GET', `/api/auth/users?pageSize=10&organizationId=${encodeURIComponent(siblingOrgId)}`, {
        token: userToken,
        headers: { cookie: `om_selected_org=${siblingOrgId}` },
      })
      if (siblingUsers.status() === 200) {
        const siblingUsersBody = await readJsonSafe<{ items?: Array<{ organizationId?: string | null }> }>(siblingUsers)
        expect((siblingUsersBody?.items ?? []).some((item) => item.organizationId === siblingOrgId)).toBe(false)
      } else {
        expect([403, 422]).toContain(siblingUsers.status())
      }

      const switcherRes = await apiRequest(request, 'GET', '/api/directory/organization-switcher', {
        token: userToken,
      })
      expect(switcherRes.status()).toBe(200)
      const switcherText = await switcherRes.text()
      expect(switcherText).toContain(parentOrgId)
      expect(switcherText).toContain(childOrgId)
      expect(switcherText).not.toContain(siblingOrgId)
    } finally {
      if (siblingPersonId) await apiRequest(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(siblingPersonId)}`, {
        token: adminToken, headers: { cookie: `om_selected_org=${siblingOrgId}` },
      })
      await deleteUserIfExists(request, adminToken, userId)
      await deleteOrgIfExists(request, adminToken, childOrgId)
      await deleteOrgIfExists(request, adminToken, parentOrgId)
      await deleteOrgIfExists(request, adminToken, siblingOrgId)
    }
  })
})
