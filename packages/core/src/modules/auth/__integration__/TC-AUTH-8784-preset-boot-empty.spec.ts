import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'search'],
  optionalModules: ['attachments'],
  requiredEnvVars: ['OM_PRESET_BOOT'],
}

test('the Empty preset can provision a user and open global search', async ({ page, request }) => {
  test.skip(process.env.OM_PRESET_BOOT !== 'empty', 'Covers the Empty starter preset')
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenScope(token)
  const stamp = randomUUID().slice(0, 8)
  const email = `qa-empty-${stamp}@example.invalid`
  let roleId: string | null = null
  let userId: string | null = null

  try {
    roleId = await createRoleFixture(request, token, { name: `qa-empty-${stamp}`, tenantId })
    userId = await createUserFixture(request, token, {
      email,
      password: `Preset-TestOnly-${stamp}!`,
      organizationId,
      roles: [roleId],
    })
    const users = await apiRequest(request, 'GET', `/api/auth/users?id=${userId}`, { token })
    expect(users.status()).toBe(200)
    expect(await users.json()).toMatchObject({ items: [expect.objectContaining({ id: userId, email, roleIds: [roleId] })] })

    await login(page, 'superadmin')
    await expect(page.getByRole('button', { name: 'Open global search' })).toBeVisible()
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.getByRole('combobox', { name: 'Search', exact: true })).toBeFocused()
  } finally {
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
  }
})

test('the Empty preset omits Attachments and locks organization branding to the default Open Mercato logo', async ({ page, request }) => {
  test.skip(process.env.OM_PRESET_BOOT !== 'empty', 'Covers the Empty starter preset')
  const token = await getAuthToken(request, 'superadmin')
  const { organizationId } = getTokenScope(token)
  const logoUrl = `https://example.com/open-mercato/empty-branding-${randomUUID().slice(0, 8)}.svg`

  const navResponse = await apiRequest(request, 'GET', '/api/auth/admin/nav', {
    token,
    headers: { cookie: `om_selected_org=${organizationId}` },
  })
  expect(navResponse.status()).toBe(200)
  const navBody = await navResponse.json() as {
    brand?: unknown
    groups?: Array<{ id?: string; items?: Array<{ href?: string }> }>
    settingsSections?: Array<{ items?: Array<{ href?: string }> }>
  }
  const navHrefs = (navBody.groups ?? []).flatMap((group) => (group.items ?? []).map((item) => item.href ?? ''))
  const settingsHrefs = (navBody.settingsSections ?? []).flatMap((section) => (section.items ?? []).map((item) => item.href ?? ''))
  expect(navHrefs.some((href) => href.includes('/backend/attachments'))).toBe(false)
  expect((navBody.groups ?? []).some((group) => group.id === 'attachments.nav.group')).toBe(false)
  expect(settingsHrefs.includes('/backend/directory/branding')).toBe(false)
  expect(navBody.brand).toBeNull()

  const attachmentsList = await apiRequest(request, 'GET', '/api/attachments', { token })
  expect(attachmentsList.status()).toBe(404)

  const brandingPut = await apiRequest(request, 'PUT', '/api/directory/organization-branding', {
    token,
    headers: { cookie: `om_selected_org=${organizationId}` },
    data: { logoUrl, logoPreserveAspectRatio: false },
  })
  expect(brandingPut.status()).toBe(403)

  const attachmentRequests: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/api/attachments')) {
      attachmentRequests.push(`${req.method()} ${req.url()}`)
    }
  })

  await login(page, 'superadmin')
  await page.goto('/backend/directory/branding', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Organization branding' })).toBeVisible()
  await expect(page.getByText(/default Open Mercato logo is used while the Attachments module is disabled/i)).toBeVisible()
  await expect(page.locator('#organization-logo-file')).toHaveCount(0)
  await expect(page.locator('#organization-logo-url')).toHaveCount(0)
  await expect(page.locator('#organization-logo-preserve-aspect-ratio')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Save branding' })).toHaveCount(0)
  expect(attachmentRequests).toEqual([])
})
