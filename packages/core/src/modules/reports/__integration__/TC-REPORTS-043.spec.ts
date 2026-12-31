import { test, expect, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-043: duplicate in the browser (spec `2026-12-11-reports-review-feedback-round-2.md` #5).
 *
 *  1. Report builder "Save as…" with an unsaved change: the dialog (name + folder, Cmd/Ctrl+Enter)
 *     creates a copy holding the draft, opens it, and the original keeps its saved definition.
 *  2. Dashboards list "Duplicate" row action: Escape cancels; submitting opens the copy.
 *  3. Dashboard header "Duplicate" opens the copy.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId: string | null }
type SavedReport = { id: string; name: string; folderId: string; definition: { fields?: string[] } }
type SavedDashboard = { id: string; name: string; folderId: string }

const stamp = Date.now().toString(36)
const REPORT = `TC043 report ${stamp}`
const DASHBOARD = `TC043 board ${stamp}`

test.describe('TC-REPORTS-043: duplicate in the UI', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  let token = ''
  let folderId = ''
  let reportId = ''
  let dashboardId = ''
  const errors: string[] = []

  const findReports = async (request: APIRequestContext, search: string): Promise<SavedReport[]> => {
    const response = await apiRequest(request, 'GET', `/api/reports/reports?q=${encodeURIComponent(search)}&pageSize=50`, { token })
    return ((await response.json()) as { items: SavedReport[] }).items
  }
  const findDashboards = async (request: APIRequestContext, search: string): Promise<SavedDashboard[]> => {
    const response = await apiRequest(request, 'GET', `/api/reports/dashboards?q=${encodeURIComponent(search)}&pageSize=50`, { token })
    return ((await response.json()) as { items: SavedDashboard[] }).items
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: REPORT,
        type: 'flat_list',
        datasetId: 'customers.deals',
        definition: { type: 'flat_list', fields: ['title', 'status'], filters: [], sort: [] },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: { folderId, name: DASHBOARD, layout: { tiles: [{ id: 'tile_one', kind: 'report', reportId, x: 0, y: 0, w: 12, h: 4 }] } },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    for (const board of await findDashboards(request, DASHBOARD)) {
      await apiRequest(request, 'DELETE', `/api/reports/dashboards?id=${board.id}`, { token }).catch(() => undefined)
    }
    for (const report of await findReports(request, REPORT)) {
      await deleteEntityByBody(request, token, '/api/reports/reports', report.id)
    }
  })

  test.beforeEach(async ({ page }) => {
    page.on('pageerror', (error) => errors.push(error.message))
    await login(page, 'admin')
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  test('"Save as…" copies the unsaved draft and leaves the original alone', async ({ page, request }) => {
    await page.goto(`/backend/reports/${reportId}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
    await page.locator('main').getByRole('button', { name: /^Remove status$/i }).first().click()
    await page.getByTestId('reports-save-as').click()
    const dialog = page.getByTestId('reports-duplicate-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('radio').first()).toBeVisible()
    await page.getByTestId('reports-duplicate-name').fill(`${REPORT} draft`)
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    await page.waitForURL((url) => /^\/backend\/reports\/[0-9a-f-]{36}$/.test(url.pathname) && !url.pathname.endsWith(reportId) && url.search === '?view=configure')
    const copyId = new URL(page.url()).pathname.split('/').pop()!
    expect(copyId).not.toBe(reportId)
    const reports = await findReports(request, REPORT)
    expect(reports.find((report) => report.id === copyId)?.definition.fields).toEqual(['title'])
    expect(reports.find((report) => report.id === reportId)?.definition.fields).toEqual(['title', 'status'])
  })

  test('dashboards list: Duplicate row action, Escape cancels', async ({ page, request }) => {
    await page.goto('/backend/reports/dashboards')
    const row = page.getByRole('row').filter({ hasText: DASHBOARD }).first()
    await row.getByRole('button', { name: 'Open actions' }).click()
    await page.getByRole('menuitem', { name: 'Duplicate' }).click()
    const dialog = page.getByTestId('reports-duplicate-dialog')
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    expect(await findDashboards(request, DASHBOARD)).toHaveLength(1)

    await row.getByRole('button', { name: 'Open actions' }).click()
    await page.getByRole('menuitem', { name: 'Duplicate' }).click()
    await expect(page.getByTestId('reports-duplicate-name')).toHaveValue(`${DASHBOARD} (copy)`)
    await page.getByTestId('reports-duplicate-submit').click()
    await page.waitForURL(/\/backend\/reports\/dashboards\/[0-9a-f-]{36}$/)
    expect(new URL(page.url()).pathname.endsWith(dashboardId)).toBe(false)
    await expect.poll(async () => (await findDashboards(request, DASHBOARD)).length).toBe(2)
  })

  test('dashboard header Duplicate opens the copy', async ({ page, request }) => {
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await page.getByTestId('dashboard-duplicate').click()
    await page.getByTestId('reports-duplicate-name').fill(`${DASHBOARD} header copy`)
    await page.getByTestId('reports-duplicate-submit').click()
    await page.waitForURL(/\/backend\/reports\/dashboards\/[0-9a-f-]{36}$/)
    await expect(page.getByRole('heading', { name: `${DASHBOARD} header copy` })).toBeVisible({ timeout: 30_000 })
    const copies = await findDashboards(request, `${DASHBOARD} header copy`)
    expect(copies).toHaveLength(1)
    expect(copies[0].folderId).toBe(folderId)
  })
})
