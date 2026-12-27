import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  getAuthToken,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { loginViaApi } from './helpers/securityFixtures'

async function setSessionCookie(page: Page, token: string, baseURL: string): Promise<void> {
  await page.context().addCookies([{
    name: 'auth_token',
    value: token,
    url: baseURL,
    sameSite: 'Lax',
    httpOnly: true,
  }])
}

async function waitForInjectionRegistryReady(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const version = (window as { __openMercatoCoreInjectionRegistryVersion__?: number }).__openMercatoCoreInjectionRegistryVersion__
    return typeof version === 'number' && version > 0
  })
}

async function provisionScopedUser(
  request: APIRequestContext,
  adminToken: string,
  input: { label: string; features: string[] },
) {
  const { organizationId, tenantId } = getTokenContext(adminToken)
  const suffix = randomUUID().slice(0, 8)
  const roleName = `qa-sec-menu-${input.label}-${suffix}`
  const email = `qa-sec-menu-${input.label}-${suffix}@acme.com`
  const password = `QaSec1!${suffix}`
  const roleId = await createRoleFixture(request, adminToken, { name: roleName, tenantId })
  await setRoleAclFeatures(request, adminToken, { roleId, features: input.features })
  const userId = await createUserFixture(request, adminToken, {
    email,
    password,
    organizationId,
    roles: [roleName],
    name: `QA Security Menu ${input.label}`,
  })
  return { roleId, userId, email, password }
}

test('TC-SEC-024: renders Security & MFA once in the profile dropdown and links to /backend/profile/security', async ({
  page,
  request,
  baseURL,
}, testInfo) => {
  if (!baseURL) throw new Error('[internal] Browser integration tests require a base URL')
  const adminToken = await getAuthToken(request, 'admin')
  let roleId: string | null = null
  let userId: string | null = null

  try {
    const user = await provisionScopedUser(request, adminToken, {
      label: 'allowed',
      features: ['security.profile.view'],
    })
    roleId = user.roleId
    userId = user.userId

    const { token } = await loginViaApi(request, user.email, user.password)
    await setSessionCookie(page, token, baseURL)
    // Legacy change-password route redirects to /backend/profile/security in enterprise security builds.
    await page.goto('/backend/profile/change-password')
    await expect(page).toHaveURL(/\/backend\/profile\/security$/)
    await waitForInjectionRegistryReady(page)

    const sectionSidebar = page.getByTestId('appshell-section-sidebar')
    await expect(sectionSidebar).toBeVisible()
    const directSecurityLinks = sectionSidebar.locator('a[href="/backend/profile/security"]')
    await expect(directSecurityLinks).toHaveCount(1)
    await expect(directSecurityLinks.first()).toContainText('Security & MFA')
    await expect(page.locator('aside a[href="/backend/profile/security"]')).toHaveCount(1)
    await testInfo.attach('Profile sidebar with single /backend/profile/security link', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })

    await page.getByTestId('profile-dropdown-trigger').click()
    const dropdown = page.getByTestId('profile-dropdown')
    await expect(dropdown).toBeVisible()
    await expect(dropdown.getByRole('menuitem', { name: 'Logout' })).toBeVisible()

    // Ensure the dead profile-dropdown-security-item widget is not injected alongside the built-in entry.
    await expect(dropdown.locator('[data-menu-item-id="security-profile-security-mfa"]')).toHaveCount(0)
    await expect(dropdown.locator('[role="menuitem"][href="/backend/profile/security"]')).toHaveCount(0)
    const securityMenuItems = dropdown.getByRole('menuitem', { name: 'Security & MFA' })
    await expect(securityMenuItems).toHaveCount(1)
    await testInfo.attach('Profile dropdown with single Security & MFA item', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })

    await securityMenuItems.first().click()
    await expect(page).toHaveURL(/\/backend\/profile\/security$/)
  } finally {
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})

test('TC-SEC-024: omits /backend/profile/security from sidebar and denies direct access without security.profile.view', async ({
  page,
  request,
  baseURL,
}, testInfo) => {
  if (!baseURL) throw new Error('[internal] Browser integration tests require a base URL')
  const adminToken = await getAuthToken(request, 'admin')
  let roleId: string | null = null
  let userId: string | null = null

  try {
    const user = await provisionScopedUser(request, adminToken, {
      label: 'denied',
      features: [],
    })
    roleId = user.roleId
    userId = user.userId

    const { token } = await loginViaApi(request, user.email, user.password)
    await setSessionCookie(page, token, baseURL)
    await page.goto('/backend/profile/security')
    await waitForInjectionRegistryReady(page)

    await expect(page.getByText('Access Denied')).toBeVisible()
    const sectionSidebar = page.getByTestId('appshell-section-sidebar')
    await expect(sectionSidebar).toBeVisible()
    await expect(sectionSidebar.locator('a[href="/backend/profile/security"]')).toHaveCount(0)
    await expect(page.locator('aside a[href="/backend/profile/security"]')).toHaveCount(0)

    await page.getByTestId('profile-dropdown-trigger').click()
    const dropdown = page.getByTestId('profile-dropdown')
    await expect(dropdown).toBeVisible()
    await expect(dropdown.getByRole('menuitem', { name: 'Logout' })).toBeVisible()
    await expect(dropdown.locator('[data-menu-item-id="security-profile-security-mfa"]')).toHaveCount(0)
    await expect(dropdown.locator('[role="menuitem"][href="/backend/profile/security"]')).toHaveCount(0)
    await testInfo.attach('Profile without security.profile.view', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })
  } finally {
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})
