import { test, expect, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/salesFixtures'

/**
 * TC-REPORTS-046: "Stack by" (spec `2026-12-11-reports-review-feedback-round-2.md` #9, P2a).
 *
 *  1. API: `chart.seriesField` must be a group key other than X, bar / line / area only, one Y field.
 *  2. Orders by week stacked by status: the report page draws one stacked bar per week with one
 *     segment per status, and a legend with both statuses.
 *  3. Builder: the "Stack by" select shows the saved field; clearing it shows the hint that names
 *     the second group key; picking it again hides the hint.
 *
 * Self-contained: two order statuses, four orders in two ISO weeks tagged with a unique external
 * reference, one report; all deleted in teardown.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }

test.describe('TC-REPORTS-046: stack by', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  const source = `qa-046-${stamp}`
  const statuses = [
    { value: `qa046_new_${stamp}`, label: `QA046 New ${stamp}` },
    { value: `qa046_paid_${stamp}`, label: `QA046 Paid ${stamp}` },
  ]
  let token = ''
  let folderId = ''
  let reportId = ''
  const statusIds: string[] = []
  const orderIds: string[] = []
  const errors: string[] = []

  const definition = (chart: Record<string, unknown>, groupBy = ['placed_at', 'status']) => ({
    type: 'chart',
    groupBy,
    granularity: { placed_at: 'week' },
    measures: [
      { field: 'id', aggregation: 'count', alias: 'n' },
      { field: 'grand_total_gross_amount', aggregation: 'sum', alias: 'v' },
    ],
    filters: [{ kind: 'literal', field: 'external_reference', op: 'eq', value: source }],
    chart,
  })

  const createReport = (request: APIRequestContext, def: Record<string, unknown>) =>
    apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC046 stacked ${source}`, type: 'chart', datasetId: 'sales.orders', definition: def },
    })

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    for (const status of statuses) {
      const response = await apiRequest(request, 'POST', '/api/sales/order-statuses', { token, data: status })
      expect(response.status(), await response.text()).toBe(201)
      statusIds.push(((await response.json()) as { id: string }).id)
    }
    const orders = [
      { placedAt: '2026-12-02T12:00:00Z', status: 0 },
      { placedAt: '2026-12-03T12:00:00Z', status: 1 },
      { placedAt: '2026-12-09T12:00:00Z', status: 0 },
      { placedAt: '2026-12-10T12:00:00Z', status: 1 },
    ]
    for (const order of orders) {
      const response = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: {
          currencyCode: 'USD',
          externalReference: source,
          placedAt: order.placedAt,
          statusEntryId: statusIds[order.status],
          lines: [{ currencyCode: 'USD', quantity: 1, name: `TC046 line ${source}`, unitPriceNet: 10, unitPriceGross: 10 }],
        },
      })
      expect(response.ok(), await response.text()).toBe(true)
      const body = (await response.json()) as { id?: string; orderId?: string }
      orderIds.push((body.id ?? body.orderId) as string)
    }
  })

  test.afterAll(async ({ request }) => {
    await deleteEntityByBody(request, token, '/api/reports/reports', reportId || null)
    for (const id of orderIds) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', id)
    for (const id of statusIds) await deleteSalesEntityIfExists(request, token, '/api/sales/order-statuses', id)
  })

  test.beforeEach(({ page }) => {
    errors.length = 0
    page.on('pageerror', (error) => errors.push(error.message))
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  test('API: seriesField is validated and the run returns one row per week and status', async ({ request }) => {
    const invalid = [
      definition({ type: 'pie', xField: 'placed_at', yFields: ['n'], seriesField: 'status' }),
      definition({ type: 'bar', xField: 'placed_at', yFields: ['n'], seriesField: 'placed_at' }),
      definition({ type: 'bar', xField: 'placed_at', yFields: ['n', 'v'], seriesField: 'status' }),
      definition({ type: 'bar', xField: 'placed_at', yFields: ['n'], seriesField: 'status' }, ['placed_at']),
    ]
    for (const def of invalid) {
      const response = await createReport(request, def)
      expect(response.status(), JSON.stringify(def.chart)).toBe(400)
    }
    const created = await createReport(request, definition({ type: 'bar', xField: 'placed_at', yFields: ['n'], seriesField: 'status', stacked: true }))
    expect(created.status(), await created.text()).toBe(201)
    reportId = ((await created.json()) as { id: string }).id
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'sync' } })
    expect(run.status(), await run.text()).toBe(200)
    const rows = ((await run.json()) as { rows: Array<Record<string, unknown>> }).rows
    expect(rows).toHaveLength(4)
    expect(new Set(rows.map((row) => String(row.placed_at))).size).toBe(2)
    expect(new Set(rows.map((row) => String(row.status)))).toEqual(new Set(statuses.map((status) => status.value)))
    expect(rows.every((row) => Number(row.n) === 1)).toBe(true)
  })

  test('the report page draws one stacked bar per week with a segment per status', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportId}`)
    const chart = page.getByTestId('report-chart').first()
    const segments = chart.locator('path.recharts-rectangle')
    await expect.poll(() => segments.count(), { timeout: 30_000 }).toBe(4)
    const boxes = await segments.evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = (node as SVGGraphicsElement).getBBox()
        return { x: Math.round(box.x), y: Math.round(box.y), height: Math.round(box.height) }
      }),
    )
    const columns = new Map<number, Array<{ y: number; height: number }>>()
    for (const box of boxes) columns.set(box.x, [...(columns.get(box.x) ?? []), box])
    expect(columns.size, 'one bar per week').toBe(2)
    for (const segmentsOfWeek of columns.values()) {
      expect(segmentsOfWeek, 'two status segments per week').toHaveLength(2)
      const [lower, upper] = [...segmentsOfWeek].sort((a, b) => b.y - a.y)
      expect(Math.abs(upper.y + upper.height - lower.y), 'segments are stacked').toBeLessThanOrEqual(1)
    }
    await expect(chart.locator('.recharts-legend-item')).toHaveCount(2)
  })

  test('builder: Stack by select and the hint', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportId}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
    const stackBy = page.getByTestId('reports-chart-stack-by')
    await expect(stackBy).toHaveValue('status')
    await expect(page.getByTestId('reports-chart-stack-by-hint')).toHaveCount(0)
    await stackBy.selectOption('')
    await expect(page.getByTestId('reports-chart-stack-by-hint')).toContainText("Pick a 'Stack by' field")
    await stackBy.selectOption('status')
    await expect(page.getByTestId('reports-chart-stack-by-hint')).toHaveCount(0)
    await expect(stackBy).toHaveValue('status')
  })
})
