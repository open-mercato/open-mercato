import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'search'],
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

test('the Empty preset omits Attachments and supports URL-only organization branding', async ({ page, request }) => {
  test.skip(process.env.OM_PRESET_BOOT !== 'empty', 'Covers the Empty starter preset')
  const token = await getAuthToken(request, 'superadmin')
  const { organizationId } = getTokenScope(token)
  const logoUrl = `https://example.com/open-mercato/empty-branding-${randomUUID().slice(0, 8)}.svg`

  const navResponse = await apiRequest(request, 'GET', '/api/auth/admin/nav', { token })
  expect(navResponse.status()).toBe(200)
  const navBody = await navResponse.json() as {
    groups?: Array<{ id?: string; items?: Array<{ href?: string }> }>
  }
  const navHrefs = (navBody.groups ?? []).flatMap((group) => (group.items ?? []).map((item) => item.href ?? ''))
  expect(navHrefs.some((href) => href.includes('/backend/attachments'))).toBe(false)
  expect((navBody.groups ?? []).some((group) => group.id === 'attachments.nav.group')).toBe(false)

  const attachmentsList = await apiRequest(request, 'GET', '/api/attachments', { token })
  expect(attachmentsList.status()).toBe(404)

  const attachmentRequests: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/api/attachments')) {
      attachmentRequests.push(`${req.method()} ${req.url()}`)
    }
  })

  try {
    await login(page, 'superadmin')
    await page.goto('/backend/directory/branding', { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Organization branding' })).toBeVisible()
    await expect(page.locator('#organization-logo-file')).toHaveCount(0)
    await expect(page.getByLabel('Logo URL')).toBeVisible()

    await page.getByLabel('Logo URL').fill(logoUrl)
    await page.getByRole('button', { name: 'Save branding' }).click()
    await expect(page.getByText('Organization branding updated').first()).toBeVisible()

    const brandingGet = await apiRequest(request, 'GET', '/api/directory/organization-branding', {
      token,
      headers: { cookie: `om_selected_org=${organizationId}` },
    })
    expect(brandingGet.status()).toBe(200)
    expect(await brandingGet.json()).toMatchObject({ logoUrl })

    await page.getByRole('button', { name: 'Use default logo' }).click()
    await expect(page.getByText('Organization branding updated').first()).toBeVisible()
    expect(attachmentRequests).toEqual([])
  } finally {
    await apiRequest(request, 'PUT', '/api/directory/organization-branding', {
      token,
      headers: { cookie: `om_selected_org=${organizationId}` },
      data: { logoUrl: null, logoPreserveAspectRatio: false },
    }).catch(() => undefined)
  }
})
