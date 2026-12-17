import { test, expect, type APIRequestContext, type Locator, type Page, type Request } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-050: dashboard tile resize without flicker (spec `2026-12-11-reports-review-feedback-round-2.md`, P3.3).
 *
 *  1. While a tile's resize handle is dragged, the tile keeps its committed size and a dashed
 *     placeholder with a "w × h" badge shows the target; no tile content is re-run during or after the drag.
 *  2. The drop commits the new size; it survives save + reload.
 *  3. A chart tile cannot shrink below 3 × 3.
 *  4. Tile bodies never scroll horizontally; a chart body does not scroll at all.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type StoredTile = { id: string; x: number; y: number; w: number; h: number }

function isTileRun(request: Request): boolean {
  if (request.method() !== 'POST') return false
  return /\/api\/reports\/dashboards\/[^/]+\/tiles\/[^/]+\/run$/.test(new URL(request.url()).pathname)
}

const tileCell = (page: Page, tileId: string) => page.locator(`[data-tile-id="${tileId}"]`)

test.describe('TC-REPORTS-050: dashboard resize', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  test.use({ viewport: { width: 1600, height: 1000 } })
  const stamp = Date.now().toString(36)
  let token = ''
  let folderId = ''
  let dashboardId = ''
  const reportIds: string[] = []

  const createReport = async (request: APIRequestContext, name: string, type: string, definition: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name, type, datasetId: 'customers.entities', definition },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }

  const readTiles = async (request: APIRequestContext): Promise<StoredTile[]> => {
    const response = await apiRequest(request, 'GET', `/api/reports/dashboards?id=${dashboardId}&pageSize=1`, { token })
    return ((await response.json()) as { items: Array<{ layout: { tiles: StoredTile[] } }> }).items[0].layout.tiles
  }

  const save = async (page: Page) => {
    const saved = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === '/api/reports/dashboards', { timeout: 30_000 })
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const response = await saved
    expect(response.status(), await response.text()).toBe(200)
  }

  const openEditor = async (page: Page) => {
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(tileCell(page, 'chart').locator('svg.recharts-surface').first()).toBeVisible({ timeout: 30_000 })
    await expect(tileCell(page, 'table').locator('table')).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Tile kind' })).toBeVisible()
  }

  /** Press on a handle, move by (dx, dy) and run `during` before releasing. */
  const dragHandle = async (page: Page, handle: Locator, dx: number, dy: number, during?: () => Promise<void>) => {
    await handle.scrollIntoViewIfNeeded()
    const box = (await handle.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 6, y + 6, { steps: 3 })
    await page.mouse.move(x + dx, y + dy, { steps: 20 })
    if (during) await during()
    await page.mouse.up()
    await page.waitForTimeout(200)
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    const measures = [{ field: 'id', aggregation: 'count', alias: 'n' }]
    const chartId = await createReport(request, `TC050 chart ${stamp}`, 'chart', { type: 'chart', chart: { type: 'bar', xField: 'kind', yFields: ['n'] }, measures, filters: [] })
    const tableId = await createReport(request, `TC050 table ${stamp}`, 'grouped', { type: 'grouped', fields: [], groupBy: ['kind'], measures, filters: [], sort: [] })
    const response = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId,
        name: `TC050 dashboard ${stamp}`,
        layout: {
          tiles: [
            { id: 'chart', kind: 'report', reportId: chartId, x: 0, y: 0, w: 6, h: 4 },
            { id: 'table', kind: 'report', reportId: tableId, x: 6, y: 0, w: 4, h: 3 },
          ],
        },
      },
    })
    expect(response.status(), await response.text()).toBe(201)
    dashboardId = ((await response.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
  })

  test('resize keeps the committed size while dragging, re-runs nothing and persists the drop', async ({ page, request }) => {
    await login(page, 'admin')
    await openEditor(page)
    await page.waitForTimeout(1_000)
    const runs: string[] = []
    page.on('request', (req) => { if (isTileRun(req)) runs.push(req.url()) })

    const grid = page.getByTestId('dashboard-grid')
    const gridBox = (await grid.boundingBox())!
    const gap = 8
    const colStep = (gridBox.width - gap * 11) / 12 + gap
    const rowStep = 80 + gap
    const chart = tileCell(page, 'chart')
    await expect(chart).toHaveAttribute('data-tile-size', '6x4')

    await dragHandle(page, chart.getByTestId('dashboard-tile-resize'), colStep, rowStep, async () => {
      await expect(page.getByTestId('dashboard-tile-placeholder')).toBeVisible()
      await expect(page.getByTestId('dashboard-tile-size')).toHaveText('7 × 5')
      await expect(chart, 'the tile keeps its committed size during the drag').toHaveAttribute('data-tile-size', '6x4')
    })
    await expect(page.getByTestId('dashboard-tile-placeholder')).toHaveCount(0)
    await expect(chart).toHaveAttribute('data-tile-size', '7x5')
    await expect(tileCell(page, 'table')).toHaveAttribute('data-tile-size', '4x3')
    expect(runs, 'tile content is not re-run by a resize').toEqual([])

    await save(page)
    expect((await readTiles(request)).find((tile) => tile.id === 'chart')).toMatchObject({ w: 7, h: 5 })
    await page.reload()
    await expect(tileCell(page, 'chart')).toHaveAttribute('data-tile-size', '7x5', { timeout: 30_000 })
  })

  test('a chart tile stays at least 3 × 3', async ({ page, request }) => {
    await login(page, 'admin')
    await openEditor(page)
    const chart = tileCell(page, 'chart')
    await dragHandle(page, chart.getByTestId('dashboard-tile-resize'), -2_000, -2_000)
    await expect(chart).toHaveAttribute('data-tile-size', '3x3')
    await save(page)
    expect((await readTiles(request)).find((tile) => tile.id === 'chart')).toMatchObject({ w: 3, h: 3 })
  })

  test('tile bodies fit: no horizontal scrolling, charts do not scroll', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(tileCell(page, 'chart').locator('svg.recharts-surface').first()).toBeVisible({ timeout: 30_000 })
    await expect(tileCell(page, 'table').locator('table')).toBeVisible({ timeout: 30_000 })
    const bodies = await page.locator('[data-tile-fit]').evaluateAll((nodes) => nodes.map((node) => {
      const element = node as HTMLElement
      return {
        fit: element.dataset.tileFit,
        horizontal: element.scrollWidth - element.clientWidth,
        vertical: element.scrollHeight - element.clientHeight,
      }
    }))
    expect(bodies.length).toBeGreaterThanOrEqual(2)
    for (const body of bodies) expect(body.horizontal, `${body.fit} body scrolls horizontally`).toBeLessThanOrEqual(1)
    const chartBody = bodies.find((body) => body.fit === 'chart')
    expect(chartBody, 'the chart tile uses the chart fit').toBeTruthy()
    expect(chartBody!.vertical, 'the chart fills its tile without scrolling').toBeLessThanOrEqual(1)
  })
})
