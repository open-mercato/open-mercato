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

test('TC-SEC-024: renders Security & MFA once in profile dropdown and sidebar for permitted users', async ({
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
    await page.goto('/backend/profile/change-password')
    await waitForInjectionRegistryReady(page)

    await page.getByTestId('profile-dropdown-trigger').click()
    const dropdown = page.getByTestId('profile-dropdown')
    await expect(dropdown).toBeVisible()
    await expect(dropdown.getByRole('menuitem', { name: 'Change Password' })).toBeVisible()
    await expect(dropdown.getByRole('menuitem', { name: 'Sign Out' })).toBeVisible()

    const dropdownItems = dropdown.locator('[role="menuitem"][href="/backend/profile/security"]')
    await expect(dropdownItems).toHaveCount(1)
    await expect(dropdownItems.first()).toHaveAttribute('data-menu-item-id', 'security-profile-security-mfa')
    await expect(dropdownItems.first()).toContainText('Security & MFA')
    await expect(dropdownItems.first().locator('svg')).toHaveCount(1)

    const order = await dropdown.locator('[role="menuitem"]').evaluateAll((items) =>
      items.map((item) => item.textContent?.trim() ?? ''),
    )
    const securityIndex = order.findIndex((text) => text.includes('Security & MFA'))
    const signOutIndex = order.findIndex((text) => text.includes('Sign Out'))
    expect(securityIndex).toBeGreaterThanOrEqual(0)
    expect(signOutIndex).toBeGreaterThan(securityIndex)

    await testInfo.attach('Profile dropdown with Security & MFA', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })

    await dropdownItems.first().click()
    await expect(page).toHaveURL(/\/backend\/profile\/security$/)

    const sectionSidebar = page.getByTestId('appshell-section-sidebar')
    const sectionLinks = sectionSidebar.locator('a[href="/backend/profile/security"]')
    await expect(sectionLinks).toHaveCount(1)
    await expect(sectionLinks.first()).toContainText('Security & MFA')
    await expect(page.locator('aside a[href="/backend/profile/security"]')).toHaveCount(1)
    await testInfo.attach('Profile sidebar with Security & MFA', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })
  } finally {
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})

test('TC-SEC-024: hides Security & MFA from profile dropdown and sidebar without security.profile.view', async ({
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
    await page.goto('/backend/profile/change-password')
    await waitForInjectionRegistryReady(page)

    const sectionSidebar = page.getByTestId('appshell-section-sidebar')
    await expect(sectionSidebar).toBeVisible()
    await expect(sectionSidebar.getByRole('link', { name: 'Change Password' })).toBeVisible()
    await expect(sectionSidebar.locator('a[href="/backend/profile/security"]')).toHaveCount(0)
    await expect(page.locator('aside a[href="/backend/profile/security"]')).toHaveCount(0)

    await page.getByTestId('profile-dropdown-trigger').click()
    const dropdown = page.getByTestId('profile-dropdown')
    await expect(dropdown).toBeVisible()
    await expect(dropdown.getByRole('menuitem', { name: 'Change Password' })).toBeVisible()
    await expect(dropdown.getByRole('menuitem', { name: 'Sign Out' })).toBeVisible()
    await expect(dropdown.locator('[role="menuitem"][href="/backend/profile/security"]')).toHaveCount(0)
    await expect(dropdown.getByRole('menuitem', { name: 'Security & MFA' })).toHaveCount(0)
    await testInfo.attach('Profile dropdown without security.profile.view', {
      body: await page.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    })
  } finally {
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})
