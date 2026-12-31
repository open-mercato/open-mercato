import { randomInt } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AUTH-8466 [P1]: browser coverage for the Users list following the topbar organization
 * switcher (#8466, follow-up of #6883 / #6803).
 *
 * TC-AUTH-065 covers the `GET /api/auth/users` scope only. This spec drives the real Users table
 * and `OrganizationSwitcher`:
 * - a tenant admin switching Org1 → Org2 → All organizations sees exactly the matching users
 * - an explicit user lookup (the edit page's `?id=`) still resolves a user outside the selected org
 * - a user whose ACL is restricted to Org1 is never offered Org2 or "All organizations", and a
 *   forced `__all__` or forged Org2 selection cookie still excludes the Org2 user
 *
 * Fixtures are created through the API, namespaced by a per-run stamp (the Users table is
 * searched by it so seeded users never interfere) and removed in `finally`.
 */

test.use({ trace: 'retain-on-failure', screenshot: 'only-on-failure' })

const ALL_ORGANIZATIONS = '__all__'
const PASSWORD = 'StrongSecret123!'

function baseUrl(): string {
  return process.env.BASE_URL || 'http://localhost:3000'
}

async function openUsersList(page: Page, stamp: string): Promise<void> {
  await page.goto(`/backend/users?search=${encodeURIComponent(stamp)}`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('button', { name: /^Organization:/ }).first()).toBeVisible()
}

async function openOrganizationMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Organization:/ }).first().click()
  await expect(page.getByRole('dialog').last()).toBeVisible()
}

async function switchOrganization(page: Page, optionName: string): Promise<void> {
  await openOrganizationMenu(page)
  await page.getByRole('button', { name: optionName, exact: true }).click()
  await expect(page.getByRole('button', { name: `Organization: ${optionName}` }).first()).toBeVisible()
}

async function expectUsersTable(page: Page, visible: string[], hidden: string[]): Promise<void> {
  for (const email of visible) {
    await expect(page.getByText(email, { exact: true }).first(), `${email} should be listed`).toBeVisible()
  }
  for (const email of hidden) {
    await expect(page.getByText(email, { exact: true }), `${email} must not be listed`).toHaveCount(0)
  }
}

async function setSelectedOrganizationCookie(page: Page, value: string): Promise<void> {
  await page.context().addCookies([{ name: 'om_selected_org', value, url: baseUrl(), sameSite: 'Lax' }])
}

