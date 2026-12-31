import { test, expect, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-052: home-screen widgets (spec `2026-12-11-reports-review-feedback-round-2.md`, P3.5).
 *
 *  1. "Customize" on the home screen offers both "Report" and "Report dashboard"; both are added.
 *  2. "Report dashboard" is added wide (`lg`); its settings list dashboards only (no "Show" type picker).
 *  3. With a dashboard picked, the widget renders the dashboard's own grid: two half-width tiles sit
 *     side by side; the "Report" widget renders its report.
 *
 * The admin's home layout is restored afterwards.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type LayoutItem = { id: string; widgetId: string; order: number; priority?: number; size?: string; settings?: unknown }
type LayoutState = { layout?: { items?: LayoutItem[] }; allowedWidgetIds?: string[] }

const REPORT_WIDGET = 'reports.dashboard.report'
const DASHBOARD_WIDGET = 'reports.dashboard.dashboard'

test.describe('TC-REPORTS-052: report widgets on the home screen', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  test.use({ viewport: { width: 1600, height: 1000 } })
  const stamp = Date.now().toString(36)
  let token = ''
  let folderId = ''
  let reportId = ''
  let dashboardId = ''
  let previousItems: LayoutItem[] = []

  const readLayout = async (request: APIRequestContext): Promise<LayoutState> => {
    const response = await apiRequest(request, 'GET', '/api/dashboards/layout', { token })
    expect(response.status()).toBe(200)
    return (await response.json()) as LayoutState
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    previousItems = (await readLayout(request)).layout?.items ?? []
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC052 report ${stamp}`,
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
        name: `TC052 dashboard ${stamp}`,
        layout: {
          tiles: [
            { id: 'left', kind: 'report', reportId, title: 'TC052 left', x: 0, y: 0, w: 6, h: 3 },
            { id: 'right', kind: 'text', title: 'TC052 right', x: 6, y: 0, w: 6, h: 3, text: { markdown: 'TC052 note' } },
          ],
        },
      },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    await apiRequest(request, 'PUT', '/api/dashboards/layout', { token, data: { items: previousItems } })
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    if (reportId) await deleteEntityByBody(request, token, '/api/reports/reports', reportId)
  })

  test('both widgets are added; the dashboard widget lays its tiles side by side', async ({ page, request }) => {
    const allowed = (await readLayout(request)).allowedWidgetIds ?? []
    expect(allowed).toEqual(expect.arrayContaining([REPORT_WIDGET, DASHBOARD_WIDGET]))
    const cleared = await apiRequest(request, 'PUT', '/api/dashboards/layout', {
      token,
      data: { items: previousItems.filter((item) => item.widgetId !== REPORT_WIDGET && item.widgetId !== DASHBOARD_WIDGET) },
    })
    expect(cleared.status()).toBe(200)

    await login(page, 'admin')
    await page.goto('/backend')
    await page.getByRole('button', { name: 'Customize' }).click()
    // The "Add a widget" label's parent holds the buttons (a text locator in `has` also matches the label div itself).
    const addPanel = page.getByText('Add a widget', { exact: true }).locator('..')
    await expect(addPanel.getByRole('button', { name: 'Report dashboard', exact: true })).toBeVisible({ timeout: 30_000 })
    await addPanel.getByRole('button', { name: 'Report dashboard', exact: true }).click()
    await addPanel.getByRole('button', { name: 'Report', exact: true }).click()

    await expect.poll(async () => {
      const items = (await readLayout(request)).layout?.items ?? []
      return [REPORT_WIDGET, DASHBOARD_WIDGET].every((widgetId) => items.some((item) => item.widgetId === widgetId))
    }, { timeout: 30_000 }).toBe(true)
    const items = (await readLayout(request)).layout!.items!
    const dashboardItem = items.find((item) => item.widgetId === DASHBOARD_WIDGET)!
    const reportItem = items.find((item) => item.widgetId === REPORT_WIDGET)!
    expect(dashboardItem.size, 'the dashboard widget is wide by default').toBe('lg')

    // Settings of the dashboard widget list dashboards only.
    const dashboardCard = page.locator('div.group.rounded-lg').filter({ hasText: "Pick a report dashboard in this widget's settings." })
    await expect(dashboardCard).toBeVisible()
    await dashboardCard.getByRole('button', { name: 'Edit settings' }).click()
    // In settings mode the empty-state text is gone, so the card is found by its settings form
    // (only this widget is in settings mode).
    const settingsCard = page.locator('div.group.rounded-lg').filter({ has: page.locator('label[for="reports-widget-artifact"]') })
    await expect(settingsCard).toHaveCount(1)
    await expect(settingsCard.locator('label[for="reports-widget-artifact"]')).toHaveText('Report dashboard')
    await expect(page.locator('#reports-widget-artifact-type')).toHaveCount(0)
    await settingsCard.locator('#reports-widget-artifact').click()
    await expect(page.getByRole('option', { name: `TC052 dashboard ${stamp}` })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('option', { name: `TC052 report ${stamp}` })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Done' }).click()

    for (const [item, settings] of [
      [dashboardItem, { artifactType: 'dashboard', artifactId: dashboardId, params: {}, title: '' }],
      [reportItem, { artifactType: 'report', artifactId: reportId, params: {}, title: '' }],
    ] as const) {
      const patched = await apiRequest(request, 'PATCH', `/api/dashboards/layout/${encodeURIComponent(item.id)}`, { token, data: { settings } })
      expect(patched.status(), await patched.text()).toBe(200)
    }

    await page.reload()
    const widget = page.getByTestId('reports-home-dashboard-widget')
    await expect(widget).toBeVisible({ timeout: 30_000 })
    const grid = widget.getByTestId('reports-embed-dashboard')
    await expect(grid).toBeVisible({ timeout: 30_000 })
    expect(['lg', 'md']).toContain(await grid.getAttribute('data-breakpoint'))
    const left = grid.locator('[data-tile-id="left"]')
    const right = grid.locator('[data-tile-id="right"]')
    await expect(left).toBeVisible()
    await expect(right).toContainText('TC052 note')
    const leftBox = (await left.boundingBox())!
    const rightBox = (await right.boundingBox())!
    expect(Math.abs(leftBox.y - rightBox.y), 'tiles share a row').toBeLessThanOrEqual(2)
    expect(rightBox.x, 'the second tile sits to the right of the first').toBeGreaterThanOrEqual(leftBox.x + leftBox.width - 2)
    await expect(left.locator('table')).toBeVisible({ timeout: 30_000 })

    await expect(page.getByRole('heading', { name: `TC052 report ${stamp}` }).first()).toBeVisible({ timeout: 30_000 })
  })
})
