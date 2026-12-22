import { test, expect, type APIRequestContext, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-036: an analyst builds a report and hands it to a colleague.
 *
 * One serial browser journey with two real users (author and colleague), each in its own
 * browser context:
 *
 *  1. Author: New folder dialog -> "New report" page (dataset picked by its label) -> builder:
 *     grouped by Status, SUM of Value + COUNT of deals, grand total, a filter on the source tag
 *     and a required number parameter -> save, reload, the definition survived.
 *  2. Author: binds the parameter to a filter (Value >= @min_value) and runs it through the
 *     parameter bar; the numbers match the seeded deals.
 *  3. Author: Export menu -> XLSX and CSV downloads; headers are labels, totals match.
 *  4. Author: Share dialog -> colleague, Can view.
 *  5. Colleague: "Shared with me" -> report -> parameter -> Run: same numbers; read-only page;
 *     export needs `reports.export`; a save attempt answers 403.
 *  6. Author revokes the share; the colleague reloads and gets a clear "not visible" state.
 *  7. Author deletes the report from the list and restores it with Undo.
 *
 * Every page is watched: page errors and 5xx responses fail the step; 4xx responses the
 * journey did not expect are attached as annotations.
 */

type FolderItem = { id: string; name: string; kind: string; ownedByViewer?: boolean; permission?: string }
type ReportItem = { id: string; name: string; type: string; version: number; folderId: string; definition: Record<string, unknown>; parameters?: unknown[] }
type ShareItem = { id: string; principalType: string; principalId: string; permission: string }

const PASSWORD = 'Tc036-Reports-2026!'
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const MIN_VALUE = 150

/** Seeded deals; with `Value >= 150` only open 200/300 and win 500/700 stay. */
const DEALS: Array<{ status: string; valueAmount: number }> = [
  { status: 'open', valueAmount: 100 },
  { status: 'open', valueAmount: 200 },
  { status: 'open', valueAmount: 300 },
  { status: 'win', valueAmount: 500 },
  { status: 'win', valueAmount: 700 },
  { status: 'lost', valueAmount: 50 },
]
const EXPECTED = {
  open: { sum: 500, count: 2 },
  win: { sum: 1200, count: 2 },
  total: { sum: 1700, count: 4 },
}

type Watch = { pageErrors: string[]; serverErrors: string[]; clientErrors: string[]; consoleErrors: string[] }

function newWatch(): Watch {
  return { pageErrors: [], serverErrors: [], clientErrors: [], consoleErrors: [] }
}

/** Page errors, 5xx and 4xx responses and console errors of every page of a context. */
function watchContext(context: BrowserContext, who: string, watch: Watch) {
  const attach = (page: Page) => {
    page.on('pageerror', (error) => watch.pageErrors.push(`${who} ${page.url()}: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') watch.consoleErrors.push(`${who} ${page.url()}: ${message.text().slice(0, 300)}`)
    })
    page.on('response', (response) => {
      const status = response.status()
      if (status < 400) return
      const line = `${who} ${status} ${response.request().method()} ${response.url().replace(BASE_URL, '')}`
      if (status >= 500) watch.serverErrors.push(line)
      else watch.clientErrors.push(line)
    })
  }
  context.pages().forEach(attach)
  context.on('page', attach)
}

/** A folder shared by another user is listed as "<name> (<owner>)". */
function sharedFolderButton(page: Page, name: string): Locator {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return page.getByRole('button', { name: new RegExp(`^${escaped}( \\(.+\\))?$`) })
}

async function loginAs(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.getByRole('button', { name: /login|sign in/i }).first().click()
  await page.waitForURL(/\/backend(?:\/.*)?$/, { timeout: 30_000 })
}

/** CrudForm selects load their options asynchronously: reopen until the option is there. */
async function pickOption(page: Page, comboboxName: string, option: string | RegExp) {
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.getByRole('combobox', { name: comboboxName }).click()
    await page.getByRole('option', { name: option }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

/** Opens a builder picker ("Add field", "Add measure", "Add filter") and picks a field by its label. */
async function pickFieldByLabel(scope: Locator, buttonLabel: string, fieldLabel: string) {
  await scope.getByRole('button', { name: buttonLabel, exact: true }).first().click()
  await scope.locator('ul li button').filter({ has: scope.page().getByText(fieldLabel, { exact: true }) }).first().click()
}

function toNumber(text: string): number {
  return Number(text.replace(/[^0-9.-]/g, ''))
}

/** Result table as { header labels, rows of cell texts } read from the visible run result. */
async function readResult(page: Page) {
  const table = page.locator('main table').last()
  const headers = (await table.locator('thead th').allInnerTexts()).map((text) => text.trim()).filter(Boolean)
  const rows: Array<{ kind: string | null; cells: string[] }> = []
  for (const row of await page.getByTestId('reports-result-row').all()) {
    rows.push({ kind: await row.getAttribute('data-row-kind'), cells: (await row.locator('td').allInnerTexts()).map((text) => text.trim()) })
  }
  return { headers, rows }
}

/** Minimal XLSX reader for the module's own writer: inline strings and numeric <v> cells. */
async function readXlsx(buffer: Buffer): Promise<string[][]> {
  const zip = await JSZip.loadAsync(buffer)
  const sheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
  const shared = zip.file('xl/sharedStrings.xml')
  const sharedStrings = shared
    ? [...(await shared.async('string')).matchAll(/<si>(.*?)<\/si>/gs)].map((m) => [...m[1].matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((t) => t[1]).join(''))
    : []
  const decode = (value: string) => value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
  const colIndex = (ref: string) => {
    const letters = /^[A-Z]+/.exec(ref)![0]
    let n = 0
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
    return n - 1
  }
  const rows: string[][] = []
  for (const rowMatch of sheet.matchAll(/<row\b[^>]*>(.*?)<\/row>/gs)) {
    const cells: string[] = []
    for (const cell of rowMatch[1].matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>(.*?)<\/c>)/gs)) {
      const [, ref, attrs, inner = ''] = cell
      let value = ''
      if (/t="inlineStr"/.test(attrs)) value = [...inner.matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((t) => t[1]).join('')
      else if (/t="s"/.test(attrs)) value = sharedStrings[Number(/<v>(.*?)<\/v>/.exec(inner)?.[1] ?? -1)] ?? ''
      else value = /<v>(.*?)<\/v>/.exec(inner)?.[1] ?? ''
      cells[colIndex(ref)] = decode(value)
    }
    rows.push(Array.from(cells, (value) => value ?? ''))
  }
  return rows
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const input = text.replace(/^﻿/, '')
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i += 1 }
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1
      row.push(cell); rows.push(row); row = []; cell = ''
    } else cell += ch
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  return rows.filter((r) => r.some((value) => value !== ''))
}

/**
 * Exported table -> { status: [sum, count] } plus the header row and any total row.
 * Columns are located by header label, so a reordering does not break the check.
 */
function summarizeExport(rows: string[][]) {
  const [header, ...body] = rows
  const statusCol = header.findIndex((h) => /^status$/i.test(h))
  const sumCol = header.findIndex((h) => /value/i.test(h) && !/currency/i.test(h))
  const countCol = header.findIndex((h) => /deal id|count/i.test(h))
  const byStatus: Record<string, [number, number]> = {}
  for (const row of body) byStatus[row[statusCol] || '(blank)'] = [toNumber(row[sumCol]), toNumber(row[countCol])]
  return { header, byStatus, statusCol, sumCol, countCol }
}

test.describe.serial('TC-REPORTS-036: an analyst builds a report and hands it to a colleague', () => {
  test.describe.configure({ timeout: 240_000, retries: 0 })
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const source = `qa-036-${stamp}`
  const authorEmail = `tc036-author-${stamp}@example.com`
  const colleagueEmail = `tc036-colleague-${stamp}@example.com`
  const authorName = `TC036 Author ${stamp}`
  const colleagueName = `TC036 Colleague ${stamp}`
  const folderName = `TC036 Pipeline ${stamp}`
  const reportName = `TC036 Deals by status ${stamp}`
  const colleagueFeatures = ['reports.view', 'customers.deals.view']
  /** Responses every login makes (feature check before the session, home dashboard layout without its feature). */
  const ALWAYS_EXPECTED_4XX = [/ 401 POST \/api\/auth\/feature-check$/, /(author|colleague) 403 GET \/api\/dashboards\/layout$/]

  let adminToken = ''
  let authorToken = ''
  let colleagueToken = ''
  let authorRoleId = ''
  let colleagueRoleId = ''
  let authorId = ''
  let colleagueId = ''
  let folderId = ''
  let reportId = ''
  let exportedSheet: string[][] = []
  const dealIds: string[] = []

  let authorContext: BrowserContext
  let colleagueContext: BrowserContext
  let author: Page
  let colleague: Page
  const watch = newWatch()
  /** 4xx responses the current step expects (method + path pattern). */
  let expected4xx: RegExp[] = []

  const readReport = async (request: APIRequestContext, id = reportId): Promise<ReportItem | undefined> => {
    const response = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token: authorToken })
    expect(response.status()).toBe(200)
    return ((await response.json()) as { items: ReportItem[] }).items[0]
  }

  test.beforeAll(async ({ request, browser }: { request: APIRequestContext; browser: Browser }) => {
    test.setTimeout(180_000)
    adminToken = await getAuthToken(request)
    const context = getTokenContext(adminToken)

    const authorRole = `TC036 author ${stamp}`
    authorRoleId = await createRoleFixture(request, adminToken, { name: authorRole, tenantId: context.tenantId })
    await setRoleAclFeatures(request, adminToken, {
      roleId: authorRoleId,
      features: ['reports.view', 'reports.author', 'reports.share', 'reports.export', 'customers.deals.view', 'audit_logs.undo_self'],
    })
    authorId = await createUserFixture(request, adminToken, { email: authorEmail, password: PASSWORD, organizationId: context.organizationId, roles: [authorRole], name: authorName })

    const colleagueRole = `TC036 colleague ${stamp}`
    colleagueRoleId = await createRoleFixture(request, adminToken, { name: colleagueRole, tenantId: context.tenantId })
    await setRoleAclFeatures(request, adminToken, { roleId: colleagueRoleId, features: colleagueFeatures })
    colleagueId = await createUserFixture(request, adminToken, { email: colleagueEmail, password: PASSWORD, organizationId: context.organizationId, roles: [colleagueRole], name: colleagueName })

    authorToken = await getAuthToken(request, authorEmail, PASSWORD)
    colleagueToken = await getAuthToken(request, colleagueEmail, PASSWORD)

    for (const [index, deal] of DEALS.entries()) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: adminToken,
        data: { title: `TC036 deal ${index} ${stamp}`, source, status: deal.status, valueAmount: deal.valueAmount, valueCurrency: 'USD' },
      })
      expect(response.ok(), `create deal ${index}: ${await response.text()}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }

    authorContext = await browser.newContext({ baseURL: BASE_URL, acceptDownloads: true, viewport: { width: 1440, height: 900 } })
    colleagueContext = await browser.newContext({ baseURL: BASE_URL, acceptDownloads: true, viewport: { width: 1440, height: 900 } })
    watchContext(authorContext, 'author', watch)
    watchContext(colleagueContext, 'colleague', watch)
    author = await authorContext.newPage()
    colleague = await colleagueContext.newPage()
  })

  test.afterEach(async ({}, testInfo) => {
    const unexpected4xx = watch.clientErrors.filter((line) => ![...ALWAYS_EXPECTED_4XX, ...expected4xx].some((pattern) => pattern.test(line)))
    for (const line of unexpected4xx) testInfo.annotations.push({ type: 'unexpected-4xx', description: line })
    for (const line of watch.consoleErrors) testInfo.annotations.push({ type: 'console-error', description: line })
    if (unexpected4xx.length || watch.consoleErrors.length) {
      console.log(`[TC-REPORTS-036] ${testInfo.title}\n  4xx: ${JSON.stringify(unexpected4xx)}\n  console: ${JSON.stringify(watch.consoleErrors)}`)
    }
    const pageErrors = [...watch.pageErrors]
    const serverErrors = [...watch.serverErrors]
    watch.pageErrors.length = 0
    watch.serverErrors.length = 0
    watch.clientErrors.length = 0
    watch.consoleErrors.length = 0
    expected4xx = []
    expect(pageErrors, 'page errors').toEqual([])
    expect(serverErrors, '5xx responses').toEqual([])
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(180_000)
    await authorContext?.close().catch(() => undefined)
    await colleagueContext?.close().catch(() => undefined)
    if (reportId) await deleteEntityByBody(request, adminToken, '/api/reports/reports', reportId)
    if (folderId) await apiRequest(request, 'DELETE', `/api/reports/folders?id=${folderId}&withSchedules=true`, { token: authorToken }).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, adminToken, '/api/customers/deals', id)
    await deleteUserIfExists(request, adminToken, authorId)
    await deleteUserIfExists(request, adminToken, colleagueId)
    await deleteRoleIfExists(request, adminToken, authorRoleId)
    await deleteRoleIfExists(request, adminToken, colleagueRoleId)
  })

  test('author creates a private folder in the New folder dialog', async ({ request }) => {
    await loginAs(author, authorEmail, PASSWORD)
    await author.goto('/backend/reports')
    await author.getByRole('button', { name: 'New folder' }).click()
    const dialog = author.getByRole('dialog', { name: 'New folder' })
    await expect(dialog).toBeVisible()
    await dialog.getByLabel('Name').fill(folderName)
    await dialog.getByRole('button', { name: 'Create folder' }).click()
    await expect(dialog).toBeHidden()
    await expect(author.getByRole('button', { name: folderName, exact: true })).toBeVisible()
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: authorToken })
    const created = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.name === folderName)
    expect(created?.kind).toBe('private')
    expect(created?.ownedByViewer).toBe(true)
    folderId = created!.id
  })

  test('author creates a grouped deals report from the New report page and builds it', async ({ request }) => {
    await author.goto('/backend/reports')
    await author.getByRole('button', { name: folderName, exact: true }).click()
    await author.getByRole('link', { name: 'New report' }).first().click()
    await author.waitForURL(/\/backend\/reports\/new/)
    await author.getByRole('textbox', { name: 'Name *' }).fill(reportName)
    // Dataset by its visible label.
    await pickOption(author, 'Dataset *', /^Deals\b/)
    await expect(author.getByRole('combobox', { name: 'Dataset *' })).toContainText(/^Deals/)
    // The folder is preselected from the list (folderId in the URL).
    await expect(author.getByRole('combobox', { name: 'Folder *' })).toContainText(folderName)
    await author.getByRole('button', { name: 'Create report' }).first().click()
    await author.waitForURL(/\/backend\/reports\/[0-9a-f-]{36}\?view=configure$/)
    reportId = new URL(author.url()).pathname.split('/').pop()!
    await expect(author.getByRole('heading', { level: 1, name: reportName })).toBeVisible()
    const meta = author.locator('main h1 + p').first()
    await expect(meta).toContainText('Deals')
    await expect(meta).not.toContainText('customers.deals')

    await author.getByRole('combobox', { name: 'Report type' }).selectOption('grouped')
    const groupBy = author.locator('[data-zone-id="groupBy"]')
    const measures = author.locator('[data-zone-id="measures"]')
    await expect(groupBy).toBeVisible()
    // Whatever the type switch carried over is cleared, so the build starts from an empty canvas.
    while (await groupBy.getByRole('button', { name: /^Remove / }).count()) await groupBy.getByRole('button', { name: /^Remove / }).first().click()
    while (await measures.getByRole('button', { name: 'Remove measure' }).count()) await measures.getByRole('button', { name: 'Remove measure' }).first().click()

    await pickFieldByLabel(groupBy, 'Add field', 'Status')
    await expect(groupBy.getByRole('button', { name: 'Remove Status', exact: true })).toBeVisible()
    await pickFieldByLabel(measures, 'Add measure', 'Value')
    // Fields that can only be counted sit in the collapsed "Count only" group of the measure picker.
    await measures.getByRole('button', { name: 'Add measure', exact: true }).first().click()
    await measures.getByTestId('reports-measure-group-count_only-toggle').click()
    await measures.locator('ul li button').filter({ has: author.getByText('Deal ID', { exact: true }) }).first().click()
    const aggregations = measures.locator('select')
    await expect(aggregations).toHaveCount(2)
    await expect(aggregations.nth(0)).toHaveValue('sum')
    await expect(aggregations.nth(1)).toHaveValue('count')
    await author.getByRole('tab', { name: 'Totals' }).click()
    await author.getByRole('switch', { name: 'Grand total' }).click()

    await author.getByRole('tab', { name: /Filters & Sorting/ }).click()
    const filtersPanel = author.getByRole('tabpanel')
    await pickFieldByLabel(filtersPanel, 'Add filter', 'Source')
    const sourceRow = filtersPanel.locator('div.rounded-md').filter({ has: author.getByText('Source', { exact: true }) }).last()
    // An enum filter opens as "is any of"; switch to "=" and pick the one value from the field's values.
    await expect(sourceRow.locator('select').first()).toHaveValue('in')
    await sourceRow.locator('select').first().selectOption('eq')
    await sourceRow.locator('select').nth(1).selectOption(source)

    await author.getByRole('tab', { name: /Parameters/ }).click()
    const paramsPanel = author.getByRole('tabpanel')
    await paramsPanel.getByRole('button', { name: 'Add parameter' }).click()
    const field = (label: string) => paramsPanel.locator('label').filter({ has: author.locator('span', { hasText: new RegExp(`^${label}$`) }) })
    await field('Key').locator('input').fill('min_value')
    await field('Type').locator('select').selectOption('number')
    await paramsPanel.getByRole('checkbox', { name: 'Required' }).check()
    await expect(paramsPanel).toContainText('1 declared')

    const saved = author.waitForResponse((response) => response.url().includes('/api/reports/reports') && response.request().method() === 'PUT')
    await author.locator('main').getByRole('button', { name: 'Save', exact: true }).click()
    expect((await saved).status()).toBe(200)
    await expect(author.getByText('Report saved.').last()).toBeVisible()

    const stored = await readReport(request)
    expect(stored?.type).toBe('grouped')
    expect(stored?.folderId).toBe(folderId)
    expect(stored?.definition).toMatchObject({
      type: 'grouped',
      groupBy: ['status'],
      measures: [{ field: 'value_amount', aggregation: 'sum' }, { field: 'id', aggregation: 'count' }],
      showGrandTotal: true,
      filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
    })
    expect(stored?.parameters).toEqual([expect.objectContaining({ key: 'min_value', kind: 'number', required: true })])
  })

  test('the definition survives a reload', async () => {
    await author.reload()
    await expect(author.getByRole('combobox', { name: 'Report type' })).toHaveValue('grouped')
    await expect(author.locator('[data-zone-id="groupBy"]').getByRole('button', { name: 'Remove Status', exact: true })).toBeVisible()
    const measures = author.locator('[data-zone-id="measures"]')
    await expect(measures.locator('select')).toHaveCount(2)
    await expect(measures).toContainText('Value')
    await expect(measures).toContainText('Deal ID')
    await author.getByRole('tab', { name: 'Totals' }).click()
    await expect(author.getByRole('switch', { name: 'Grand total' })).toHaveAttribute('aria-checked', 'true')
    await author.getByRole('tab', { name: /Filters & Sorting/ }).click()
    const sourceRow = author.getByRole('tabpanel').locator('div.rounded-md').filter({ has: author.getByText('Source', { exact: true }) }).last()
    await expect(sourceRow.locator('select').nth(1)).toHaveValue(source)
    await author.getByRole('tab', { name: /Parameters/ }).click()
    const paramsPanel = author.getByRole('tabpanel')
    await expect(paramsPanel).toContainText('1 declared')
    await expect(paramsPanel.locator('label').filter({ has: author.locator('span', { hasText: /^Key$/ }) }).locator('input')).toHaveValue('min_value')
    await expect(paramsPanel.getByRole('checkbox', { name: 'Required' })).toBeChecked()
  })

  test('author binds the parameter to a filter in the builder', async ({ request }) => {
    // `Value >= @min_value`: Add parameter filter -> field -> operator (by its label) -> parameter (by its label).
    await author.getByRole('tab', { name: /Filters & Sorting/ }).click()
    const panel = author.getByRole('tabpanel')
    await pickFieldByLabel(panel, 'Add parameter filter', 'Value')
    const row = panel.getByTestId('reports-parameter-filter')
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('Value')
    await row.getByRole('combobox', { name: 'Operator for Value' }).click()
    await author.getByRole('option', { name: '≥', exact: true }).click()
    await expect(row.getByRole('combobox', { name: 'Operator for Value' })).toHaveText('≥')
    // The only number parameter is preselected, shown by its label (the key: no label was typed).
    await expect(row.getByRole('combobox', { name: 'Parameter for Value' })).toHaveText('min_value')
    await expect(row).not.toContainText('gte')

    const saved = author.waitForResponse((response) => response.url().includes('/api/reports/reports') && response.request().method() === 'PUT')
    await author.locator('main').getByRole('button', { name: 'Save', exact: true }).click()
    expect((await saved).status()).toBe(200)
    await expect(author.getByText('Report saved.').last()).toBeVisible()
    const stored = await readReport(request)
    expect((stored?.definition as { filters: unknown[] }).filters).toEqual([
      { kind: 'literal', field: 'source', op: 'eq', value: source },
      { kind: 'parameter', field: 'value_amount', op: 'gte', parameter: 'min_value' },
    ])
  })

  test('author runs the report with the parameter bar and the numbers match the seed', async () => {
    await author.reload()
    await author.getByRole('tab', { name: /Filters & Sorting/ }).click()
    const parameterRow = author.getByRole('tabpanel').getByTestId('reports-parameter-filter')
    await expect(parameterRow.getByRole('combobox', { name: 'Operator for Value' })).toHaveText('≥')
    await expect(parameterRow.getByRole('combobox', { name: 'Parameter for Value' })).toHaveText('min_value')

    await author.getByRole('button', { name: 'Run', exact: true }).first().click()
    await expect(author.getByTestId('reports-run-error')).toHaveText('Enter a value for the parameter "min_value" and run again.')
    const bar = author.getByTestId('reports-run-parameter-bar')
    await bar.getByRole('spinbutton', { name: 'min_value' }).fill(String(MIN_VALUE))
    await bar.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(author.getByTestId('reports-run-error')).toHaveCount(0)
    await expect(author.getByTestId('reports-result-row')).toHaveCount(3)

    const result = await readResult(author)
    // Column labels, never the field keys or measure aliases (headers are upper-cased by CSS).
    expect(result.headers.slice(0, 3).map((header) => header.toUpperCase())).toEqual(['STATUS', 'SUM · VALUE', 'COUNT · DEAL ID'])
    const detail = Object.fromEntries(result.rows.filter((row) => row.kind !== 'total').map((row) => [row.cells[0].toLowerCase(), [toNumber(row.cells[1]), toNumber(row.cells[2])]]))
    expect(detail).toEqual({ open: [EXPECTED.open.sum, EXPECTED.open.count], win: [EXPECTED.win.sum, EXPECTED.win.count] })
    const total = result.rows.find((row) => row.kind === 'total')
    expect(total?.cells[0]).toMatch(/Grand total/i)
    expect([toNumber(total!.cells[1]), toNumber(total!.cells[2])]).toEqual([EXPECTED.total.sum, EXPECTED.total.count])
  })

  test('author exports XLSX and CSV from the Export menu with labelled headers and totals', async ({}, testInfo) => {
    const download = async (format: 'Export Excel (XLSX)' | 'Export CSV') => {
      await author.getByRole('button', { name: 'Export', exact: true }).click()
      const pending = author.waitForEvent('download')
      await author.getByRole('button', { name: format }).click()
      const file = await pending
      const path = testInfo.outputPath(file.suggestedFilename())
      await file.saveAs(path)
      return { name: file.suggestedFilename(), body: await readFile(path) }
    }

    const xlsx = await download('Export Excel (XLSX)')
    expect(xlsx.name).toMatch(/\.xlsx$/)
    const sheet = await readXlsx(xlsx.body)
    exportedSheet = sheet
    testInfo.annotations.push({ type: 'xlsx', description: JSON.stringify(sheet) })
    console.log(`[TC-REPORTS-036] XLSX ${JSON.stringify(sheet)}`)
    const xlsxSummary = summarizeExport(sheet)
    expect(xlsxSummary.header[xlsxSummary.statusCol]).toBe('Status')
    expect(xlsxSummary.sumCol, `XLSX headers ${JSON.stringify(xlsxSummary.header)}`).toBeGreaterThan(-1)
    expect(xlsxSummary.countCol, `XLSX headers ${JSON.stringify(xlsxSummary.header)}`).toBeGreaterThan(-1)
    for (const header of xlsxSummary.header) {
      expect(header, 'headers are labels, not keys').not.toMatch(/value_amount|sum_|count_id|_/)
      expect(header).not.toMatch(/^[0-9a-f-]{36}$/)
    }
    expect(xlsxSummary.byStatus.open).toEqual([EXPECTED.open.sum, EXPECTED.open.count])
    expect(xlsxSummary.byStatus.win).toEqual([EXPECTED.win.sum, EXPECTED.win.count])

    const csv = await download('Export CSV')
    expect(csv.name).toMatch(/\.csv$/)
    const csvRows = parseCsv(csv.body.toString('utf8'))
    testInfo.annotations.push({ type: 'csv', description: JSON.stringify(csvRows) })
    console.log(`[TC-REPORTS-036] CSV ${JSON.stringify(csvRows)}`)
    const csvSummary = summarizeExport(csvRows)
    expect(csvSummary.header).toEqual(xlsxSummary.header)
    expect(csvSummary.byStatus.open).toEqual([EXPECTED.open.sum, EXPECTED.open.count])
    expect(csvSummary.byStatus.win).toEqual([EXPECTED.win.sum, EXPECTED.win.count])

    // The report has a grand total: the export should carry it too (the UI shows it).
    const totalRow = (rows: string[][], summary: ReturnType<typeof summarizeExport>) =>
      rows.slice(1).find((row) => /total/i.test(row[summary.statusCol] ?? '') || toNumber(row[summary.sumCol] ?? '') === EXPECTED.total.sum)
    expect.soft(totalRow(sheet, xlsxSummary), 'XLSX carries the grand total row').toBeTruthy()
    expect.soft(totalRow(csvRows, csvSummary), 'CSV carries the grand total row').toBeTruthy()
  })

  test('exported headers name the measures like the UI and the grand total row is labelled', async () => {
    const [header, ...body] = exportedSheet
    expect(header.length).toBeGreaterThan(0)
    expect(header).toContain('Status')
    expect(header.some((h) => /^SUM · Value$/i.test(h)), JSON.stringify(header)).toBe(true)
    expect(header.some((h) => /^COUNT · Deal ID$/i.test(h)), JSON.stringify(header)).toBe(true)
    expect(body.some((row) => /grand total/i.test(row[0] ?? '')), JSON.stringify(body)).toBe(true)
  })

  test('author shares the folder with the colleague (Can view)', async ({ request }) => {
    await author.goto('/backend/reports')
    const folderButton = author.getByRole('button', { name: folderName, exact: true })
    const row = author.locator('li').filter({ has: folderButton })
    await row.hover()
    await row.getByRole('button', { name: 'Share folder' }).click()
    const dialog = author.getByRole('dialog', { name: `Share "${folderName}"` })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Only you can see this folder.')).toBeVisible()
    await dialog.getByRole('combobox', { name: 'Who' }).click()
    await author.getByRole('option', { name: new RegExp(colleagueName) }).click()
    await dialog.getByRole('combobox', { name: 'Permission' }).click()
    await author.getByRole('option', { name: 'Can view' }).click()
    await dialog.getByRole('button', { name: 'Share', exact: true }).click()
    await expect(dialog.getByRole('listitem').filter({ hasText: colleagueName })).toContainText('Can view')
    await expect(dialog).not.toContainText(colleagueId)
    await author.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    const shares = await apiRequest(request, 'GET', `/api/reports/folder-shares?folderId=${folderId}`, { token: authorToken })
    const items = ((await shares.json()) as { items: ShareItem[] }).items
    expect(items.map((item) => `${item.principalType}:${item.principalId}:${item.permission}`)).toEqual([`user:${colleagueId}:view`])
  })

  test('colleague with reports.view only finds the shared report and opens it', async () => {
    await loginAs(colleague, colleagueEmail, PASSWORD)
    await colleague.goto('/backend/reports')
    await expect(colleague.getByRole('button', { name: /Shared with me/ })).toBeVisible({ timeout: 30_000 })
    const sharedFolder = sharedFolderButton(colleague, folderName)
    await expect(sharedFolder).toBeVisible()
    await expect(colleague.locator('li').filter({ has: sharedFolder }).getByRole('button', { name: 'Share folder' })).toHaveCount(0)
    await sharedFolder.click()
    const row = colleague.getByRole('row', { name: new RegExp(reportName) })
    await expect(row).toBeVisible()
    await expect(row, 'the list names the dataset, not its id').not.toContainText('customers.deals', { timeout: 5_000 })
    await row.getByRole('link', { name: reportName }).click()
    await colleague.waitForURL(new RegExp(`/backend/reports/${reportId}$`))
    await expect(colleague.getByRole('heading', { level: 1, name: reportName })).toBeVisible({ timeout: 30_000 })
    await expect(colleague.locator('main').getByText(/Failed to load|Forbidden|not found/i)).toHaveCount(0)
    await expect(colleague.getByTestId('reports-run-parameter-bar')).toBeVisible({ timeout: 5_000 })
  })

  test('colleague (view share, reports.view only) runs it and gets the same numbers', async () => {
    // The folder share is `view` and the role has no `reports.author`, so the page is read-only.
    await colleague.goto('/backend/reports')
    await sharedFolderButton(colleague, folderName).click()
    const row = colleague.getByRole('row', { name: new RegExp(reportName) })
    await expect(row).not.toContainText('customers.deals')
    // A view share offers no Delete in the row menu.
    await row.getByRole('button', { name: /Open actions/i }).first().click()
    await expect(colleague.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
    await expect(colleague.getByRole('menuitem', { name: 'Delete', exact: true })).toHaveCount(0)
    await colleague.keyboard.press('Escape')
    await row.getByRole('link', { name: reportName }).click()
    await colleague.waitForURL(new RegExp(`/backend/reports/${reportId}$`))

    await expect(colleague.getByRole('heading', { level: 1, name: reportName })).toBeVisible()
    const bar = colleague.getByTestId('reports-run-parameter-bar')
    await expect(bar).toBeVisible()
    await bar.getByRole('spinbutton', { name: 'min_value' }).fill(String(MIN_VALUE))
    await bar.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(colleague.getByTestId('reports-result-row')).toHaveCount(3)
    const result = await readResult(colleague)
    const detail = Object.fromEntries(result.rows.filter((r) => r.kind !== 'total').map((r) => [r.cells[0].toLowerCase(), [toNumber(r.cells[1]), toNumber(r.cells[2])]]))
    expect(detail).toEqual({ open: [EXPECTED.open.sum, EXPECTED.open.count], win: [EXPECTED.win.sum, EXPECTED.win.count] })
    const total = result.rows.find((r) => r.kind === 'total')
    expect([toNumber(total!.cells[1]), toNumber(total!.cells[2])]).toEqual([EXPECTED.total.sum, EXPECTED.total.count])
  })

  test('colleague gets a read-only page and a save attempt is refused with a readable 403', async ({ request }) => {
    // Read-only: run mode only, no Edit / Save / Settings, no builder.
    await expect(colleague.getByRole('tab', { name: 'Configure', exact: true })).toHaveCount(0)
    await expect(colleague.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(colleague.getByRole('button', { name: 'Settings', exact: true })).toHaveCount(0)
    await expect(colleague.getByRole('combobox', { name: 'Report type' })).toHaveCount(0)
    await expect(colleague.getByRole('tab', { name: /Filters & Sorting/ })).toHaveCount(0)

    // The only way left to change it is the API: it answers 403 with a readable message.
    const current = await readReport(request)
    const attempt = await apiRequest(request, 'PUT', '/api/reports/reports', {
      token: colleagueToken,
      data: { id: reportId, version: current!.version, name: `${reportName} hijacked` },
    })
    expect(attempt.status()).toBe(403)
    const body = (await attempt.json().catch(() => ({}))) as { error?: unknown; message?: unknown }
    const message = typeof body.error === 'string' ? body.error : JSON.stringify(body)
    test.info().annotations.push({ type: 'colleague-save-403', description: message })
    console.log(`[TC-REPORTS-036] colleague save 403: ${message}`)
    expect(message.length).toBeGreaterThan(0)
    expect((await readReport(request))?.name).toBe(reportName)
  })

  test('colleague export: hidden without reports.export, works once reports.export is granted', async ({ request }, testInfo) => {
    // Pinned: without `reports.export` the Export menu is not offered (POST /export needs reports.export).
    await expect(colleague.getByRole('button', { name: 'Export', exact: true })).toHaveCount(0)

    await setRoleAclFeatures(request, adminToken, { roleId: colleagueRoleId, features: [...colleagueFeatures, 'reports.export'] })
    await expect(async () => {
      await colleague.reload()
      await expect(colleague.getByRole('heading', { level: 1, name: reportName })).toBeVisible()
      await expect(colleague.getByRole('button', { name: 'Export', exact: true })).toBeVisible({ timeout: 5_000 })
    }).toPass({ timeout: 60_000 })

    await colleague.getByTestId('reports-run-parameter-bar').getByRole('spinbutton', { name: 'min_value' }).fill(String(MIN_VALUE))
    await colleague.getByRole('button', { name: 'Export', exact: true }).click()
    const pending = colleague.waitForEvent('download')
    await colleague.getByRole('button', { name: 'Export CSV' }).click()
    const file = await pending
    const path = testInfo.outputPath(`colleague-${file.suggestedFilename()}`)
    await file.saveAs(path)
    const summary = summarizeExport(parseCsv((await readFile(path)).toString('utf8')))
    expect(summary.header[summary.statusCol]).toBe('Status')
    expect(summary.byStatus.open).toEqual([EXPECTED.open.sum, EXPECTED.open.count])
    expect(summary.byStatus.win).toEqual([EXPECTED.win.sum, EXPECTED.win.count])
  })

  test('author revokes the share; the colleague reloads and loses access', async ({ request }) => {
    await author.goto('/backend/reports')
    const folderButton = author.getByRole('button', { name: folderName, exact: true })
    const row = author.locator('li').filter({ has: folderButton })
    await row.hover()
    await row.getByRole('button', { name: 'Share folder' }).click()
    const dialog = author.getByRole('dialog', { name: `Share "${folderName}"` })
    await dialog.getByRole('listitem').filter({ hasText: colleagueName }).getByRole('button', { name: 'Remove access' }).click()
    await expect(dialog.getByText('Only you can see this folder.')).toBeVisible()
    await author.keyboard.press('Escape')
    await expect.poll(async () => {
      const shares = await apiRequest(request, 'GET', `/api/reports/folder-shares?folderId=${folderId}`, { token: authorToken })
      return ((await shares.json()) as { items: ShareItem[] }).items.length
    }).toBe(0)

    // The report read and the dataset/run calls may answer 403/404 now: that is the expected outcome.
    expected4xx = [/colleague (403|404) /]
    await colleague.reload()
    await expect(colleague.getByText('Report not found or not visible.')).toBeVisible({ timeout: 30_000 })
    await expect(colleague.getByRole('link', { name: 'Back to reports' })).toBeVisible()
    await expect(colleague.getByRole('heading', { level: 1, name: reportName })).toHaveCount(0)
    await colleague.getByRole('link', { name: 'Back to reports' }).click()
    await colleague.waitForURL(/\/backend\/reports$/)
    await expect(colleague.getByRole('button', { name: /Shared with me/ })).toBeVisible()
    await expect(sharedFolderButton(colleague, folderName)).toHaveCount(0)
  })

  test('author deletes the report from the list and Undo brings it back', async ({ request }) => {
    await author.goto('/backend/reports')
    await author.getByRole('searchbox', { name: /Search reports/ }).fill(stamp)
    const row = author.getByRole('row', { name: new RegExp(reportName) })
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: /Open actions/i }).first().click()
    await author.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    await author.getByRole('alertdialog').or(author.getByRole('dialog')).last().getByRole('button', { name: 'Confirm' }).click()
    await expect(author.getByText('Report deleted.').first()).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(await readReport(request)).toBeUndefined()

    await author.getByRole('button', { name: /Undo/ }).click({ timeout: 10_000 })
    await expect.poll(async () => (await readReport(request))?.id ?? null, { timeout: 15_000 }).toBe(reportId)
    const restored = await readReport(request)
    expect(restored?.folderId).toBe(folderId)
    expect(restored?.definition).toMatchObject({ type: 'grouped', groupBy: ['status'] })
    await expect(async () => {
      await author.reload()
      await author.getByRole('searchbox', { name: /Search reports/ }).fill(stamp)
      await expect(author.getByRole('row', { name: new RegExp(reportName) })).toBeVisible({ timeout: 5_000 })
    }).toPass({ timeout: 30_000 })
  })
})
