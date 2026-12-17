import { test, expect, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-011: report builder UI end to end (spec 7 builder UX, spec 1 builder items).
 *
 *  1. Create a report from /backend/reports/new, switch to Grouped, drag a group key and a
 *     measure into their zones, add a filter, turn on Grand total, save, reload: the saved
 *     definition and the builder state match; Run shows the groups and the grand total row.
 *  2. Re-saving a pivot / chart in the builder keeps every definition field (granularity,
 *     axis labels, palette).
 *  3. A chart over a money measure in mixed currencies renders (no page crash).
 *  4. An empty zone still offers its "Add field" / "Add measure" picker.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }

/**
 * Drag a field chip into a zone, retrying until `landed` shows up: under load a drop is
 * sometimes lost. Each attempt starts from a released pointer and ends away from the zones.
 */
async function dragFieldToZone(page: Page, fieldLabel: string, zoneId: string, landed: Locator) {
  await expect(async () => {
    await page.mouse.up()
    const source = await page.getByRole('button', { name: `Drag ${fieldLabel} into a zone` }).boundingBox()
    const target = await page.locator(`[data-zone-id="${zoneId}"]`).boundingBox()
    if (!source || !target) throw new Error(`cannot drag ${fieldLabel} to ${zoneId}`)
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
    await page.mouse.down()
    await page.mouse.move(source.x + source.width / 2 + 10, source.y + source.height / 2 + 10, { steps: 5 })
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 15 })
    await page.mouse.up()
    await expect(landed).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
}

