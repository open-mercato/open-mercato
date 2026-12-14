import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

export const integrationMeta = { dependsOnModules: ['search'] }

test('full-text diagnostics and search routes agree on the active provider', async ({ request, page }) => {
  const anonymous = await request.get('/api/search/settings/fulltext')
  expect(anonymous.status()).toBe(401)

  const token = await getAuthToken(request, 'admin')
  const [detail, aggregate] = await Promise.all([
    apiRequest(request, 'GET', '/api/search/settings/fulltext', { token }),
    apiRequest(request, 'GET', '/api/search/settings', { token }),
  ])
  expect(detail.ok()).toBe(true)
  expect(aggregate.ok()).toBe(true)
  const diagnostics = await detail.json()
  expect((await aggregate.json()).settings.fulltextConfigured).toBe(diagnostics.configured)
  expect(['legacy', 'explicit', 'none']).toContain(diagnostics.selection.source)
  if (diagnostics.configured) {
    expect(diagnostics.activeDriver.id).toBeTruthy()
    expect(['ready', 'unavailable']).toContain(diagnostics.activeDriver.status)
    expect(diagnostics.drivers[0].id).toBe(diagnostics.activeDriver.id)
  } else {
    expect(diagnostics.activeDriver).toBeNull()
  }

  for (const endpoint of ['/api/search/search', '/api/search/search/global']) {
    const response = await apiRequest(request, 'GET', `${endpoint}?q=fulltext-provider-probe`, { token })
    expect(response.ok()).toBe(true)
  }

  await login(page, 'admin')
  await page.goto('/backend/config/search')
  await expect(page.getByRole('heading', { name: 'Search Settings' })).toBeVisible()
  const fulltext = page.getByRole('heading', { name: /Full.?text Search/i }).locator('..')
  await expect(fulltext.getByText(/^Driver:/)).toBeVisible()
  if (diagnostics.activeDriver) {
    await expect(fulltext.getByText(diagnostics.activeDriver.label, { exact: false }).first()).toBeVisible()
  }
  await fulltext.getByRole('tab', { name: 'Index Management' }).click()
  if (!diagnostics.configured) {
    await expect(fulltext.getByText('Fulltext search is not configured.')).toBeVisible()
  }
})
