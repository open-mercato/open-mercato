import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['search'] }

test('full-text diagnostics, settings persistence, and search routes agree on the active provider', async ({ request, page }) => {
  const anonymous = await request.get('/api/search/settings/fulltext')
  expect(anonymous.status()).toBe(401)

  const token = await getAuthToken(request, 'admin')
  const [detail, aggregate, initialGlobal] = await Promise.all([
    apiRequest(request, 'GET', '/api/search/settings/fulltext', { token }),
    apiRequest(request, 'GET', '/api/search/settings', { token }),
    apiRequest(request, 'GET', '/api/search/settings/global-search', { token }),
  ])
  expect(detail.ok()).toBe(true)
  expect(aggregate.ok()).toBe(true)
  expect(initialGlobal.ok()).toBe(true)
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

  // Verify global search strategy persistence + optimistic-lock 409 conflict, then restore
  const savedGlobal = await initialGlobal.json() as {
    enabledStrategies: string[]
    updatedAt: string | null
  }
  const nextStrategies = savedGlobal.enabledStrategies.includes('tokens')
    ? ['tokens']
    : ['tokens', ...savedGlobal.enabledStrategies]
  let latestUpdatedAt = savedGlobal.updatedAt
  try {
    const updateRes = await apiRequest(request, 'POST', '/api/search/settings/global-search', {
      token,
      headers: {
        [OPTIMISTIC_LOCK_HEADER_NAME]: savedGlobal.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
      data: { enabledStrategies: nextStrategies },
    })
    expect(updateRes.ok()).toBe(true)
    const updatedBody = await updateRes.json() as { ok: boolean; updatedAt: string | null }
    expect(updatedBody.ok).toBe(true)
    latestUpdatedAt = updatedBody.updatedAt

    const staleRes = await apiRequest(request, 'POST', '/api/search/settings/global-search', {
      token,
      headers: {
        [OPTIMISTIC_LOCK_HEADER_NAME]: '2000-01-01T00:00:00.000Z',
      },
      data: { enabledStrategies: savedGlobal.enabledStrategies },
    })
    expect(staleRes.status()).toBe(409)
  } finally {
    await apiRequest(request, 'POST', '/api/search/settings/global-search', {
      token,
      headers: latestUpdatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: latestUpdatedAt } : undefined,
      data: { enabledStrategies: savedGlobal.enabledStrategies },
    })
  }

  for (const endpoint of ['/api/search/search', '/api/search/search/global']) {
    const response = await apiRequest(request, 'GET', `${endpoint}?q=fulltext-provider-probe`, { token })
    expect(response.ok()).toBe(true)
  }

  const cancelRes = await apiRequest(request, 'POST', '/api/search/reindex/cancel', { token })
  expect([200, 503]).toContain(cancelRes.status())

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
