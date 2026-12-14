import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-057: collapsible "Add tile" panel in dashboard edit mode
 * (spec `2026-12-12-reports-review-feedback-round-3.md` #10).
 *
 *  1. Collapse: the panel becomes a rail and the grid section widens.
 *  2. Reload and re-enter edit mode: the panel is still collapsed (per-browser setting).
 *  3. Expand: the panel is back and "Add tile" still adds a tile.
 *
 * Self-contained: one empty dashboard in the admin's private root folder, deleted in teardown,
 * and the panel's localStorage key cleared.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }

const STORAGE_KEY = 'om:reports:dashboard:edit-panel'

test.describe('TC-REPORTS-057: dashboard edit panel collapses', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  let token = ''
  let dashboardId = ''
  const errors: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    const folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: { folderId, name: `TC057 dashboard ${stamp}`, layout: { tiles: [] } },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
  })

  test.beforeEach(({ page }) => {
    errors.length = 0
    page.on('pageerror', (error) => errors.push(error.message))
  })

  test.afterEach(async ({ page }) => {
    await page.evaluate((key) => window.localStorage.removeItem(key), STORAGE_KEY).catch(() => undefined)
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  const openEditor = async (page: Page) => {
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
  }

  const gridSectionWidth = async (page: Page) => {
    const box = await page.getByTestId('reports-dashboard-grid-section').boundingBox()
    return box?.width ?? 0
  }

  test('collapse, persist across reload, expand and add a tile', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await login(page, 'admin')
    await openEditor(page)
    const panel = page.getByTestId('reports-dashboard-edit-panel')
    await expect(panel).toBeVisible({ timeout: 30_000 })
    const widthWithPanel = await gridSectionWidth(page)

    await page.getByTestId('reports-dashboard-panel-collapse').click()
    await expect(panel).toHaveCount(0)
    await expect(page.getByTestId('reports-dashboard-panel-rail')).toBeVisible()
    await expect.poll(() => gridSectionWidth(page)).toBeGreaterThan(widthWithPanel + 150)

    await openEditor(page)
    await expect(page.getByTestId('reports-dashboard-panel-rail')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('reports-dashboard-edit-panel')).toHaveCount(0)

    await page.getByTestId('reports-dashboard-panel-expand').click()
    await expect(panel).toBeVisible()
    await page.getByRole('combobox', { name: 'Tile kind' }).click()
    await page.getByRole('option', { name: 'Text', exact: true }).click()
    await page.getByRole('button', { name: 'Add Text tile' }).click()
    await expect(page.getByTestId('dashboard-tile-cell')).toHaveCount(1)
  })
})
