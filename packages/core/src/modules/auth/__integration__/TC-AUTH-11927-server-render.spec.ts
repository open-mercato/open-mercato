import { randomUUID } from 'node:crypto'
import { expect, test as baseTest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'translations', 'configs'] }

const USERS_PAGE = '/backend/users'
const USERS_PAGE_HANDLE = 'data-component-handle="page:/backend/users"'
const LANGUAGE_PREFERENCES = 'pl, de;q=0.9, en;q=0.8'

type Cleanup = Array<{
  name: string
  remove: (request: APIRequestContext) => Promise<void>
}>

const test = baseTest.extend<{ cleanup: Cleanup }>({
  cleanup: async ({ request }, runTest) => {
    const cleanup: Cleanup = []
    await runTest(cleanup)

    const failures: Error[] = []
    for (const { name, remove } of cleanup.reverse()) {
      try {
        await remove(request)
      } catch (cause) {
        failures.push(new Error(`${name}: ${String(cause)}`, { cause }))
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `Fixture cleanup failed:\n${failures.map((error) => error.message).join('\n')}`)
    }
  },
})

async function removeApiFixture(
  request: APIRequestContext,
  token: string,
  path: string,
  options?: { data?: { id: string }; headers?: Record<string, string> },
): Promise<void> {
  const response = await apiRequest(request, 'DELETE', path, { token, ...options })
  expect(response.status(), `DELETE ${path} should remove the fixture`).toBe(200)
}

async function createTenantStaff(
  request: APIRequestContext,
  adminToken: string,
  locale: 'pl' | 'de',
  cleanup: Cleanup,
) {
  const tag = `qa-render-${locale}-${randomUUID()}`
  const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: adminToken,
    data: { name: tag },
  })
  expect(tenantResponse.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant fixture needs an id')
  cleanup.push({
    name: `tenant ${tenantId}`,
    remove: (cleanupRequest) => removeApiFixture(cleanupRequest, adminToken, `/api/directory/tenants?id=${tenantId}`),
  })

  const organizationId = await createOrganizationFixture(request, adminToken, { name: tag, tenantId })
  const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
  cleanup.push({
    name: `organization ${organizationId}`,
    remove: (cleanupRequest) => removeApiFixture(cleanupRequest, adminToken, '/api/directory/organizations', {
      data: { id: organizationId },
      headers,
    }),
  })
  cleanup.push({
    name: `locale settings for tenant ${tenantId}`,
    remove: () => withClient(async (client) => {
      await client.query(
        'delete from module_configs where module_id = $1 and name = $2 and tenant_id = $3',
        ['translations', 'supported_locales', tenantId],
      )
    }),
  })
  const settings = await apiRequest(request, 'PUT', '/api/translations/locales', {
    token: adminToken,
    headers,
    data: { locales: [locale] },
  })
  expect(settings.status()).toBe(200)
  expect(await settings.json()).toEqual({ locales: [locale] })

  const roleId = await createRoleFixture(request, adminToken, { name: tag, tenantId })
  cleanup.push({
    name: `role ${roleId}`,
    remove: (cleanupRequest) => removeApiFixture(cleanupRequest, adminToken, `/api/auth/roles?id=${roleId}`, { headers }),
  })
  await setRoleAclFeatures(request, adminToken, {
    roleId,
    features: ['auth.users.list'],
    organizations: [organizationId],
  })

  async function createStaffSession(roles: string[]) {
    const email = `${randomUUID()}@example.test`
    const password = `Qa-Render!${randomUUID()}`
    const userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles })
    cleanup.push({
      name: `user ${userId}`,
      remove: (cleanupRequest) => removeApiFixture(cleanupRequest, adminToken, `/api/auth/users?id=${userId}`, { headers }),
    })
    return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
  }

  return {
    allowed: () => createStaffSession([roleId]),
    denied: () => createStaffSession([]),
  }
}

async function renderUsers(token: string, acceptLanguage = LANGUAGE_PREFERENCES) {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.get(USERS_PAGE, {
      headers: {
        'Accept-Language': acceptLanguage,
        Cookie: `auth_token=${token}`,
      },
      maxRedirects: 0,
    })
    return {
      status: response.status(),
      redirect: response.headers().location ?? '',
      html: await response.text(),
    }
  })
}

test('TC-AUTH-11927: backoffice renders isolate tenants, permissions and revoked sessions', async ({ request, cleanup }) => {
  const adminToken = await getAuthToken(request, 'superadmin')
  const tenantA = await createTenantStaff(request, adminToken, 'pl', cleanup)
  const tenantB = await createTenantStaff(request, adminToken, 'de', cleanup)
  const tokenA = await tenantA.allowed()
  const tokenB = await tenantB.allowed()
  const deniedToken = await tenantB.denied()

  const [renderA, renderB] = await Promise.all([renderUsers(tokenA), renderUsers(tokenB)])
  expect(renderA.status).toBe(200)
  expect(renderB.status).toBe(200)
  expect(renderA.html).toContain('<html lang="pl"')
  expect(renderB.html).toContain('<html lang="de"')
  expect(renderA.html).toContain(USERS_PAGE_HANDLE)
  expect(renderB.html).toContain(USERS_PAGE_HANDLE)

  await withCredentialIsolatedRequest(async (isolated) => {
    const response = await isolated.get('/api/auth/admin/nav', {
      headers: { 'Accept-Language': LANGUAGE_PREFERENCES, Cookie: `auth_token=${tokenB}` },
    })
    expect(response.status()).toBe(200)
    const navigation = await response.text()
    expect(navigation).toContain('Benutzer')
    expect(navigation).not.toContain('Użytkownicy')
  })

  const deniedGerman = await renderUsers(deniedToken)
  expect(deniedGerman.status).toBe(200)
  expect(deniedGerman.html).toMatch(/<p[^>]*>Zugriff verweigert<\/p>/)
  expect(deniedGerman.html).not.toContain('Brak dostępu')
  expect(deniedGerman.html).not.toContain(USERS_PAGE_HANDLE)

  const denied = await renderUsers(deniedToken, 'en')
  expect(denied.status).toBe(200)
  expect(denied.html).toMatch(/<p[^>]*>Access Denied<\/p>/)
  expect(denied.html).not.toContain(USERS_PAGE_HANDLE)

  await withCredentialIsolatedRequest(async (isolated) => {
    const logout = await isolated.post('/api/auth/logout', {
      headers: { Authorization: `Bearer ${tokenA}` },
      maxRedirects: 0,
    })
    expect(logout.status()).toBe(303)
  })

  const revoked = await renderUsers(tokenA)
  expect(revoked.html).not.toContain(USERS_PAGE_HANDLE)
  expect(revoked.redirect || revoked.html).toContain('/api/auth/session/refresh?redirect=%2Fbackend%2Fusers')

  const stillAllowed = await renderUsers(tokenB)
  expect(stillAllowed.status).toBe(200)
  expect(stillAllowed.html).toContain('<html lang="de"')
  expect(stillAllowed.html).toContain(USERS_PAGE_HANDLE)
})
