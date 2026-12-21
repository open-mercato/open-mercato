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
    const anonymous = await request.get(PORTAL_FEATURES_API)
    expect(anonymous.status()).toBe(401)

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

  test('the role edit page saves and revokes a module-declared feature', async ({ page }) => {
    const token = await getAuthToken(page.request, 'admin')
    let roleId: string | null = null
    try {
      roleId = (await createCustomerRoleFixture(page.request, token)).id

      await login(page, 'admin')
      const roleDetail = `/backend/customer_accounts/roles/${roleId}`
      await page.goto(roleDetail)

      await expect(page.getByText('Time reports', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText('View profile', { exact: true })).toBeVisible()
      await expect(page.getByText('Manage account', { exact: true })).toBeVisible()
      await expect(page.getByText('View catalog', { exact: true })).toBeVisible()

      const timeReports = page.getByRole('checkbox', { name: /^View time reports/ })
      const roleForm = page.locator('form').filter({ has: timeReports })
      const save = roleForm.getByRole('button', { name: 'Save', exact: true })
      await expect(timeReports).not.toBeChecked()
      await timeReports.check()
      await save.click()
      await expect(page).toHaveURL(/\/backend\/customer_accounts\/roles$/)

      await page.goto(roleDetail)
      await expect(timeReports).toBeChecked()
      await timeReports.uncheck()
      await save.click()
      await expect(page).toHaveURL(/\/backend\/customer_accounts\/roles$/)

      await page.goto(roleDetail)
      await expect(timeReports).not.toBeChecked()
    } finally {
      await deleteCustomerRoleFixture(page.request, token, roleId)
    }
  })
})