/** CrudForm selects load their options asynchronously: reopen until the option is there. */
async function pickOption(page: Page, comboboxName: string, option: string | RegExp) {
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.getByRole('combobox', { name: comboboxName }).click()
    await page.getByRole('option', { name: option }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

async function clickUntil(target: Locator, attribute: string, expected: string) {
  await expect(async () => {
    if ((await target.getAttribute(attribute)) !== expected) await target.click()
    await expect(target).toHaveAttribute(attribute, expected, { timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

test.describe('TC-REPORTS-011: report builder UI', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  const source = `qa-builder-011-${Date.now().toString(36)}`
  const reportIds: string[] = []
  const dealIds: string[] = []
  let token = ''
  let folderId = ''

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    for (const deal of [
      { status: 'open', valueAmount: 100, valueCurrency: 'USD', expectedCloseAt: '2026-01-15T12:00:00Z' },
      { status: 'won', valueAmount: 300, valueCurrency: 'USD', expectedCloseAt: '2026-05-10T12:00:00Z' },
      { status: 'won', valueAmount: 400, valueCurrency: 'EUR', expectedCloseAt: '2026-08-10T12:00:00Z' },
    ]) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { title: `TC011 ${deal.status}`, source, ...deal } })
      expect(response.ok()).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
  })

  test.afterAll(async ({ request }) => {
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
  })

  const createViaApi = async (request: Parameters<typeof apiRequest>[0], name: string, definition: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC011 ${name} ${source}`, type: definition.type, datasetId: 'customers.deals', definition },
    })
    expect(response.status()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }
  const readReport = async (request: Parameters<typeof apiRequest>[0], id: string) => {
    const response = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token })
    return ((await response.json()) as { items: Array<{ type: string; name: string; definition: Record<string, unknown> }> }).items[0]
  }
  const resaveFromBuilder = async (page: Page, id: string) => {
    await page.goto(`/backend/reports/${id}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
    await page.getByRole('button', { name: 'Settings' }).click()
    const nameBox = page.getByRole('dialog').getByRole('textbox', { name: 'Name' })
    await nameBox.fill(`${await nameBox.inputValue()} renamed`)
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).last().click()
    await page.locator('main').getByRole('button', { name: 'Save', exact: true }).first().click()
    await expect(page.getByText('Report saved.')).toBeVisible()
  }

  test('create, configure, save, reload and run a grouped report', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto('/backend/reports/new')
    await page.getByRole('textbox', { name: 'Name *' }).fill(`TC011 e2e ${source}`)
    await pickOption(page, 'Dataset *', /\(customers\.deals\)/)
    await pickOption(page, 'Folder *', 'My Reports / My Reports')
    await page.getByRole('button', { name: 'Create report' }).first().click()
    await page.waitForURL(/\/backend\/reports\/[0-9a-f-]{36}\?view=configure$/)
    const id = new URL(page.url()).pathname.split('/').pop()!
    reportIds.push(id)

    await page.getByRole('combobox', { name: 'Report type' }).selectOption('grouped')
    await dragFieldToZone(page, 'Status', 'groupBy', page.getByRole('button', { name: 'Remove Status' }))
    await dragFieldToZone(page, 'Value', 'measures', page.getByRole('button', { name: 'Remove measure' }))
    // Under load a click right after a drag can be swallowed: retry until the state changed.
    // Totals live in their own tab for grouped reports.
    await clickUntil(page.getByRole('tab', { name: 'Totals' }), 'aria-selected', 'true')
    await clickUntil(page.getByRole('switch', { name: 'Grand total' }), 'aria-checked', 'true')
    await clickUntil(page.getByRole('tab', { name: /Filters/ }), 'aria-selected', 'true')
    await page.getByRole('tabpanel').getByRole('button', { name: 'Add filter', exact: true }).click()
    await page.getByRole('button', { name: /^Source source/ }).click()
    // An enum filter opens as "is any of" with a pick list of the field's values.
    await expect(page.getByTestId('reports-filter-not-applied')).toBeVisible()
    await page.getByTestId('reports-filter-enum-multiselect').click()
    await page.getByRole('checkbox', { name: source, exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('reports-filter-not-applied')).toHaveCount(0)
    await page.locator('main').getByRole('button', { name: 'Save', exact: true }).first().click()
    await expect(page.getByText('Report saved.')).toBeVisible()

    const saved = await readReport(request, id)
    expect(saved.definition).toMatchObject({
      type: 'grouped',
      groupBy: ['status'],
      measures: [{ field: 'value_amount', aggregation: 'sum' }],
      filters: [{ kind: 'literal', field: 'source', op: 'in', value: [source] }],
      showGrandTotal: true,
    })
    expect(saved.type, 'report type column follows the definition').toBe('grouped')

    await page.reload()
    await expect(page.getByRole('combobox', { name: 'Report type' })).toHaveValue('grouped')
    await expect(page.getByRole('button', { name: 'Remove Status' })).toBeVisible()
    await page.getByRole('tab', { name: 'Totals' }).click()
    await expect(page.getByRole('switch', { name: 'Grand total' })).toHaveAttribute('aria-checked', 'true')

    await page.getByRole('button', { name: 'Run', exact: true }).click()
    const table = page.locator('table').last()
    // Status values show their deal_status dictionary label.
    await expect(table).toContainText(/open/i)
    await expect(table).toContainText(/won/i)
    await expect(table).toContainText(/grand total/i)
  })

  test('re-saving from the builder keeps pivot granularity and chart options', async ({ page, request }) => {
    await login(page, 'admin')
    const pivotId = await createViaApi(request, 'pivot', {
      type: 'pivot',
      rows: ['status'],
      cols: ['expected_close_at'],
      granularity: { expected_close_at: 'quarter' },
      value: { field: 'value_amount', aggregation: 'count', alias: 'n' },
      filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
    })
    const chartId = await createViaApi(request, 'chart', {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['n'], xAxisLabel: 'Status axis', yAxisLabel: 'Deals', palette: ['accent'] },
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
    })
    await resaveFromBuilder(page, pivotId)
    await resaveFromBuilder(page, chartId)
    expect((await readReport(request, pivotId)).definition.granularity).toEqual({ expected_close_at: 'quarter' })
    expect((await readReport(request, chartId)).definition.chart).toMatchObject({ xAxisLabel: 'Status axis', yAxisLabel: 'Deals', palette: ['accent'] })
  })

  test('a chart over a mixed-currency money measure renders', async ({ page, request }) => {
    await login(page, 'admin')
    const id = await createViaApi(request, 'mixed chart', {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['v'] },
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
    })
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(`/backend/reports/${id}`)
    // The live preview runs after load; wait until the chart or the error boundary shows up.
    await expect(page.locator('.recharts-wrapper').or(page.getByText('Something went wrong')).first()).toBeVisible({ timeout: 30_000 })
    await expect(page.getByText('Something went wrong')).toHaveCount(0)
    expect(errors.filter((message) => /maximumFractionDigits/.test(message))).toEqual([])
  })

  test('an empty group-by zone still offers "Add field"', async ({ page, request }) => {
    await login(page, 'admin')
    const id = await createViaApi(request, 'empty zones', { type: 'flat_list', fields: ['id'], filters: [], sort: [] })
    await page.goto(`/backend/reports/${id}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).selectOption('grouped')
    const groupBy = page.locator('[data-zone-id="groupBy"]')
    await expect(groupBy.getByRole('button', { name: 'Add field' })).toBeVisible()
    await expect(page.locator('[data-zone-id="measures"]').getByRole('button', { name: 'Add measure' })).toBeVisible()
  })

  test('the dataset picker shows names, not raw snapshot ids', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/reports/new')
    await pickOption(page, 'Dataset *', /\(customers\.deals\)/)
    await page.getByRole('combobox', { name: 'Dataset *' }).click()
    await expect(page.getByRole('option').first()).toBeVisible()
    const labels = await page.getByRole('option').allInnerTexts()
    const rawIds = labels.filter((label) => /^reports\.snapshot_[0-9a-f]{32}\b/.test(label.trim()))
    expect(rawIds).toEqual([])
  })
})
