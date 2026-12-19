import { expect, test } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCustomerRoleFixture,
  deleteCustomerRoleFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

export const integrationMeta = {
  dependsOnModules: ['customer_accounts', 'staff'],
}

const PORTAL_FEATURES_API = '/api/customer_accounts/admin/portal-features'
const STAFF_PORTAL_FEATURE = 'portal.time_reports.view'
const catalogSchema = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string(), module: z.string() })),
})

test.describe('TC-CACC-PORTAL-FEATURES-001: portal role editor lists module-declared portal features', () => {
  test('the catalog lists portal features granted by other modules and needs customer_accounts.roles.manage', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'GET', PORTAL_FEATURES_API, { token: adminToken })
    expect(response.status()).toBe(200)
    const catalog = catalogSchema.parse(await readJsonSafe(response))
    expect(catalog.items.map((item) => item.id)).toContain(STAFF_PORTAL_FEATURE)
    expect(catalog.items.every((item) => !item.id.includes('*'))).toBe(true)

    const employeeToken = await getAuthToken(request, 'employee')
    const forbidden = await apiRequest(request, 'GET', PORTAL_FEATURES_API, { token: employeeToken })
    expect(forbidden.status()).toBe(403)
  })

  test('the role edit page shows a declared portal feature that is not in the built-in list', async ({ page }) => {
    const token = await getAuthToken(page.request, 'admin')
    let roleId: string | null = null
    try {
      roleId = (await createCustomerRoleFixture(page.request, token)).id

      await login(page, 'admin')
      await page.goto(`/backend/customer_accounts/roles/${roleId}`)

      await expect(page.getByText('Time reports', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText('View time reports', { exact: true })).toBeVisible()
      await expect(page.getByText('View profile', { exact: true })).toBeVisible()
    } finally {
      await deleteCustomerRoleFixture(page.request, token, roleId)
    }
  })
})
