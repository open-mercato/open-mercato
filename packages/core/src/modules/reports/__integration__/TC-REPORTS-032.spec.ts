import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import JSZip from 'jszip'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-032: report builder editors in the browser
 * (specs `2026-12-02-reports-authoring-parity.md`, `2026-05-15-reports-and-analytics-module.md`).
 *
 *  1. Numbered filters, live-validated filter logic and the relative date picker save and run.
 *  2. A joined (many-to-one) column picked from the field list saves and runs.
 *  3. Cross filters (with / without related records, with a condition) save and run.
 *  4. Bucket, row formula and summary formula dialogs: Escape cancels, Cmd/Ctrl+Enter submits,
 *     invalid input is reported, the saved definition and the run agree.
 *  5. Subtotals, group collapse, Show details (Details rows, `?details=1`), Subtotals only.
 *  6. Conditional formatting from the column menu colours the cell and fills the XLSX cell.
 *  7. Type switch A -> B -> A without edits restores A exactly and warns about what B drops.
 *  8. Parameters: key validation in the Parameters tab, the run parameter bar and `parameter_required`.
 *  9. Delete report + Undo from the last-operation banner.
 * 10. Line, pie, donut, area, scatter and combo charts render without page errors.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type Row = Record<string, unknown>
type SavedReport = { id: string; type: string; definition: Record<string, unknown>; parameters?: unknown[] }

const DAY = 24 * 60 * 60 * 1000

