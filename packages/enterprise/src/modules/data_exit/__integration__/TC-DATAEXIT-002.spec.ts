import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-DATAEXIT-002: a tenant admin without data_exit features gets 403 and no menu entry.
 * data_exit grants only superadmin by default.
 */
test.describe('TC-DATAEXIT-002: data exit is superadmin-only by default', () => {
  test.describe.configure({ timeout: 120_000 })

  test('admin gets 403 from the API and does not see the settings entry', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const list = await apiRequest(request, 'GET', '/api/data_exit/runs', { token })
    expect(list.status()).toBe(403)
    const create = await apiRequest(request, 'POST', '/api/data_exit/runs', { token, data: { mode: 'encrypted' } })
    expect(create.status()).toBe(403)

    await login(page, 'admin')
    await page.goto('/backend/settings', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
    await expect(page.locator('a[href="/backend/config/data-exit"]')).toHaveCount(0)
  })
})
