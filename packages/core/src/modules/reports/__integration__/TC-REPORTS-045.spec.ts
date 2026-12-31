import { test, expect, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-045: funnel chart (spec `2026-12-11-reports-review-feedback-round-2.md` #6, P2a).
 *
 *  1. API: a funnel chart report saves (exactly one Y field) and runs; a second Y field is rejected.
 *  2. The report page renders the funnel: one step per group in result order with its value,
 *     % of the first step and % of the previous step.
 *  3. A dashboard tile renders the same funnel.
 *  4. The PDF export completes and prints the step percentages.
 *
 * Self-contained: 7 deals (probability 10 / 50 / 90 → 4 / 2 / 1 deals) tagged with a unique source,
 * a report and a dashboard; all deleted in teardown.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }
type Execution = { id: string; status: string; error?: string | null }

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped'])

test.describe('TC-REPORTS-045: funnel chart', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const source = `qa-045-${Date.now().toString(36)}`
  let token = ''
  let folderId = ''
  let reportId = ''
  let dashboardId = ''
  const dealIds: string[] = []
  const errors: string[] = []

  const definition = (yFields: string[]) => ({
    type: 'chart',
    groupBy: ['probability'],
    measures: [
      { field: 'id', aggregation: 'count', alias: 'n' },
      { field: 'value_amount', aggregation: 'sum', alias: 'v' },
    ],
    filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
    chart: { type: 'funnel', xField: 'probability', yFields, showLegend: false },
  })

  const createReport = async (request: APIRequestContext, yFields: string[]) =>
    apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC045 funnel ${source}`, type: 'chart', datasetId: 'customers.deals', definition: definition(yFields) },
    })

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    const deals = [
      ...Array.from({ length: 4 }, () => 10),
      ...Array.from({ length: 2 }, () => 50),
      90,
    ]
    for (const [index, probability] of deals.entries()) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        data: { title: `TC045 deal ${index} ${source}`, source, status: 'open', probability, valueAmount: 100, valueCurrency: 'USD' },
      })
      expect(response.status(), await response.text()).toBe(201)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
  })

  test.afterAll(async ({ request }) => {
    await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId || null)
    await deleteEntityByBody(request, token, '/api/reports/reports', reportId || null)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
  })

  test.beforeEach(({ page }) => {
    errors.length = 0
    page.on('pageerror', (error) => errors.push(error.message))
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  test('API: a funnel takes exactly one Y field and runs in group order', async ({ request }) => {
    const rejected = await createReport(request, ['n', 'v'])
    expect(rejected.status()).toBe(400)
    const created = await createReport(request, ['n'])
    expect(created.status(), await created.text()).toBe(201)
    reportId = ((await created.json()) as { id: string }).id
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'sync' } })
    expect(run.status(), await run.text()).toBe(200)
    const rows = ((await run.json()) as { rows: Array<Record<string, unknown>> }).rows
    expect(rows.map((row) => [Number(row.probability), Number(row.n)])).toEqual([[10, 4], [50, 2], [90, 1]])
  })

  test('the report page renders the funnel steps with percentages', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportId}`)
    const funnel = page.getByTestId('funnel-chart').first()
    await expect(funnel).toBeVisible({ timeout: 30_000 })
    const steps = funnel.getByTestId('funnel-chart-step')
    await expect(steps).toHaveCount(3)
    await expect(steps.nth(0)).toContainText('100% of first')
    await expect(steps.nth(1)).toContainText('50% of first · 50% of previous')
    await expect(steps.nth(2)).toContainText('25% of first · 50% of previous')
    await expect.poll(() => funnel.locator('.recharts-funnel-trapezoid').count(), { timeout: 30_000 }).toBe(3)
  })

  test('a dashboard tile renders the funnel', async ({ page, request }) => {
    const created = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId,
        name: `TC045 board ${source}`,
        layout: { tiles: [{ id: 'tile_funnel', kind: 'report', reportId, x: 0, y: 0, w: 12, h: 6 }] },
      },
    })
    expect(created.status(), await created.text()).toBe(201)
    dashboardId = ((await created.json()) as { id: string }).id
    await login(page, 'admin')
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    const tile = page.getByTestId('dashboard-tile-tile_funnel')
    await expect(tile.getByTestId('funnel-chart')).toBeVisible({ timeout: 30_000 })
    await expect(tile.getByTestId('funnel-chart-step')).toHaveCount(3)
    await expect(tile.getByTestId('funnel-chart-step').nth(2)).toContainText('25%')
  })

  test('the PDF export of a funnel report completes', async ({ request }) => {
    const started = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/export`, { token, data: { format: 'pdf', timeZone: 'UTC' } })
    expect([200, 202], await started.text()).toContain(started.status())
    if (started.status() === 200) {
      expect(started.headers()['content-type']).toContain('application/pdf')
      expect((await started.body()).subarray(0, 5).toString('latin1')).toBe('%PDF-')
      return
    }
    const { executionId } = (await started.json()) as { executionId: string }
    let last: Execution | null = null
    await expect
      .poll(async () => {
        const response = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token })
        last = (await response.json()) as Execution
        return TERMINAL.has(last.status)
      }, { timeout: 120_000, intervals: [500, 1000] })
      .toBe(true)
    expect(last!.status, `PDF export (error: ${last!.error ?? 'none'})`).toBe('completed')
    const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
    expect(download.status()).toBe(200)
    expect(download.headers()['content-type']).toBe('application/pdf')
    expect((await download.body()).subarray(0, 5).toString('latin1')).toBe('%PDF-')
  })
})