test.describe('TC-REPORTS-032: report builder editors', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  const source = `qa-ed-032-${Date.now().toString(36)}`
  const title = (key: string) => `TC032 ${key} ${source}`
  let token = ''
  let folderId = ''
  const reportIds: string[] = []
  const dealIds: string[] = []
  const companyIds: Record<string, string> = {}
  const orderIds: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id

    for (const key of ['withDeal', 'noDeal']) {
      const response = await apiRequest(request, 'POST', '/api/customers/companies', {
        token,
        data: { displayName: title(key), source, lifecycleStage: 'qa-032-stage' },
      })
      expect(response.ok(), `company ${key}`).toBe(true)
      companyIds[key] = ((await response.json()) as { id: string }).id
    }
    const recent = new Date(Date.now() - 5 * DAY).toISOString()
    for (const deal of [
      { key: 'open', status: 'open', valueAmount: 100, valueCurrency: 'USD', probability: 10, expectedCloseAt: '2026-01-15T12:00:00Z' },
      { key: 'won-usd', status: 'won', valueAmount: 300, valueCurrency: 'USD', probability: 30, expectedCloseAt: recent, companyIds: [companyIds.withDeal] },
      { key: 'won-eur', status: 'won', valueAmount: 900, valueCurrency: 'EUR', probability: 90, expectedCloseAt: '2027-01-10T12:00:00Z' },
      { key: 'lost', status: 'lost', valueAmount: 50, valueCurrency: 'USD', probability: 50 },
    ]) {
      const { key, ...data } = deal
      const response = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { title: title(key), source, ...data } })
      expect(response.ok(), `deal ${key}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
    const order = await apiRequest(request, 'POST', '/api/sales/orders', {
      token,
      data: {
        currencyCode: 'USD',
        externalReference: source,
        customerEntityId: companyIds.withDeal,
        lines: [{ currencyCode: 'USD', quantity: 1, name: 'TC032 line', unitPriceNet: 10, unitPriceGross: 10 }],
      },
    })
    expect(order.ok(), 'order').toBe(true)
    orderIds.push(((await order.json()) as { id: string }).id)
  })

  test.afterAll(async ({ request }) => {
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id).catch(() => undefined)
    for (const id of orderIds) await deleteEntityByBody(request, token, '/api/sales/orders', id).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id).catch(() => undefined)
    for (const id of Object.values(companyIds)) await deleteEntityByBody(request, token, '/api/customers/companies', id).catch(() => undefined)
  })

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: source })

  const create = async (request: APIRequestContext, name: string, datasetId: string, definition: Record<string, unknown>, parameters?: unknown[]) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC032 ${name} ${source}`, type: definition.type, datasetId, definition, ...(parameters ? { parameters } : {}) },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }
  const read = async (request: APIRequestContext, id: string): Promise<SavedReport> => {
    const response = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token })
    return ((await response.json()) as { items: SavedReport[] }).items[0]
  }
  const run = async (request: APIRequestContext, id: string, params?: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${id}/run`, { token, data: { mode: 'sync', ...(params ? { params } : {}) } })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as { rows?: Row[]; error?: { code?: string } } }
  }
  const openBuilder = async (page: Page, id: string) => {
    await page.goto(`/backend/reports/${id}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
  }
  const save = async (page: Page) => {
    const saved = page.waitForResponse((response) => response.url().includes('/api/reports/reports') && response.request().method() === 'PUT')
    await page.locator('main').getByRole('button', { name: 'Save', exact: true }).first().click()
    expect((await saved).status()).toBe(200)
    await expect(page.getByText('Report saved.').last()).toBeVisible()
  }
  const runInUi = async (page: Page) => {
    await page.getByRole('button', { name: 'Run', exact: true }).first().click()
    await expect(page.getByRole('tab', { name: 'Report', exact: true })).toHaveAttribute('aria-selected', 'true')
  }
  const pickField = async (page: Page, buttonLabel: string, fieldKey: string, scope = page.locator('main')) => {
    await scope.getByRole('button', { name: buttonLabel, exact: true }).first().click()
    await page.locator('button').filter({ hasText: new RegExp(`^.*${fieldKey.replace('.', '\\.')} · `) }).first().click()
  }
  const resultRows = (page: Page, kind?: 'detail' | 'subtotal' | 'total') =>
    kind ? page.locator(`[data-testid="reports-result-row"][data-row-kind="${kind}"]`) : page.getByTestId('reports-result-row')

  test('numbered filters, filter logic and the relative date picker', async ({ page, request }) => {
    const id = await create(request, 'logic', 'customers.deals', {
      type: 'flat_list',
      fields: ['title', 'status'],
      filters: [SRC(), { kind: 'literal', field: 'status', op: 'eq', value: 'open' }, { kind: 'literal', field: 'status', op: 'eq', value: 'won' }],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    await page.getByRole('tab', { name: /Filters/ }).click()
    await expect(page.getByTestId('reports-filter-number')).toHaveText(['1', '2', '3'])

    await page.getByTestId('reports-filter-logic-add').click()
    const logic = page.getByTestId('reports-filter-logic-input')
    await logic.fill('1 AND 2')
    await expect(page.getByTestId('reports-filter-logic-error')).toHaveText('Filter 3 is not used in the logic.')
    await logic.fill('1 AND (2 OR')
    await expect(page.getByTestId('reports-filter-logic-error')).toContainText('ends too early')
    await logic.fill('1 AND 5')
    await expect(page.getByTestId('reports-filter-logic-error')).toHaveText('Filter 5 does not exist (there are 3 filters).')
    await logic.fill('1 AND (2 OR 3)')
    await expect(page.getByTestId('reports-filter-logic-error')).toHaveCount(0)

    await pickField(page, 'Add relative date', 'expected_close_at', page.getByRole('tabpanel'))
    await expect(page.getByTestId('reports-filter-number')).toHaveCount(4)
    await expect(page.getByTestId('reports-filter-logic-error')).toHaveText('Filter 4 is not used in the logic.')
    const editor = page.getByTestId('reports-relative-date-editor')
    await expect(editor.getByRole('combobox', { name: 'Condition' })).toHaveValue('within')
    await expect(editor.getByRole('spinbutton', { name: 'Offset' })).toHaveValue('-30')
    await editor.getByRole('spinbutton', { name: 'Offset' }).fill('-60')
    await editor.getByRole('combobox', { name: 'Unit' }).selectOption('day')
    await logic.fill('1 AND (2 OR 3) AND 4')
    await expect(page.getByTestId('reports-filter-logic-error')).toHaveCount(0)
    await save(page)

    const saved = await read(request, id)
    expect(saved.definition.filterLogic).toBe('1 AND (2 OR 3) AND 4')
    expect((saved.definition.filters as unknown[])[3]).toEqual({ kind: 'relative_date', field: 'expected_close_at', op: 'within', anchor: 'today', offset: -60, unit: 'day' })
    const result = await run(request, id)
    expect(result.status).toBe(200)
    expect(result.body.rows?.map((row) => row.title)).toEqual([title('won-usd')])

    await runInUi(page)
    await expect(resultRows(page)).toHaveCount(1)
    await expect(resultRows(page).first()).toContainText(title('won-usd'))
  })

  test('a joined column picked from the field list saves and runs', async ({ page, request }) => {
    const id = await create(request, 'join', 'sales.orders', {
      type: 'flat_list',
      fields: ['order_number'],
      filters: [{ kind: 'literal', field: 'external_reference', op: 'eq', value: source }],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    // `display_name` is encrypted in this tenant, and encrypted joined columns are denied by design
    // (authoring-parity spec): use a plain column of the joined customer.
    await pickField(page, 'Add field', 'customer_entity.lifecycle_stage', page.locator('[data-zone-id="fields"]'))
    await expect(page.locator('[data-zone-id="fields"]').getByRole('button', { name: /^Remove .*›/ })).toBeVisible()
    await save(page)
    expect((await read(request, id)).definition.fields).toEqual(['order_number', 'customer_entity.lifecycle_stage'])
    const result = await run(request, id)
    expect(result.status, JSON.stringify(result.body)).toBe(200)
    expect(result.body.rows?.map((row) => row['customer_entity.lifecycle_stage'])).toEqual(['qa-032-stage'])
    await runInUi(page)
    await expect(resultRows(page).first()).toContainText('qa-032-stage')
  })

  test('cross filters: with / without related deals, with a condition', async ({ page, request }) => {
    const id = await create(request, 'cross', 'customers.entities', {
      type: 'flat_list',
      fields: ['display_name'],
      filters: [SRC()],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    await page.getByRole('tab', { name: /Filters/ }).click()
    await page.getByTestId('reports-add-cross-filter').click()
    const cross = page.getByTestId('reports-cross-filter')
    await cross.getByTestId('reports-cross-filter-relation').selectOption('company_deals')
    await cross.getByTestId('reports-cross-filter-mode').selectOption('with')
    await cross.getByTestId('reports-cross-filter-add-condition').selectOption('literal:status')
    const condition = cross.getByTestId('reports-cross-filter-condition')
    await expect(condition).toHaveCount(1)
    // An enum condition opens as "is any of" with the related dataset's values.
    await condition.getByTestId('reports-filter-enum-multiselect').click()
    await page.getByRole('checkbox', { name: /won/i }).click()
    await page.keyboard.press('Escape')
    await save(page)

    const saved = await read(request, id)
    expect(saved.definition.crossFilters).toEqual([
      { relation: 'company_deals', with: true, filters: [{ kind: 'literal', field: 'status', op: 'in', value: ['won'] }] },
    ])
    expect((await run(request, id)).body.rows?.map((row) => row.display_name)).toEqual([title('withDeal')])

    await cross.getByTestId('reports-cross-filter-mode').selectOption('without')
    await save(page)
    expect((await run(request, id)).body.rows?.map((row) => row.display_name)).toEqual([title('noDeal')])
    await runInUi(page)
    await expect(resultRows(page)).toHaveCount(1)
    await expect(resultRows(page).first()).toContainText(title('noDeal'))
  })

  test('bucket, formula and summary formula dialogs: Escape, Cmd/Ctrl+Enter and validation', async ({ page, request }) => {
    const id = await create(request, 'computed', 'customers.deals', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'value_amount', aggregation: 'sum' }],
      filters: [SRC()],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    const panel = page.getByTestId('reports-computed-section')

    // Escape cancels without adding anything.
    await page.getByTestId('reports-add-bucket').click()
    const bucketDialog = page.getByTestId('reports-bucket-dialog')
    await expect(bucketDialog).toBeVisible()
    await page.getByTestId('reports-bucket-alias').fill('cancelled_bucket')
    await page.keyboard.press('Escape')
    await expect(bucketDialog).toBeHidden()
    await expect(panel.getByText('cancelled_bucket')).toHaveCount(0)

    // Cmd/Ctrl+Enter with an incomplete draft shows the issue and keeps the dialog open.
    await page.getByTestId('reports-add-bucket').click()
    await page.getByTestId('reports-bucket-alias').fill('size_band')
    await page.getByTestId('reports-bucket-alias').press('ControlOrMeta+Enter')
    await expect(page.getByTestId('reports-bucket-issue')).toBeVisible()
    await expect(bucketDialog).toBeVisible()

    await page.getByTestId('reports-bucket-label').fill('Size band')
    await page.getByTestId('reports-bucket-field').selectOption('value_amount')
    const ranges = page.getByTestId('reports-bucket-range')
    await ranges.nth(0).getByRole('spinbutton', { name: 'Up to' }).fill('200')
    await ranges.nth(0).getByRole('textbox', { name: 'Category label' }).fill('Small')
    await page.getByTestId('reports-bucket-add-range').click()
    await ranges.nth(1).getByRole('spinbutton', { name: 'Up to' }).fill('1000')
    await ranges.nth(1).getByRole('textbox', { name: 'Category label' }).fill('Big')
    await page.getByTestId('reports-bucket-other').fill('Huge')
    await page.getByTestId('reports-bucket-other').press('ControlOrMeta+Enter')
    await expect(bucketDialog).toBeHidden()
    await expect(panel.getByText('Size band')).toBeVisible()

    // Invalid formula: the server check names the problem and Add stays disabled.
    await page.getByTestId('reports-add-formula').click()
    const formulaDialog = page.getByTestId('reports-formula-dialog')
    await page.getByTestId('reports-formula-alias').fill('bad_formula')
    await page.getByTestId('reports-formula-expr').fill('value_amount +')
    await expect(page.getByTestId('reports-formula-status')).toHaveAttribute('role', 'alert', { timeout: 10_000 })
    await expect(page.getByTestId('reports-formula-submit')).toBeDisabled()
    await page.getByTestId('reports-formula-expr').press('ControlOrMeta+Enter')
    await expect(formulaDialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(formulaDialog).toBeHidden()

    await page.getByTestId('reports-add-formula').click()
    await page.getByTestId('reports-formula-alias').fill('half_value')
    await page.getByTestId('reports-formula-expr').fill('value_amount / 2')
    await expect(page.getByTestId('reports-formula-status')).toContainText('Valid formula', { timeout: 10_000 })
    await page.getByTestId('reports-formula-expr').press('ControlOrMeta+Enter')
    await expect(formulaDialog).toBeHidden()
    await expect(panel.getByText('half_value').first()).toBeVisible()

    // Summary formula built with the "Insert a measure" button.
    await page.getByTestId('reports-add-summary-formula').click()
    await page.getByTestId('reports-formula-alias').fill('half_total')
    await formulaDialog.getByRole('button', { name: 'sum_value_amount', exact: true }).click()
    await page.getByTestId('reports-formula-expr').click()
    await page.getByTestId('reports-formula-expr').press('End')
    await page.getByTestId('reports-formula-expr').pressSequentially(' / 2')
    await expect(page.getByTestId('reports-formula-expr')).toHaveValue('sum_value_amount / 2')
    await expect(page.getByTestId('reports-formula-status')).toContainText('Valid formula', { timeout: 10_000 })
    await page.getByTestId('reports-formula-submit').click()
    await expect(formulaDialog).toBeHidden()
    await save(page)

    const saved = await read(request, id)
    expect(saved.definition.buckets).toEqual([
      { alias: 'size_band', label: 'Size band', field: 'value_amount', kind: 'ranges', otherLabel: 'Huge', ranges: [{ upTo: 200, label: 'Small' }, { upTo: 1000, label: 'Big' }] },
    ])
    expect(saved.definition.formulas).toEqual([{ alias: 'half_value', expr: 'value_amount / 2', kind: 'number' }])
    expect(saved.definition.summaryFormulas).toEqual([{ alias: 'half_total', expr: 'sum_value_amount / 2', kind: 'number' }])
    const result = await run(request, id)
    expect(result.status).toBe(200)
    const won = result.body.rows?.find((row) => row.status === 'won')
    expect(Number(won?.sum_value_amount)).toBe(1200)
    expect(Number(won?.half_total)).toBe(600)
  })

  test('subtotals, collapse, Show details and Subtotals only', async ({ page, request }) => {
    const id = await create(request, 'totals', 'customers.deals', {
      type: 'grouped',
      fields: ['status', 'value_currency'],
      groupBy: ['status', 'value_currency'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    await page.getByRole('tab', { name: 'Totals' }).click()
    await page.getByRole('switch', { name: 'Subtotals', exact: true }).click()
    await save(page)
    expect((await read(request, id)).definition.showSubtotals).toBe(true)

    await runInUi(page)
    await expect(resultRows(page, 'detail')).toHaveCount(4)
    await expect(resultRows(page, 'subtotal')).toHaveCount(3)
    const toggle = page.getByTestId('reports-result-group-toggle').first()
    await toggle.click()
    await expect.poll(() => resultRows(page, 'detail').count()).toBeLessThan(4)
    await toggle.click()
    await expect(resultRows(page, 'detail')).toHaveCount(4)

    // The per-group "Show records" button is gone: the Details zone lists the records instead.
    await expect(page.getByTestId('reports-show-records')).toHaveCount(0)
    await page.getByTestId('reports-show-details-toggle').click()
    await expect(page).toHaveURL(/[?&]details=1/)
    await expect.poll(() => page.getByTestId('reports-result-detail-row').count(), { timeout: 20_000 }).toBeGreaterThanOrEqual(4)
    await expect(resultRows(page, 'subtotal')).toHaveCount(3)
    await expect(resultRows(page, 'detail')).toHaveCount(4)
    await page.getByTestId('reports-show-details-toggle').click()
    await expect(page.getByTestId('reports-result-detail-row')).toHaveCount(0, { timeout: 20_000 })
    await expect(page).not.toHaveURL(/[?&]details=1/)

    await page.getByRole('tab', { name: 'Configure', exact: true }).click()
    await page.getByRole('tab', { name: 'Totals' }).click()
    await page.getByRole('switch', { name: 'Subtotals only', exact: true }).click()
    await save(page)
    await runInUi(page)
    await expect(resultRows(page, 'subtotal')).toHaveCount(3)
    await expect(resultRows(page, 'detail')).toHaveCount(0)
  })

  test('conditional formatting colours the cell and fills the XLSX export', async ({ page, request }) => {
    const id = await create(request, 'conditional', 'customers.deals', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'total' }],
      filters: [SRC()],
      sort: [],
    })
    await login(page, 'admin')
    await openBuilder(page, id)
    await expect(resultRows(page)).toHaveCount(3, { timeout: 30_000 })
    const trigger = page.getByTestId('reports-conditional-format-trigger').last()
    await trigger.click()
    const popover = page.getByTestId('reports-conditional-format')
    const rule = popover.getByTestId('reports-conditional-rule').first()
    await rule.getByRole('combobox', { name: 'Condition' }).selectOption('gt')
    await rule.getByRole('textbox', { name: 'value' }).fill('500')
    await rule.getByRole('combobox', { name: 'Colour' }).selectOption('error')
    await rule.getByRole('textbox', { name: 'value' }).press('ControlOrMeta+Enter')
    await expect(popover).toBeHidden()
    await expect(page.locator('td[data-tone="error"]')).toHaveCount(1)
    await expect(resultRows(page).filter({ has: page.locator('td[data-tone="error"]') })).toContainText(/won/i)

    await trigger.click()
    await expect(popover).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(popover).toBeHidden()
    await save(page)
    expect((await read(request, id)).definition.conditionalFormats).toEqual([{ column: 'total', rules: [{ op: 'gt', value: 500, tone: 'error' }] }])

    const exported = await apiRequest(request, 'POST', `/api/reports/reports/${id}/export`, { token, data: { format: 'xlsx', timeZone: 'UTC' } })
    expect(exported.status()).toBe(200)
    const zip = await JSZip.loadAsync(await exported.body())
    const styles = await zip.file('xl/styles.xml')!.async('string')
    const sheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    const fills = [...styles.matchAll(/<fill>(.*?)<\/fill>/g)].map((match) => /fgColor rgb="(\w+)"/.exec(match[1])?.[1] ?? null)
    const xfs = [...(/<cellXfs[^>]*>(.*?)<\/cellXfs>/.exec(styles)?.[1] ?? '').matchAll(/<xf [^>]*fillId="(\d+)"/g)].map((match) => Number(match[1]))
    const fillOf = (style: string | undefined) => fills[xfs[Number(style ?? 0)] ?? 0]
    const totals = [...sheet.matchAll(/<c r="B(\d+)"(?: s="(\d+)")?[^>]*><v>([^<]+)<\/v><\/c>/g)].map((match) => ({ value: Number(match[3]), fill: fillOf(match[2]) }))
    expect(totals.sort((a, b) => a.value - b.value)).toEqual([
      { value: 50, fill: null },
      { value: 100, fill: null },
      { value: 1200, fill: 'FFFDE8E8' },
    ])
  })

  test('type switch flat list -> summary -> flat list restores the list and warns', async ({ page, request }) => {
    const definition = {
      type: 'flat_list',
      fields: ['title', 'status', 'value_amount'],
      filters: [SRC()],
      sort: [{ field: 'title', dir: 'asc' }],
    }
    const id = await create(request, 'switch', 'customers.deals', definition)
    await login(page, 'admin')
    await openBuilder(page, id)
    const type = page.getByRole('combobox', { name: 'Report type' })
    await type.selectOption('summary')
    await expect(page.getByText(/Summary cannot keep everything\. Not carried over: Fields: Title, Status, Value; Sort: Title\./).first()).toBeVisible()
    await expect(page.getByRole('tab', { name: /Filters & Sorting\s*1/ })).toBeVisible()
    await type.selectOption('flat_list')
    for (const label of ['Title', 'Status', 'Value']) await expect(page.getByRole('button', { name: `Remove ${label}`, exact: true })).toBeVisible()
    await save(page)
    const saved = await read(request, id)
    expect(saved.type).toBe('flat_list')
    expect(saved.definition).toMatchObject(definition)
  })

  test('parameters: key validation, the run parameter bar and parameter_required', async ({ page, request }) => {
    const id = await create(
      request,
      'params',
      'customers.deals',
      {
        type: 'flat_list',
        fields: ['title', 'status'],
        filters: [SRC(), { kind: 'parameter', field: 'status', op: 'eq', parameter: 'st' }],
        sort: [{ field: 'title', dir: 'asc' }],
      },
      [{ key: 'st', kind: 'string', required: true }],
    )
    expect((await run(request, id)).body.error?.code).toBe('parameter_required')

    await login(page, 'admin')
    await openBuilder(page, id)
    await page.getByRole('tab', { name: /Filters/ }).click()
    // The bound parameter shows as a parameter filter row (operator and parameter selects).
    await expect(page.getByRole('tabpanel')).toContainText(/Parameter\s*Status\s*=\s*st/)
    await page.getByRole('tab', { name: /Parameters/ }).click()
    const panel = page.getByRole('tabpanel')
    await expect(panel).toContainText('1 declared')
    await panel.getByRole('button', { name: 'Add parameter' }).click()
    const newKey = panel.locator('label').filter({ has: page.locator('span', { hasText: /^Key$/ }) }).locator('input').nth(1)
    await expect(newKey).toHaveValue('param1')
    await newKey.fill('1bad')
    await expect(panel.getByText('Key must start with a letter or _ and contain only letters, digits, and _')).toBeVisible()
    await newKey.fill('st')
    await expect(panel.getByText('Duplicate key')).toHaveCount(2)
    await panel.getByRole('button', { name: 'Remove parameter' }).nth(1).click()
    await expect(panel).toContainText('1 declared')

    await page.reload()
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
    await runInUi(page)
    await expect(page.getByTestId('reports-run-error')).toHaveText('Enter a value for the parameter "st" and run again.')
    const bar = page.getByTestId('reports-run-parameter-bar')
    await bar.locator('#report-run-param-st').fill('won')
    await bar.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(page.getByTestId('reports-run-error')).toHaveCount(0)
    await expect(resultRows(page)).toHaveCount(2)
    await expect(page.locator('table').last()).toContainText(title('won-eur'))
    await expect(page.locator('table').last()).not.toContainText(title('open'))
  })

  test('deleting a report offers Undo, which restores it', async ({ page, request }) => {
    const id = await create(request, 'undo', 'customers.deals', { type: 'flat_list', fields: ['title'], filters: [SRC()], sort: [] })
    await login(page, 'admin')
    await openBuilder(page, id)
    await page.getByRole('button', { name: 'Settings' }).click()
    await page.getByRole('dialog').getByRole('button', { name: /^Delete/ }).click()
    await page.getByRole('alertdialog').or(page.getByRole('dialog')).last().getByRole('button', { name: 'Confirm' }).click()
    await page.waitForURL(/\/backend\/reports$/)
    await expect(page.getByText('Report deleted.').first()).toBeVisible()
    expect(await read(request, id)).toBeUndefined()
    await page.getByRole('button', { name: /Undo/ }).click({ timeout: 10_000 })
    await expect.poll(async () => (await read(request, id))?.id ?? null).toBe(id)
  })

  test('line, pie, donut, area, scatter and combo charts render', async ({ page, request }) => {
    const twoMeasures = [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }, { field: 'id', aggregation: 'count', alias: 'n' }]
    const charts: Array<{ kind: string; definition: Record<string, unknown> }> = [
      { kind: 'line', definition: { groupBy: ['status'], measures: twoMeasures, chart: { type: 'line', xField: 'status', yFields: ['v', 'n'] } } },
      { kind: 'area', definition: { groupBy: ['status'], measures: twoMeasures, chart: { type: 'area', xField: 'status', yFields: ['v'] } } },
      { kind: 'pie', definition: { groupBy: ['status'], measures: twoMeasures.slice(0, 1), chart: { type: 'pie', xField: 'status', yFields: ['v'] } } },
      { kind: 'donut', definition: { groupBy: ['status'], measures: twoMeasures.slice(0, 1), chart: { type: 'donut', xField: 'status', yFields: ['v'] } } },
      { kind: 'combo', definition: { groupBy: ['status'], measures: twoMeasures, chart: { type: 'combo', xField: 'status', yFields: ['v', 'n'] } } },
      { kind: 'scatter', definition: { groupBy: ['probability'], measures: twoMeasures.slice(0, 1), chart: { type: 'scatter', xField: 'probability', yFields: ['v'] } } },
    ]
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
    page.on('console', (message) => { if (message.type() === 'error') errors.push(`console: ${message.text()}`) })
    await login(page, 'admin')
    for (const chart of charts) {
      const id = await create(request, `chart ${chart.kind}`, 'customers.deals', { type: 'chart', filters: [SRC()], ...chart.definition })
      errors.length = 0
      await openBuilder(page, id)
      const wrapper = page.locator('.recharts-wrapper').first()
      await expect(wrapper.or(page.getByText('Something went wrong')).first(), chart.kind).toBeVisible({ timeout: 30_000 })
      await expect(page.getByText('Something went wrong'), chart.kind).toHaveCount(0)
      await expect(wrapper.locator('svg').first(), chart.kind).toBeVisible()
      await expect
        .poll(() => wrapper.locator('path.recharts-sector, path.recharts-rectangle, path.recharts-curve, .recharts-scatter-symbol, .recharts-symbols').count(), { message: `${chart.kind} draws marks` })
        .toBeGreaterThan(0)
      expect(errors, chart.kind).toEqual([])
    }
  })
})
