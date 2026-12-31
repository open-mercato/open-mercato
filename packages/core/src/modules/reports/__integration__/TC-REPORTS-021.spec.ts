import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-021: reports list and report page in the browser.
 *
 *  1. The reports list shows dataset names (never the dataset id) and search narrows it.
 *  2. A new report from /backend/reports/new opens the builder; the header names the dataset.
 *  3. Run on a flat list of 105 rows shows the first keyset page of 100 and "Load more" reads the rest.
 *  4. Changing the sort direction in "Filters & Sorting" and saving reverses the run order.
 *  5. The export menu offers every format; a small CSV export downloads with labelled columns.
 *  6. The settings dialog names the dataset and saves the result cache TTL through a labelled input.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type ReportItem = { id: string; name: string; definition: Record<string, unknown> }

const DEAL_COUNT = 105

/** CrudForm selects load their options asynchronously: reopen until the option is there. */
async function pickOption(page: Page, comboboxName: string, option: string | RegExp) {
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.getByRole('combobox', { name: comboboxName }).click()
    await page.getByRole('option', { name: option }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

test.describe('TC-REPORTS-021: reports list and report page UI', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const source = `qa-ui-021-${Date.now().toString(36)}`
  const reportIds: string[] = []
  const dealIds: string[] = []
  let token = ''
  let folderId = ''
  let flatId = ''
  let smallId = ''

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000)
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    for (let index = 0; index < DEAL_COUNT; index += 1) {
      const title = `TC021 deal ${String(index).padStart(3, '0')}`
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        data: { title, source, status: index % 2 ? 'open' : 'win', valueAmount: 100 + index, valueCurrency: 'USD' },
      })
      expect(response.ok(), `create deal ${index}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
    const create = async (name: string, definition: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId, name: `TC021 ${name} ${source}`, type: definition.type, datasetId: 'customers.deals', definition },
      })
      expect(response.status()).toBe(201)
      const id = ((await response.json()) as { id: string }).id
      reportIds.push(id)
      return id
    }
    const sourceFilter = { kind: 'literal', field: 'source', op: 'eq', value: source }
    flatId = await create('flat', { type: 'flat_list', fields: ['title', 'status', 'value_amount'], filters: [sourceFilter], sort: [{ field: 'title', dir: 'asc' }] })
    smallId = await create('small', {
      type: 'flat_list',
      fields: ['title', 'status'],
      // title is encrypted at rest, so the narrow report filters on the plain value column:
      // deals 000..002 carry 100..102.
      filters: [
        sourceFilter,
        { kind: 'literal', field: 'value_amount', op: 'gte', value: 100 },
        { kind: 'literal', field: 'value_amount', op: 'lte', value: 102 },
      ],
      sort: [{ field: 'title', dir: 'asc' }],
    })
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(180_000)
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
  })

  const readReport = async (request: Parameters<typeof apiRequest>[0], id: string): Promise<ReportItem> => {
    const response = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token })
    return ((await response.json()) as { items: ReportItem[] }).items[0]
  }

  test('the list shows dataset names and search narrows it', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/reports')
    await page.getByRole('searchbox', { name: /Search reports/ }).fill(source)
    const row = page.getByRole('row', { name: new RegExp(`TC021 flat ${source}`) })
    await expect(row).toBeVisible()
    await expect(page.getByRole('row', { name: new RegExp(`TC021 small ${source}`) })).toBeVisible()
    await expect(row).not.toContainText('customers.deals')
    await expect(row.getByRole('cell').nth(2)).not.toHaveText('')
    await page.getByRole('searchbox', { name: /Search reports/ }).fill(`${source}-nothing-matches`)
    await expect(page.getByRole('row', { name: new RegExp(`TC021 flat ${source}`) })).toHaveCount(0)
  })

  test('a new report opens the builder and the header names the dataset', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/reports/new')
    await page.getByRole('textbox', { name: 'Name *' }).fill(`TC021 new ${source}`)
    await pickOption(page, 'Dataset *', /\(customers\.deals\)/)
    await pickOption(page, 'Folder *', 'My Reports / My Reports')
    await page.getByRole('button', { name: 'Create report' }).first().click()
    await page.waitForURL(/\/backend\/reports\/[0-9a-f-]{36}\?view=configure$/)
    reportIds.push(new URL(page.url()).pathname.split('/').pop()!)
    await expect(page.getByRole('heading', { level: 1, name: `TC021 new ${source}` })).toBeVisible()
    const metaLine = page.locator('main h1 + p').first()
    await expect(metaLine).toContainText('Flat list')
    await expect(metaLine).not.toContainText('customers.deals')
    await expect(page.getByRole('combobox', { name: 'Report type' })).toHaveValue('flat_list')
  })

  test('run reads the first page of 100 rows and Load more reads the rest', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${flatId}`)
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    const table = page.locator('main table').last()
    await expect(table.locator('tbody tr')).toHaveCount(100)
    await expect(table.locator('tbody tr').first()).toContainText('TC021 deal 000')
    await page.getByRole('button', { name: 'Load more' }).click()
    await expect(table.locator('tbody tr')).toHaveCount(DEAL_COUNT)
    await expect(table.locator('tbody tr').last()).toContainText(`TC021 deal ${String(DEAL_COUNT - 1).padStart(3, '0')}`)
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0)
  })

  test('descending sort saved from the builder reverses the run order', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${flatId}?view=configure`)
    await page.getByRole('tab', { name: 'Filters & Sorting' }).click()
    await page.getByRole('tabpanel').getByRole('combobox', { name: 'Direction' }).first().selectOption({ label: 'Descending' })
    await page.locator('main').getByRole('button', { name: 'Save', exact: true }).first().click()
    await expect(page.getByText('Report saved.')).toBeVisible()
    expect((await readReport(request, flatId)).definition.sort).toEqual([{ field: 'title', dir: 'desc' }])
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    const table = page.locator('main table').last()
    await expect(table.locator('tbody tr').first()).toContainText(`TC021 deal ${String(DEAL_COUNT - 1).padStart(3, '0')}`)
  })

  test('the export menu offers every format and a small CSV downloads with labelled columns', async ({ page }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${smallId}`)
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    for (const format of ['Export CSV', 'Export Excel (XLSX)', 'Export JSON', 'Export PDF', 'Export XML', 'Export Markdown']) {
      await expect(page.getByRole('button', { name: format })).toBeVisible()
    }
    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export CSV' }).click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toMatch(/\.csv$/)
    const stream = await download.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    const lines = Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '').trim().split(/\r?\n/)
    expect(lines[0]).toBe('Title,Status')
    expect(lines.slice(1)).toEqual(['TC021 deal 000,win', 'TC021 deal 001,open', 'TC021 deal 002,win'])
  })

  test('settings name the dataset and save the cache TTL through a labelled input', async ({ page, request }) => {
    await login(page, 'admin')
    await page.goto(`/backend/reports/${smallId}`)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Metadata' })
    await expect(dialog).toBeVisible()
    await expect(dialog).not.toContainText('customers.deals')
    const ttl = dialog.getByRole('spinbutton', { name: 'Result cache (minutes)' })
    await ttl.fill('15')
    await dialog.getByTestId('reports-performance-settings').getByRole('button', { name: 'Save' }).first().click()
    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', `/api/reports/reports/${smallId}/materialization`, { token })
      return ((await response.json()) as { cacheTtlSeconds?: number | null }).cacheTtlSeconds
    }, { timeout: 15_000 }).toBe(900)
  })
})
