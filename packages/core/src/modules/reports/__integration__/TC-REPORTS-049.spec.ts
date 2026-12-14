import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-049: dashboard settings dialog (spec `2026-12-11-reports-review-feedback-round-2.md`, P3.1 / P3.2).
 *
 *  1. The header shows the name and description, an "As of" line and no "N tiles" subtitle; a gear
 *     "Dashboard settings" button sits at the top right; edit mode keeps only the tile picker in the
 *     sidebar (no name / filters / auto-refresh controls there).
 *  2. Escape closes the dialog without saving.
 *  3. Cmd/Ctrl+Enter saves name and description (optimistic lock header sent).
 *  4. A save over a version changed elsewhere returns 409 and shows the conflict bar; nothing is overwritten.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type StoredDashboard = { id: string; name: string; description: string | null; updatedAt?: string }

test.describe('TC-REPORTS-049: dashboard settings dialog', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  test.use({ viewport: { width: 1440, height: 900 } })
  const stamp = Date.now().toString(36)
  const name = `TC049 dashboard ${stamp}`
  let token = ''
  let folderId = ''
  let reportId = ''
  let dashboardId = ''

  const readDashboard = async (request: APIRequestContext): Promise<StoredDashboard> => {
    const response = await apiRequest(request, 'GET', `/api/reports/dashboards?id=${dashboardId}&pageSize=1`, { token })
    expect(response.status()).toBe(200)
    return ((await response.json()) as { items: StoredDashboard[] }).items[0]
  }

  const savedDashboard = (page: Page) => page.waitForResponse(
    (res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === '/api/reports/dashboards',
    { timeout: 30_000 },
  )

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC049 report ${stamp}`,
        type: 'grouped',
        datasetId: 'customers.entities',
        definition: { type: 'grouped', fields: [], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId,
        name,
        description: 'Before the dialog',
        layout: {
          tiles: [
            { id: 'table', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 3 },
            { id: 'note', kind: 'text', x: 6, y: 0, w: 6, h: 3, text: { markdown: 'TC049 note' } },
          ],
        },
      },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    if (reportId) await deleteEntityByBody(request, token, '/api/reports/reports', reportId)
  })

  test('header: no tile count, As of line, gear button top right; the edit sidebar holds only tiles', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    const heading = page.getByRole('heading', { level: 1, name })
    await expect(heading).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Before the dialog', { exact: true })).toBeVisible()
    await expect(page.getByText(/^\d+ tiles?$/)).toHaveCount(0)
    await expect(page.getByTestId('dashboard-as-of')).toContainText('As of', { timeout: 30_000 })

    const gear = page.getByRole('button', { name: 'Dashboard settings' })
    await expect(gear).toBeVisible()
    const gearBox = (await gear.boundingBox())!
    const headingBox = (await heading.boundingBox())!
    expect(gearBox.x, 'the gear sits to the right of the title').toBeGreaterThan(headingBox.x + headingBox.width / 2)
    expect(gearBox.y, 'the gear sits in the header row').toBeLessThan(headingBox.y + headingBox.height + 40)

    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Tile kind' })).toBeVisible()
    await expect(page.locator('#dashboard-name')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Add filter' })).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Auto-refresh' })).toHaveCount(0)
  })

  test('Escape cancels, Cmd/Ctrl+Enter saves with the lock header', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible({ timeout: 30_000 })

    await page.getByTestId('dashboard-settings-open').click()
    const dialog = page.getByTestId('dashboard-settings-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'Dashboard settings' })).toBeVisible()
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue(name)
    await expect(dialog.getByRole('combobox', { name: 'Auto-refresh' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Add filter' })).toBeVisible()
    await dialog.getByRole('textbox', { name: 'Name' }).fill(`${name} cancelled`)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
    expect((await readDashboard(request)).name).toBe(name)

    await page.getByTestId('dashboard-settings-open').click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('textbox', { name: 'Name' }), 'Escape dropped the draft').toHaveValue(name)
    await dialog.getByRole('textbox', { name: 'Name' }).fill(`${name} renamed`)
    await dialog.getByRole('textbox', { name: 'Description' }).fill('After the dialog')
    const saved = savedDashboard(page)
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    const response = await saved
    expect(response.status(), await response.text()).toBe(200)
    expect(response.request().headers()['x-om-ext-optimistic-lock-expected-updated-at'], 'the save carries the optimistic lock header').toBeTruthy()
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('heading', { level: 1, name: `${name} renamed` })).toBeVisible()
    await expect(page.getByText('After the dialog', { exact: true })).toBeVisible()
    const stored = await readDashboard(request)
    expect(stored).toMatchObject({ name: `${name} renamed`, description: 'After the dialog' })
  })

  test('a save over a newer version shows the conflict bar and overwrites nothing', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('heading', { level: 1, name: `${name} renamed` })).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('dashboard-settings-open').click()
    const dialog = page.getByTestId('dashboard-settings-dialog')
    await expect(dialog).toBeVisible()

    // Someone else edits the dashboard meanwhile.
    const elsewhere = await apiRequest(request, 'PUT', '/api/reports/dashboards', {
      token,
      data: { id: dashboardId, description: 'Changed elsewhere' },
    })
    expect(elsewhere.status(), await elsewhere.text()).toBe(200)

    await dialog.getByRole('textbox', { name: 'Name' }).fill(`${name} stale`)
    const saved = savedDashboard(page)
    await dialog.getByTestId('dashboard-settings-save').click()
    expect((await saved).status()).toBe(409)
    await expect(page.getByTestId('record-conflict-banner')).toBeVisible({ timeout: 15_000 })
    const stored = await readDashboard(request)
    expect(stored).toMatchObject({ name: `${name} renamed`, description: 'Changed elsewhere' })
  })
})
