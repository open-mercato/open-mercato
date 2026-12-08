import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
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
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'translations', 'configs'] }

const USERS_PAGE = '/backend/users'
const USERS_PAGE_HANDLE = 'data-component-handle="page:/backend/users"'
const LANGUAGE_PREFERENCES = 'pl, de;q=0.9, en;q=0.8'

type Cleanup = Array<() => Promise<void>>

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
  cleanup.push(() => deleteGeneralEntityIfExists(request, adminToken, '/api/directory/tenants', tenantId))

  const organizationId = await createOrganizationFixture(request, adminToken, { name: tag, tenantId })
  cleanup.push(() => deleteOrganizationIfExists(request, adminToken, organizationId))

  cleanup.push(() => withClient(async (client) => {
    await client.query(
      'delete from module_configs where module_id = $1 and name = $2 and tenant_id = $3',
      ['translations', 'supported_locales', tenantId],
    )
  }).catch(() => undefined))
  const settings = await apiRequest(request, 'PUT', '/api/translations/locales', {
    token: adminToken,
    headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
    data: { locales: [locale] },
  })
  expect(settings.status()).toBe(200)
  expect(await settings.json()).toEqual({ locales: [locale] })

  const roleId = await createRoleFixture(request, adminToken, { name: tag, tenantId })
  cleanup.push(() => deleteRoleIfExists(request, adminToken, roleId))
  await setRoleAclFeatures(request, adminToken, {
    roleId,
    features: ['auth.users.list'],
    organizations: [organizationId],
  })

  async function createStaffSession(roles: string[]) {
    const email = `${randomUUID()}@example.test`
    const password = `Qa-Render!${randomUUID()}`
    const userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles })
    cleanup.push(() => deleteUserIfExists(request, adminToken, userId))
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

test('TC-AUTH-11927: backoffice renders isolate tenants, permissions and revoked sessions', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'superadmin')
  const cleanup: Cleanup = []
  try {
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
  } finally {
    for (const remove of cleanup.reverse()) await remove()
  }
})