test.describe('TC-AUTH-8466: Users list follows the organization switcher in the browser', () => {
  test('a tenant admin switching Org1, Org2 and All organizations sees the matching users', async ({ page, request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId: homeOrganizationId, tenantId } = getTokenContext(adminToken)
    expectId(homeOrganizationId, 'admin token should carry a home organization')
    expectId(tenantId, 'admin token should carry a tenant')

    const stamp = `qa8466a${Date.now()}${randomInt(1_000_000)}`
    const firstOrganizationName = `QA TC-AUTH-8466 Org1 ${stamp}`
    const secondOrganizationName = `QA TC-AUTH-8466 Org2 ${stamp}`
    const firstEmail = `${stamp}-org1@example.com`
    const secondEmail = `${stamp}-org2@example.com`
    let firstOrganizationId: string | null = null
    let secondOrganizationId: string | null = null
    let firstUserId: string | null = null
    let secondUserId: string | null = null

    try {
      firstOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: firstOrganizationName,
        tenantId,
        parentId: homeOrganizationId,
      })
      secondOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: secondOrganizationName,
        tenantId,
        parentId: homeOrganizationId,
      })
      firstUserId = await createUserFixture(request, adminToken, {
        email: firstEmail,
        password: PASSWORD,
        organizationId: firstOrganizationId,
        roles: [],
      })
      secondUserId = await createUserFixture(request, adminToken, {
        email: secondEmail,
        password: PASSWORD,
        organizationId: secondOrganizationId,
        roles: [],
      })

      await login(page, 'admin')
      await openUsersList(page, stamp)

      await switchOrganization(page, firstOrganizationName)
      await expectUsersTable(page, [firstEmail], [secondEmail])

      await switchOrganization(page, secondOrganizationName)
      await expectUsersTable(page, [secondEmail], [firstEmail])

      await switchOrganization(page, 'All organizations')
      await expectUsersTable(page, [firstEmail, secondEmail], [])

      await switchOrganization(page, firstOrganizationName)
      await expectUsersTable(page, [firstEmail], [secondEmail])

      await page.goto(`/backend/users/${secondUserId}/edit`, { waitUntil: 'domcontentloaded' })
      await expect(
        page.locator('[data-crud-field-id="email"] input').first(),
        'an explicit user lookup should still resolve a user outside the selected organization',
      ).toHaveValue(secondEmail)
    } finally {
      await deleteUserIfExists(request, superadminToken, firstUserId)
      await deleteUserIfExists(request, superadminToken, secondUserId)
      await deleteOrganizationIfExists(request, superadminToken, firstOrganizationId)
      await deleteOrganizationIfExists(request, superadminToken, secondOrganizationId)
    }
  })

  test('a user restricted to Org1 is never offered or shown Org2, even with a forced selection', async ({ page, request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId: homeOrganizationId, tenantId } = getTokenContext(adminToken)
    expectId(homeOrganizationId, 'admin token should carry a home organization')
    expectId(tenantId, 'admin token should carry a tenant')

    const stamp = `qa8466r${Date.now()}${randomInt(1_000_000)}`
    const firstOrganizationName = `QA TC-AUTH-8466 Org1 ${stamp}`
    const secondOrganizationName = `QA TC-AUTH-8466 Org2 ${stamp}`
    const roleName = `qa-tc-auth-8466-${stamp}`
    const restrictedEmail = `${stamp}-restricted@example.com`
    const firstEmail = `${stamp}-org1@example.com`
    const secondEmail = `${stamp}-org2@example.com`
    let firstOrganizationId: string | null = null
    let secondOrganizationId: string | null = null
    let roleId: string | null = null
    let restrictedUserId: string | null = null
    let firstUserId: string | null = null
    let secondUserId: string | null = null

    try {
      firstOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: firstOrganizationName,
        tenantId,
        parentId: homeOrganizationId,
      })
      secondOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: secondOrganizationName,
        tenantId,
        parentId: homeOrganizationId,
      })
      roleId = await createRoleFixture(request, superadminToken, { name: roleName, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['auth.users.list', 'directory.organizations.view'],
        organizations: [firstOrganizationId],
      })
      restrictedUserId = await createUserFixture(request, superadminToken, {
        email: restrictedEmail,
        password: PASSWORD,
        organizationId: firstOrganizationId,
        roles: [roleName],
      })
      firstUserId = await createUserFixture(request, adminToken, {
        email: firstEmail,
        password: PASSWORD,
        organizationId: firstOrganizationId,
        roles: [],
      })
      secondUserId = await createUserFixture(request, adminToken, {
        email: secondEmail,
        password: PASSWORD,
        organizationId: secondOrganizationId,
        roles: [],
      })

      const restrictedToken = await getAuthToken(request, restrictedEmail, PASSWORD)
      await setAuthSessionCookies(page, restrictedToken)
      await openUsersList(page, stamp)
      await expectUsersTable(page, [firstEmail], [secondEmail])

      await openOrganizationMenu(page)
      await expect(page.getByRole('button', { name: firstOrganizationName, exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: secondOrganizationName, exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'All organizations', exact: true })).toHaveCount(0)
      await page.keyboard.press('Escape')

      await setSelectedOrganizationCookie(page, ALL_ORGANIZATIONS)
      await openUsersList(page, stamp)
      await expectUsersTable(page, [firstEmail], [secondEmail])

      await setSelectedOrganizationCookie(page, secondOrganizationId)
      await openUsersList(page, stamp)
      await expectUsersTable(page, [firstEmail], [secondEmail])
    } finally {
      await deleteUserIfExists(request, superadminToken, restrictedUserId)
      await deleteUserIfExists(request, superadminToken, firstUserId)
      await deleteUserIfExists(request, superadminToken, secondUserId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, firstOrganizationId)
      await deleteOrganizationIfExists(request, superadminToken, secondOrganizationId)
    }
  })
})
