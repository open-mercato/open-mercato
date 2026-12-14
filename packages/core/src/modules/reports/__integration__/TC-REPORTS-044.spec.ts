import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-044: builder polish (spec `2026-12-11-reports-review-feedback-round-2.md` #1, #2, #3, #6).
 *
 *  1. Measure picker: Numbers / Dates / collapsed Count only; a number adds `sum`, a date `max`,
 *     a count-only field `count_distinct`, and each aggregation select offers only what the field allows.
 *  2. Computed section of the field palette: no "Computed fields" tab; +Formula adds a formula the
 *     chip can edit; deleting a formula the report uses asks first, then removes it everywhere.
 *  3. A money row formula inherits the currency of the money field it reads.
 *  4. Week buckets read "W<nn> (<from>–<to>)".
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type Column = { key: string; kind: string; currency?: string; currencyField?: string }
type SavedReport = { id: string; definition: Record<string, unknown> }

const stamp = Date.now().toString(36)
const source = `qa-polish-044-${stamp}`

test.describe('TC-REPORTS-044: builder polish', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  let token = ''
  let folderId = ''
  const dealIds: string[] = []
  const reportIds: string[] = []
  const errors: string[] = []

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: source })

  const create = async (request: APIRequestContext, name: string, definition: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC044 ${name} ${stamp}`, type: definition.type, datasetId: 'customers.deals', definition },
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
  const openBuilder = async (page: Page, id: string) => {
    await page.goto(`/backend/reports/${id}?view=configure`)
    await page.getByRole('combobox', { name: 'Report type' }).waitFor()
  }
  const save = async (page: Page) => {
    const saved = page.waitForResponse((response) => response.url().includes('/api/reports/reports') && response.request().method() === 'PUT')
    await page.locator('main').getByRole('button', { name: 'Save', exact: true }).first().click()
    expect((await saved).status()).toBe(200)
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    for (const deal of [
      { key: 'a', status: 'open', valueAmount: 100, valueCurrency: 'USD', probability: 50, expectedCloseAt: '2026-12-01T12:00:00Z' },
      { key: 'b', status: 'won', valueAmount: 300, valueCurrency: 'USD', probability: 20, expectedCloseAt: '2026-12-03T12:00:00Z' },
    ]) {
      const { key, ...data } = deal
      const response = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { title: `TC044 ${key} ${stamp}`, source, ...data } })
      expect(response.ok(), await response.text()).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
  })

  test.afterAll(async ({ request }) => {
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
  })

  test.beforeEach(async ({ page }) => {
    page.on('pageerror', (error) => errors.push(error.message))
    await login(page, 'admin')
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  test('measure picker groups fields and picks a default aggregation per group', async ({ page }) => {
    const id = await create(page.request, 'measures', {
      type: 'grouped',
      fields: [],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }],
      filters: [SRC()],
      sort: [],
    })
    await openBuilder(page, id)
    const measures = page.locator('[data-zone-id="measures"]')
    const pick = async (group: 'numbers' | 'dates' | 'count_only', key: string) => {
      await measures.getByRole('button', { name: 'Add measure', exact: true }).first().click()
      const picker = page.getByTestId('reports-measure-picker')
      await expect(picker.getByTestId('reports-measure-group-numbers')).toBeVisible()
      if (group === 'count_only') {
        await expect(picker.getByTestId(`reports-picker-field-${key}`)).toHaveCount(0)
        await picker.getByTestId('reports-measure-group-count_only-toggle').click()
      }
      await picker.getByTestId(`reports-measure-group-${group}`).getByTestId(`reports-picker-field-${key}`).click()
    }
    await pick('numbers', 'value_amount')
    await pick('dates', 'expected_close_at')
    await pick('count_only', 'status')
    const selects = measures.locator('select')
    await expect(selects).toHaveCount(4)
    await expect(selects.nth(1)).toHaveValue('sum')
    await expect(selects.nth(2)).toHaveValue('max')
    await expect(selects.nth(3)).toHaveValue('count_distinct')
    await expect(selects.nth(1).locator('option')).toHaveCount(5)
    await expect(selects.nth(2).locator('option')).toHaveCount(3)
    await expect(selects.nth(3).locator('option')).toHaveCount(2)
    await save(page)
  })

  test('computed fields live in the palette: add, edit from a chip, delete with confirmation', async ({ page, request }) => {
    const id = await create(request, 'computed', { type: 'flat_list', fields: ['title', 'value_amount'], filters: [SRC()], sort: [] })
    await openBuilder(page, id)
    await expect(page.getByRole('tab', { name: /Computed/ })).toHaveCount(0)
    const section = page.getByTestId('reports-computed-section')
    await section.getByTestId('reports-add-formula').click()
    await page.getByTestId('reports-formula-alias').fill('half_value')
    await page.getByTestId('reports-formula-kind').selectOption('money')
    await page.getByTestId('reports-formula-expr').fill('value_amount / 2')
    await expect(page.getByTestId('reports-formula-status')).toContainText('Valid formula', { timeout: 10_000 })
    await expect(page.getByTestId('reports-formula-mixed-currency')).toHaveCount(0)
    await page.getByTestId('reports-formula-submit').click()
    await expect(section.getByText('half_value').first()).toBeVisible()

    // Use it as a column (drag-free: the zone picker lists computed fields too), then edit it from the chip.
    await page.locator('main').getByRole('button', { name: 'Add field', exact: true }).first().click()
    await page.getByTestId('reports-picker-field-half_value').click()
    await page.locator('main').getByTestId('reports-chip-edit-computed').first().click()
    await expect(page.getByTestId('reports-formula-dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await save(page)
    expect((await read(request, id)).definition.fields).toEqual(['title', 'value_amount', 'half_value'])

    // Deleting a used formula asks first; Remove strips the column too.
    await section.getByRole('button', { name: 'Delete half_value' }).click()
    const confirm = page.getByRole('alertdialog')
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Remove', exact: true }).click()
    await expect(section.getByText('half_value')).toHaveCount(0)
    await save(page)
    const saved = (await read(request, id)).definition
    expect(saved.fields).toEqual(['title', 'value_amount'])
    expect(saved.formulas ?? []).toEqual([])
  })

  test('a money formula inherits the row currency', async ({ request }) => {
    const response = await apiRequest(request, 'POST', '/api/reports/preview', {
      token,
      data: {
        datasetId: 'customers.deals',
        definition: {
          type: 'flat_list',
          fields: ['title', 'weighted'],
          filters: [SRC()],
          sort: [{ field: 'value_amount', dir: 'asc' }],
          formulas: [{ alias: 'weighted', kind: 'money', expr: 'value_amount * probability / 100' }],
        },
      },
    })
    expect(response.status(), await response.text()).toBe(200)
    const body = (await response.json()) as { rows?: Array<Record<string, unknown>>; meta?: { columns?: Column[] } }
    expect(body.meta?.columns?.find((column) => column.key === 'weighted')).toMatchObject({ kind: 'money', currencyField: 'value_currency' })
    expect(body.rows?.map((row) => [Number(row.weighted), row.value_currency])).toEqual([[50, 'USD'], [60, 'USD']])
  })

  test('week buckets show the ISO week with its date range', async ({ page, request }) => {
    const id = await create(request, 'weeks', {
      type: 'grouped',
      fields: [],
      groupBy: ['expected_close_at'],
      granularity: { expected_close_at: 'week' },
      measures: [{ field: 'id', aggregation: 'count', alias: 'deals' }],
      filters: [SRC()],
      sort: [],
    })
    await page.goto(`/backend/reports/${id}`)
    const firstCell = page.getByTestId('reports-result-row').first().locator('td').first()
    await expect(firstCell).toHaveText(/^W49( 2026)? \(.+–.+\)$/, { timeout: 30_000 })
  })
})
