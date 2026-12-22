import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-DB2-024: a user who can see deals lands on the CRM view, with the brief listed second.
 *
 * Signs in through the login form as a user created for the test and checks what the dashboard
 * opens on: the CRM view with its composed blocks, first in the view switcher, the brief right
 * after it.
 *
 * Self-contained: the role and the user are created here and removed in `finally`.
 */

const FEATURES = [
  'dashboards.view',
  'dashboards.configure',
  'dashboards.catalog.view',
  'dashboards.insights.view',
  'analytics.view',
  'customers.deals.view',
  'customers.people.view',
  'customers.widgets.todos',
  'customers.widgets.next-interactions',
  'customers.widgets.new-customers',
  'customers.widgets.new-deals',
]

test.describe('TC-DB2-024: CRM view as the starting view', () => {
  test('TC-DB2-024: the dashboard opens on the CRM view and lists the brief second', async ({ page, request }) => {
    test.setTimeout(300_000)
    page.setDefaultTimeout(30_000)
    const stamp = Date.now()
    const email = `qa-tc-db2-024-${stamp}@example.com`
    const password = `Qa-${randomUUID()}`
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    let superadminToken: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      const scopeResponse = await apiRequest(request, 'GET', '/api/dashboards/layout', { token: superadminToken })
      const scope = (await readJsonSafe<{ context?: { organizationId?: string | null; tenantId?: string | null } }>(scopeResponse))?.context ?? {}
      const organizationId = scope.organizationId ?? ''
      expect(organizationId, 'the caller should have an organization').not.toBe('')

      roleId = await createRoleFixture(request, superadminToken, { name: `QA TC-DB2-024 ${stamp}`, tenantId: scope.tenantId ?? '' })
      await setRoleAclFeatures(request, superadminToken, { roleId, features: FEATURES })
      userId = await createUserFixture(request, superadminToken, { email, password, organizationId, roles: [roleId], name: 'QA TC-DB2-024' })

      await page.context().addCookies([
        { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
        { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' },
      ])
      await page.goto('/login', { waitUntil: 'domcontentloaded' })
      await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible' })
      await page.getByLabel('Email').fill(email)
      await expect(page.getByLabel('Email')).toHaveValue(email)
      const passwordInput = page.getByLabel('Password', { exact: true }).first()
      await passwordInput.fill(password)
      await passwordInput.press('Enter')
      await page.waitForURL(/\/backend(?:\/.*)?$/, { timeout: 90_000 })

      const switcher = page.locator('[data-slot=view-switcher]')
      await expect(switcher).toContainText('CRM', { timeout: 90_000 })
      for (const title of ['Open pipeline', 'Deals created', 'Won deals', 'Deals by owner']) {
        await expect(page.getByText(title, { exact: true }).first(), `the CRM view shows "${title}"`).toBeVisible()
      }
      await expect(page.locator('[data-slot=view-filter-row]'), 'the CRM view can be filtered').toBeVisible()

      await switcher.click()
      const options = page.getByRole('option')
      await expect(options.nth(0)).toContainText('CRM')
      await expect(options.nth(1)).toContainText('Brief')
      await expect(options).toHaveCount(2)
    } finally {
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })
})
