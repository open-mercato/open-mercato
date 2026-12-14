import { test, expect } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/salesFixtures'

/**
 * TC-REPORTS-055: sales statuses show their dictionary labels
 * (spec `2026-12-12-reports-review-feedback-round-3.md` #3, D-2).
 *
 *  1. API: a grouped run carries the status labels in `meta.fkLabels` while rows keep raw values.
 *  2. A grouped report on `sales.orders` by `status` shows the labels in the table, not the values.
 *  3. A bar chart stacked by `status` names its legend items with the labels.
 * The humanized fallback for values without a label is unit-tested only: the sales API may refuse a
 * status that is not in its dictionary.
 *
 * Self-contained: two order statuses, two orders tagged with a unique external reference, two
 * reports; all deleted in teardown.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }

test.describe('TC-REPORTS-055: dictionary labels for sales statuses', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  const source = `qa-055-${stamp}`
  const statuses = [
    { value: `qa055_waiting_${stamp}`, label: `QA055 Waiting ${stamp}` },
    { value: `qa055_shipped_${stamp}`, label: `QA055 Shipped ${stamp}` },
  ]
  let token = ''
  let folderId = ''
  const reportIds: Record<'grouped' | 'chart', string> = { grouped: '', chart: '' }
  const statusIds: string[] = []
  const orderIds: string[] = []
  const errors: string[] = []

  const sourceFilter = { kind: 'literal', field: 'external_reference', op: 'eq', value: source }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    for (const status of statuses) {
      const response = await apiRequest(request, 'POST', '/api/sales/order-statuses', { token, data: status })
      expect(response.status(), await response.text()).toBe(201)
      statusIds.push(((await response.json()) as { id: string }).id)
    }
    for (const statusEntryId of statusIds) {
      const response = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: {
          currencyCode: 'USD',
          externalReference: source,
          placedAt: new Date().toISOString(),
          statusEntryId,
          lines: [{ currencyCode: 'USD', quantity: 1, name: `TC055 line ${source}`, unitPriceNet: 10, unitPriceGross: 10 }],
        },
      })
      expect(response.ok(), await response.text()).toBe(true)
      const body = (await response.json()) as { id?: string; orderId?: string }
      orderIds.push((body.id ?? body.orderId) as string)
    }
    const definitions = {
      grouped: {
        type: 'grouped',
        fields: [],
        groupBy: ['status'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
        filters: [sourceFilter],
        sort: [],
      },
      chart: {
        type: 'chart',
        groupBy: ['placed_at', 'status'],
        granularity: { placed_at: 'week' },
        measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
        filters: [sourceFilter],
        chart: { type: 'bar', xField: 'placed_at', yFields: ['n'], seriesField: 'status', stacked: true },
      },
    } as const
    for (const kind of ['grouped', 'chart'] as const) {
      const created = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId, name: `TC055 ${kind} ${source}`, type: kind, datasetId: 'sales.orders', definition: definitions[kind] },
      })
      expect(created.status(), await created.text()).toBe(201)
      reportIds[kind] = ((await created.json()) as { id: string }).id
    }
  })

  test.afterAll(async ({ request }) => {
    for (const id of Object.values(reportIds)) await deleteEntityByBody(request, token, '/api/reports/reports', id || null)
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

  test('API: rows keep raw statuses, labels travel in meta', async ({ request }) => {
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportIds.grouped}/run`, { token, data: { mode: 'sync', refresh: true } })
    expect(run.status(), await run.text()).toBe(200)
    const body = (await run.json()) as { rows: Array<Record<string, unknown>>; meta?: { fkLabels?: Record<string, string> } }
    expect(new Set(body.rows.map((row) => String(row.status)))).toEqual(new Set(statuses.map((status) => status.value)))
    const labels = Object.values(body.meta?.fkLabels ?? {})
    for (const status of statuses) expect(labels).toContain(status.label)
  })

  test('the grouped table shows the status labels', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportIds.grouped}`)
    for (const status of statuses) {
      await expect(page.getByText(status.label, { exact: true })).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText(status.value, { exact: true })).toHaveCount(0)
    }
  })

  test('the stacked chart legend names series by label', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${reportIds.chart}`)
    const legend = page.getByTestId('report-chart').first().locator('.recharts-legend-item')
    await expect(legend).toHaveCount(2, { timeout: 30_000 })
    const names = (await legend.allInnerTexts()).map((text) => text.trim())
    expect(new Set(names)).toEqual(new Set(statuses.map((status) => status.label)))
  })
})
