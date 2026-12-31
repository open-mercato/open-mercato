import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-023: dashboard "run as a specified user" with a second user, in the browser.
 *
 * Rows differ per user through the `staff.time_entries` row rule: without
 * `staff.timesheets.manage_all` a user sees only their own time entries. The employee (viewer)
 * sees fewer entries than the admin (running user). A dashboard in the Public folder has two
 * metric tiles: the time entry count, and a deal count.
 *
 *  1. Viewer mode: the employee sees their own time entry count, and no run-as banner.
 *  2. The admin sets "Run dashboard as" = the admin, in the dashboard settings dialog.
 *  3. The employee opens the dashboard again: a banner names the admin and the tile shows the
 *     admin's (larger) time entry count.
 *  4. Run-as never widens dataset access: a user whose role has `reports.view` only still gets
 *     "no access" on the deal tile.
 *  5. Back in viewer mode the employee sees their own count again.
 */

type FolderItem = { id: string; kind: string; parentFolderId?: string | null }

const PASSWORD = 'Tc023-Viewer-2026!'

async function loginAs(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.getByRole('button', { name: /login|sign in/i }).first().click()
  await page.waitForURL(/\/backend(?:\/.*)?$/, { timeout: 30_000 })
}

async function countEntries(request: APIRequestContext, token: string): Promise<number> {
  const response = await apiRequest(request, 'POST', '/api/reports/preview', {
    token,
    data: { datasetId: 'staff.time_entries', definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'entries' }], filters: [] } },
  })
  expect(response.status(), `time entry count: ${await response.text()}`).toBe(200)
  const body = (await response.json()) as { rows?: Array<Record<string, unknown>> }
  return Number(body.rows?.[0]?.entries ?? 0)
}

test.describe('TC-REPORTS-023: dashboard run-as with a second user', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  const source = `qa-ui-023-${stamp}`
  const noDealsEmail = `tc023-nodeals-${stamp}@example.com`
  const dealIds: string[] = []
  let roleId = ''
  let userId = ''
  let token = ''
  let adminId = ''
  let adminLabel = ''
  let employeeEntries = 0
  let adminEntries = 0
  const reportIds: string[] = []
  let dashboardId = ''

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000)
    token = await getAuthToken(request)
    const { organizationId, tenantId } = getTokenContext(token)
    adminId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub as string

    adminEntries = await countEntries(request, token)
    employeeEntries = await countEntries(request, await getAuthToken(request, 'employee'))
    expect(adminEntries, 'the admin must see more time entries than the employee').toBeGreaterThan(employeeEntries)

    const principals = await apiRequest(request, 'GET', '/api/reports/share-principals', { token })
    const users = ((await principals.json()) as { users: Array<{ id: string; label: string }> }).users
    adminLabel = users.find((user) => user.id === adminId)?.label ?? ''
    expect(adminLabel, 'the admin is a run-as candidate').not.toBe('')

    const roleName = `TC023 reports only ${stamp}`
    roleId = await createRoleFixture(request, token, { name: roleName, tenantId })
    await setRoleAclFeatures(request, token, { roleId, features: ['reports.view'] })
    userId = await createUserFixture(request, token, { email: noDealsEmail, password: PASSWORD, organizationId, roles: [roleName] })

    for (let index = 0; index < 3; index += 1) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        data: { title: `TC023 deal ${index}`, source, status: 'open', valueAmount: 10 + index, valueCurrency: 'USD' },
      })
      expect(response.ok(), `create deal ${index}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }

    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const publicFolder = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'public' && !folder.parentFolderId)
    expect(publicFolder, 'the Public folder lets other users open the dashboard').toBeTruthy()
    const createReport = async (name: string, datasetId: string, alias: string, filters: unknown[]) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: {
          folderId: publicFolder!.id,
          name: `TC023 ${name} ${source}`,
          type: 'summary',
          datasetId,
          definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias }], filters },
        },
      })
      expect(response.status(), `report ${name}`).toBe(201)
      const id = ((await response.json()) as { id: string }).id
      reportIds.push(id)
      return id
    }
    const entriesReport = await createReport('time entries', 'staff.time_entries', 'entries', [])
    const dealsReport = await createReport('deals', 'customers.deals', 'deals', [{ kind: 'literal', field: 'source', op: 'eq', value: source }])

    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId: publicFolder!.id,
        name: `TC023 dashboard ${source}`,
        layout: {
          tiles: [
            { id: 'entries', kind: 'metric', reportId: entriesReport, x: 0, y: 0, w: 4, h: 2, metric: { measure: 'entries', comparison: 'none' } },
            { id: 'deals', kind: 'metric', reportId: dealsReport, x: 4, y: 0, w: 4, h: 2, metric: { measure: 'deals', comparison: 'none' } },
          ],
        },
      },
    })
    expect(dashboard.status(), 'dashboard create').toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(180_000)
    if (dashboardId) {
      await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token, data: { mode: 'viewer' } }).catch(() => undefined)
      await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    }
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
  })

  const entriesValue = (page: Page) => page.getByTestId('dashboard-tile-entries').getByTestId('dashboard-metric-value')

  test('in viewer mode the employee sees only their own time entries', async ({ page }) => {
    await login(page, 'employee')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(entriesValue(page)).toHaveText(String(employeeEntries), { timeout: 30_000 })
    await expect(page.getByTestId('dashboard-run-as-banner')).toHaveCount(0)
  })

  test('the admin sets the dashboard to run as the admin in the settings dialog', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await page.getByTestId('dashboard-settings-open').click()
    const dialog = page.getByTestId('dashboard-settings-dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('combobox', { name: 'Run dashboard as' }).click()
    await page.getByRole('option', { name: 'A specified user' }).click()
    await dialog.getByRole('combobox', { name: 'User', exact: true }).click()
    await page.getByRole('option', { name: adminLabel, exact: true }).click()
    await dialog.getByRole('button', { name: 'Apply identity' }).click()
    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', `/api/reports/dashboards/${dashboardId}/run-as`, { token })
      const body = (await response.json()) as { mode?: string; runAsUserId?: string | null }
      return `${body.mode}:${body.runAsUserId}`
    }, { timeout: 15_000 }).toBe(`specified_user:${adminId}`)
  })

  test('the employee now sees the admin\'s rows, with a banner naming the admin', async ({ page }) => {
    await login(page, 'employee')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByTestId('dashboard-run-as-banner')).toContainText(adminLabel)
    await expect(entriesValue(page)).toHaveText(String(adminEntries), { timeout: 30_000 })
  })

  test('run-as never opens a dataset the viewer may not see', async ({ page }) => {
    await loginAs(page, noDealsEmail, PASSWORD)
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByTestId('dashboard-run-as-banner')).toContainText(adminLabel)
    const deals = page.getByTestId('dashboard-tile-deals')
    await expect(deals).toContainText('You do not have access to this report.', { timeout: 30_000 })
    await expect(deals.getByTestId('dashboard-metric-value')).toHaveCount(0)
  })

  test('back in viewer mode the employee sees their own count again', async ({ page, request }) => {
    const reset = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token, data: { mode: 'viewer' } })
    expect(reset.ok(), 'switch back to viewer').toBe(true)
    await login(page, 'employee')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(entriesValue(page)).toHaveText(String(employeeEntries), { timeout: 30_000 })
    await expect(page.getByTestId('dashboard-run-as-banner')).toHaveCount(0)
  })
})
