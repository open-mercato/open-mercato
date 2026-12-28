import { expect, test, type Page, type Request } from '@playwright/test'
import { randomBytes, randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory'] }

function trackRequests(page: Page) {
  const rolesRequests: string[] = []
  const usersRequests: URL[] = []
  const onRequest = (req: Request) => {
    const url = new URL(req.url())
    if (url.pathname === '/api/auth/roles') rolesRequests.push(url.toString())
    if (url.pathname === '/api/auth/users' && req.method() === 'GET') usersRequests.push(url)
  }
  page.on('request', onRequest)
  return { rolesRequests, usersRequests, stop: () => page.off('request', onRequest) }
}

test('Users list gates the optional role filter on auth.roles.list for real narrow readers (#8481)', async ({ page, request, baseURL }) => {
  const appUrl = expectId(baseURL, 'Playwright should have an app URL')
  const superadminToken = await getAuthToken(request, 'superadmin')
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const stamp = randomUUID().slice(0, 8)
  const prefix = `qa-8481-${stamp}`
  const password = `Aa1!${randomBytes(20).toString('hex')}`
  const memberEmail = `${prefix}-member@example.com`
  const otherEmail = `${prefix}-other@example.com`
  const readerEmail = `${prefix}-reader@example.com`
  const roleReaderEmail = `${prefix}-role-reader@example.com`
  const userIds: string[] = []
  let roleId: string | null = null

  try {
    roleId = await createRoleFixture(request, superadminToken, { name: `QA 8481 filter ${stamp}`, tenantId })
    userIds.push(await createUserFixture(request, superadminToken, { email: memberEmail, password, organizationId, roles: [roleId] }))
    userIds.push(await createUserFixture(request, superadminToken, { email: otherEmail, password, organizationId, roles: [] }))
    const readerId = await createUserFixture(request, superadminToken, { email: readerEmail, password, organizationId, roles: [] })
    userIds.push(readerId)
    await setUserAclVisibility(request, superadminToken, {
      userId: readerId,
      organizations: [organizationId],
      features: ['auth.users.list', 'directory.organizations.view'],
    })
    const roleReaderId = await createUserFixture(request, superadminToken, { email: roleReaderEmail, password, organizationId, roles: [] })
    userIds.push(roleReaderId)
    await setUserAclVisibility(request, superadminToken, {
      userId: roleReaderId,
      organizations: [organizationId],
      features: ['auth.users.list', 'auth.roles.list', 'directory.organizations.view'],
    })

    const readerToken = await getAuthToken(request, readerEmail, password)
    const roleReaderToken = await getAuthToken(request, roleReaderEmail, password)
    const deniedRoles = await apiRequest(request, 'GET', '/api/auth/roles?page=1&pageSize=20', { token: readerToken })
    expect(deniedRoles.status(), 'reader without auth.roles.list must stay denied on the roles API').toBe(403)
    const allowedRoles = await apiRequest(request, 'GET', '/api/auth/roles?page=1&pageSize=20', { token: roleReaderToken })
    expect(allowedRoles.status(), 'reader with auth.roles.list can list roles').toBe(200)

    const usersPath = `/backend/users?search=${encodeURIComponent(prefix)}&roleId=${encodeURIComponent(roleId)}`
    const memberCell = page.getByText(memberEmail, { exact: true })
    const otherCell = page.getByText(otherEmail, { exact: true })
    const accessDenied = page.getByText(/Access denied/i)

    await acknowledgeGlobalNotices(page, appUrl)
    await setAuthSessionCookies(page, readerToken, { baseUrl: appUrl })
    const readerTracker = trackRequests(page)
    const readerUsersLoaded = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/auth/users' && res.request().method() === 'GET')
    await page.goto(usersPath)
    expect((await readerUsersLoaded).status()).toBe(200)
    await expect(memberCell).toBeVisible()
    await expect(otherCell).toBeVisible()
    await expect(accessDenied).toHaveCount(0)
    await page.waitForLoadState('load')
    await expect(accessDenied).toHaveCount(0)
    readerTracker.stop()
    expect(readerTracker.rolesRequests).toEqual([])
    const settledReaderRequest = readerTracker.usersRequests.at(-1)
    expect(settledReaderRequest, 'reader should load the Users list').toBeTruthy()
    expect(settledReaderRequest?.searchParams.getAll('roleId')).toEqual([])

    await page.context().clearCookies()
    await acknowledgeGlobalNotices(page, appUrl)
    await setAuthSessionCookies(page, roleReaderToken, { baseUrl: appUrl })
    const roleReaderTracker = trackRequests(page)
    const roleOptionsLoaded = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/auth/roles')
    await page.goto(usersPath)
    expect((await roleOptionsLoaded).status()).toBe(200)
    await expect(memberCell).toBeVisible()
    await expect(otherCell).toHaveCount(0)
    await expect(accessDenied).toHaveCount(0)
    roleReaderTracker.stop()
    const scopedUsersRequests = roleReaderTracker.usersRequests.filter((url) => url.searchParams.getAll('roleId').includes(roleId as string))
    expect(scopedUsersRequests.length).toBeGreaterThan(0)
  } finally {
    for (const userId of userIds.reverse()) await deleteUserIfExists(request, superadminToken, userId)
    await deleteRoleIfExists(request, superadminToken, roleId)
  }
})
