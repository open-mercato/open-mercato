import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import JSZip from 'jszip'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'

/**
 * TC-REPORTS-029: export formats and export permissions
 * (`.ai/specs/2026-12-02-reports-exports-and-pdf.md`, F-A3 of `2026-12-02-reports-pr1-fix-forward.md`).
 *
 *  1. XLSX from POST, small (sync) and background (streaming writer): numbers and dates are numeric
 *     cells, text is an inline string, the header row is bold and frozen, the sheet has an autofilter.
 *  2. JSON: a small result is a JSON array; a background flat list is NDJSON (one object per line);
 *     a background aggregate is a JSON array.
 *  3. XML and Markdown from POST: escaped values; above one page they answer 400 REPORT_EXPORT_TOO_LARGE
 *     while CSV of the same report goes to the background (202).
 *  4. Downloading an export that has not completed answers 409 REPORT_EXECUTION_NOT_READY.
 *  5. F-A3: a user with `reports.view` + `reports.author` + `reports.schedule` but no `reports.export` cannot export, download,
 *     export a dashboard or create a schedule (403), and the UI hides Export and New schedule.
 *
 * Not here (need an app restart with small env limits or S3): export_file_too_large,
 * export_quota_exceeded, the S3 302 download.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type Execution = { id: string; status: string; error?: string | null }

const PASSWORD = 'Tc029-NoExport-2026!'
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped'])

async function waitForExecution(request: APIRequestContext, token: string, id: string, timeoutMs = 60_000): Promise<Execution> {
  let last: Execution | null = null
  await expect
    .poll(
      async () => {
        const response = await apiRequest(request, 'GET', `/api/reports/executions/${id}`, { token })
        last = (await response.json()) as Execution
        return TERMINAL.has(last.status)
      },
      { timeout: timeoutMs, intervals: [500, 1000] },
    )
    .toBe(true)
  return last!
}

async function myFolderId(request: APIRequestContext, token: string): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  expect(response.status()).toBe(200)
  const items = ((await response.json()) as { items: FolderItem[] }).items
  const mine = items.find((f) => f.kind === 'private' && f.ownedByViewer)
  if (mine) return mine.id
  const created = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'private', name: `TC029 ${Date.now()}` } })
  expect(created.status(), await created.text()).toBe(201)
  return ((await created.json()) as { id: string }).id
}

type SheetCell = { ref: string; type: string | null; style: string | null; value: string | null; text: string | null }

/** Minimal XLSX reader for the checks below (sheet XML + styles); no spreadsheet library in the repo. */
async function readXlsx(body: Buffer) {
  const zip = await JSZip.loadAsync(body)
  const sheetPath = Object.keys(zip.files).find((name) => /^xl\/worksheets\/sheet1\.xml$/.test(name))
  expect(sheetPath, 'workbook has a first sheet').toBeTruthy()
  const sheet = await zip.file(sheetPath!)!.async('string')
  const styles = await zip.file('xl/styles.xml')!.async('string')
  const cells = new Map<string, SheetCell>()
  for (const match of sheet.matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const attrs = match[2] ?? ''
    const inner = match[3] ?? ''
    cells.set(match[1], {
      ref: match[1],
      type: /\bt="([^"]+)"/.exec(attrs)?.[1] ?? null,
      style: /\bs="([^"]+)"/.exec(attrs)?.[1] ?? null,
      value: /<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? null,
      text: /<t[^>]*>([^<]*)<\/t>/.exec(inner)?.[1] ?? null,
    })
  }
  const cellXfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? ''
  const xfs = [...cellXfs.matchAll(/<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g)].map((m) => m[1])
  const fonts = [...(/<fonts[^>]*>([\s\S]*?)<\/fonts>/.exec(styles)?.[1] ?? '').matchAll(/<font\b[^>]*>([\s\S]*?)<\/font>|<font\b[^>]*\/>/g)].map((m) => m[1] ?? '')
  const numFmtOf = (style: string | null) => Number(/numFmtId="(\d+)"/.exec(xfs[Number(style ?? 0)] ?? '')?.[1] ?? 0)
  const isBold = (style: string | null) => {
    const fontId = Number(/fontId="(\d+)"/.exec(xfs[Number(style ?? 0)] ?? '')?.[1] ?? 0)
    return /<b\s*\/>/.test(fonts[fontId] ?? '')
  }
  const customFormats = new Map([...styles.matchAll(/<numFmt numFmtId="(\d+)" formatCode="([^"]+)"/g)].map((m) => [Number(m[1]), m[2]]))
  return { zip, sheet, cells, numFmtOf, isBold, customFormats }
}

/** Built-in Excel date formats (14-22) or a custom code with y/m/d. */
function isDateFormat(id: number, custom: Map<number, string>): boolean {
  if (id >= 14 && id <= 22) return true
  const code = custom.get(id)
  return Boolean(code && /y/.test(code) && /d/.test(code))
}

async function expectSpreadsheet(body: Buffer, label: string) {
  expect(body.subarray(0, 2).toString('latin1'), `${label}: a zip`).toBe('PK')
  const xlsx = await readXlsx(body)
  // Header: inline strings, bold.
  expect(xlsx.cells.get('A1')?.text, `${label}: first header`).toBe('Title')
  expect(xlsx.cells.get('A1')?.type).toBe('inlineStr')
  expect(xlsx.isBold(xlsx.cells.get('A1')!.style), `${label}: bold header`).toBe(true)
  // Frozen header row and autofilter over the data.
  expect(xlsx.sheet, `${label}: frozen first row`).toMatch(/<pane[^>]*ySplit="1"[^>]*state="frozen"/)
  expect(xlsx.sheet, `${label}: autofilter`).toMatch(/<autoFilter ref="A1:E4"\/>/)
  // Columns: Title, Value, Value Currency (added next to a money column), Status, Expected close.
  expect(xlsx.cells.get('C1')?.text).toBe('Value Currency')
  expect(xlsx.cells.get('C2')?.text).toBe('USD')
  // Row 2 is the lowest amount (sorted asc): title text, amount number, date as a serial with a date format.
  const title = xlsx.cells.get('A2')!
  expect(title.type).toBe('inlineStr')
  expect(title.text).toBe('TC029 &lt;a&amp;b&gt; low')
  const amount = xlsx.cells.get('B2')!
  expect(amount.type, `${label}: amount is a number cell`).toBeNull()
  expect(Number(amount.value)).toBe(12.5)
  const date = xlsx.cells.get('E2')!
  expect(date.type, `${label}: date is a number cell`).toBeNull()
  expect(Number(date.value), `${label}: date serial`).toBeGreaterThan(45_000)
  expect(isDateFormat(xlsx.numFmtOf(date.style), xlsx.customFormats), `${label}: date number format`).toBe(true)
  return xlsx
}

test.describe('TC-REPORTS-029: export formats and permissions', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const source = `qa-029-${Date.now().toString(36)}`
  let token = ''
  let folderId = ''
  let flatId = ''
  let groupedId = ''
  let bigId = ''
  const dealIds: string[] = []
  const reportIds: string[] = []
  const cleanup: Array<{ path: string; id: string; token?: string }> = []
  let noExportUser: { userId: string; roleId: string } | null = null

  const createReport = async (request: APIRequestContext, name: string, definition: Record<string, unknown>, asToken = token, inFolder = folderId) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: asToken,
      data: { folderId: inFolder, name: `TC029 ${name} ${source}`, type: definition.type, datasetId: 'customers.deals', definition },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }

  const createDeals = async (request: APIRequestContext, deals: Array<Record<string, unknown>>, concurrency = 10) => {
    let next = 0
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < deals.length) {
          const deal = deals[next++]
          const response = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { source, valueCurrency: 'USD', ...deal } })
          expect(response.status(), await response.text()).toBe(201)
          dealIds.push(((await response.json()) as { id: string }).id)
        }
      }),
    )
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    folderId = await myFolderId(request, token)
    await createDeals(request, [
      { title: 'TC029 <a&b> low', valueAmount: 12.5, status: 'open', expectedCloseAt: '2026-03-15T00:00:00Z' },
      { title: 'TC029 | pipe', valueAmount: 100, status: 'won', expectedCloseAt: '2026-04-20T00:00:00Z' },
      { title: 'TC029 "quoted"', valueAmount: 250.75, status: 'won', expectedCloseAt: '2026-05-01T00:00:00Z' },
    ])
    const sourceFilter = [{ kind: 'literal', field: 'source', op: 'eq', value: source }]
    flatId = await createReport(request, 'flat', {
      type: 'flat_list',
      fields: ['title', 'value_amount', 'status', 'expected_close_at'],
      filters: sourceFilter,
      sort: [{ field: 'value_amount', dir: 'asc' }],
    })
    groupedId = await createReport(request, 'grouped', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'total' }],
      filters: sourceFilter,
      sort: [],
    })
  })

  test.afterAll(async ({ request }) => {
    for (const entry of cleanup.reverse()) await deleteEntityByBody(request, entry.token ?? token, entry.path, entry.id)
    for (const id of reportIds.reverse()) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    if (noExportUser) {
      await deleteUserIfExists(request, token, noExportUser.userId)
      await deleteRoleIfExists(request, token, noExportUser.roleId)
    }
    let next = 0
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        while (next < dealIds.length) await deleteEntityByBody(request, token, '/api/customers/deals', dealIds[next++])
      }),
    )
  })

  const exportReport = (request: APIRequestContext, id: string, data: Record<string, unknown>, asToken = token) =>
    apiRequest(request, 'POST', `/api/reports/reports/${id}/export`, { token: asToken, data })

  const exportInBackground = async (request: APIRequestContext, id: string, format: string) => {
    const started = await exportReport(request, id, { format, mode: 'async' })
    expect(started.status(), await started.text()).toBe(202)
    const { executionId } = (await started.json()) as { executionId: string }
    const done = await waitForExecution(request, token, executionId)
    expect(done.status, `${format} background export (error: ${done.error ?? 'none'})`).toBe('completed')
    const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
    expect(download.status()).toBe(200)
    return download
  }

  test('XLSX from POST: typed cells, bold frozen header, autofilter (sync and background)', async ({ request }) => {
    const sync = await exportReport(request, flatId, { format: 'xlsx' })
    expect(sync.status(), await sync.text()).toBe(200)
    expect(sync.headers()['x-om-report-mode']).toBe('sync')
    expect(sync.headers()['content-type']).toContain('spreadsheetml')
    expect(sync.headers()['content-disposition']).toMatch(/filename=".*\.xlsx"/)
    await expectSpreadsheet(await sync.body(), 'sync xlsx')

    const background = await exportInBackground(request, flatId, 'xlsx')
    expect(background.headers()['content-type']).toContain('spreadsheetml')
    const xlsx = await expectSpreadsheet(await background.body(), 'background xlsx')
    // The streaming writer compresses entries (DEFLATE, spec: replaces the STORED zip).
    const sheetEntry = xlsx.zip.file('xl/worksheets/sheet1.xml') as unknown as { _data?: { compression?: { magic?: string } } }
    expect(sheetEntry._data?.compression?.magic, 'sheet stored with DEFLATE').toBe('\x08\x00')
  })

  test('JSON: small result is an array, background flat list is NDJSON, background aggregate is an array', async ({ request }) => {
    const sync = await exportReport(request, flatId, { format: 'json' })
    expect(sync.status()).toBe(200)
    expect(sync.headers()['content-type']).toContain('json')
    const array = JSON.parse((await sync.body()).toString('utf8')) as Array<Record<string, unknown>>
    expect(Array.isArray(array)).toBe(true)
    expect(array).toHaveLength(3)
    expect(JSON.stringify(array[0])).toContain('TC029 <a&b> low')

    const ndjson = await exportInBackground(request, flatId, 'json')
    expect(ndjson.headers()['content-type']).toContain('application/x-ndjson')
    expect(ndjson.headers()['content-disposition']).toMatch(/\.ndjson"/)
    const lines = (await ndjson.body()).toString('utf8').split('\n').filter((line) => line.trim())
    expect(lines).toHaveLength(3)
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(JSON.stringify(parsed[2])).toContain('TC029 \\"quoted\\"')

    const aggregate = await exportInBackground(request, groupedId, 'json')
    expect(aggregate.headers()['content-type']).toContain('application/json')
    const rows = JSON.parse((await aggregate.body()).toString('utf8')) as unknown[]
    expect(Array.isArray(rows), 'aggregate JSON is an array').toBe(true)
    expect(JSON.stringify(rows)).toContain('350.75')
  })

  test('XML and Markdown from POST escape values', async ({ request }) => {
    const xml = await exportReport(request, flatId, { format: 'xml' })
    expect(xml.status(), await xml.text()).toBe(200)
    expect(xml.headers()['content-type']).toContain('xml')
    const xmlText = (await xml.body()).toString('utf8')
    expect(xmlText).toMatch(/^(﻿)?<\?xml/)
    expect(xmlText).toContain('TC029 &lt;a&amp;b&gt; low')
    expect(xmlText).not.toContain('<a&b>')

    const md = await exportReport(request, flatId, { format: 'markdown' })
    expect(md.status(), await md.text()).toBe(200)
    expect(md.headers()['content-type']).toContain('markdown')
    const mdText = (await md.body()).toString('utf8')
    const lines = mdText.split('\n').filter((line) => line.startsWith('|'))
    expect(lines[0]).toMatch(/^\|\s*Title\s*\|/)
    expect(lines[1]).toMatch(/^\|\s*:?-{3,}/)
    expect(lines).toHaveLength(5)
    const pipeRow = lines.find((line) => line.includes('TC029'))!
    expect(mdText, 'a pipe in a value is escaped').toContain('TC029 \\| pipe')
    expect(pipeRow.split(/(?<!\\)\|/).length).toBe(lines[0].split(/(?<!\\)\|/).length)
  })

  test('above one page XML and Markdown answer 400 while CSV goes to the background', async ({ request }) => {
    await createDeals(
      request,
      Array.from({ length: 101 }, (_, i) => ({ title: `TC029 bulk ${i}`, valueAmount: i, status: 'open' })),
      20,
    )
    bigId = await createReport(request, 'big', {
      type: 'flat_list',
      fields: ['title', 'value_amount'],
      filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
      sort: [{ field: 'value_amount', dir: 'asc' }],
    })
    for (const format of ['xml', 'markdown']) {
      const response = await exportReport(request, bigId, { format })
      expect(response.status(), `${format} above one page`).toBe(400)
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('REPORT_EXPORT_TOO_LARGE')
    }
    const csv = await exportReport(request, bigId, { format: 'csv' })
    expect(csv.status()).toBe(202)
    const { executionId } = (await csv.json()) as { executionId: string }
    expect((await waitForExecution(request, token, executionId)).status).toBe('completed')
    const body = (await (await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })).body()).toString('utf8')
    expect(body.trim().split('\n')).toHaveLength(105)
  })

  test('downloading an unfinished export answers 409', async ({ request }) => {
    // A PDF needs Chromium, so it is still pending or running right after the 202.
    const started = await exportReport(request, bigId || flatId, { format: 'pdf' })
    expect(started.status()).toBe(202)
    const { executionId } = (await started.json()) as { executionId: string }
    const early = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
    const statusThen = ((await (await apiRequest(request, 'GET', `/api/reports/executions/${executionId}`, { token })).json()) as Execution).status
    expect(['pending', 'running'], 'the export is still in progress').toContain(statusThen)
    expect(early.status()).toBe(409)
    expect(((await early.json()) as { error: { code: string } }).error.code).toBe('REPORT_EXECUTION_NOT_READY')

    // A cancelled export stays not downloadable.
    const cancel = await apiRequest(request, 'POST', `/api/reports/executions/${executionId}/cancel`, { token, data: {} })
    expect(cancel.status()).toBe(200)
    const settled = await waitForExecution(request, token, executionId)
    if (settled.status !== 'completed') {
      expect((await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })).status()).toBe(409)
    }
  })

  test('F-A3: without reports.export a user cannot export, download, export a dashboard or schedule', async ({ request, page }) => {
    const { organizationId } = getTokenContext(token)
    const name = `qa-029-noexport-${Date.now().toString(36)}`
    const roleId = await createRoleFixture(request, token, { name })
    await setRoleAclFeatures(request, token, {
      roleId,
      features: ['reports.view', 'reports.author', 'reports.schedule', 'customers.deals.view', 'customers.people.view', 'customers.companies.view'],
    })
    const email = `${name}@acme.test`
    const userId = await createUserFixture(request, token, { email, password: PASSWORD, organizationId, roles: [name] })
    noExportUser = { userId, roleId }
    const userToken = await getAuthToken(request, email, PASSWORD)

    const userFolder = await myFolderId(request, userToken)
    const ownReport = await createReport(
      request,
      'no-export own',
      { type: 'flat_list', fields: ['title'], filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }], sort: [] },
      userToken,
      userFolder,
    )
    reportIds.pop()
    cleanup.push({ path: '/api/reports/reports', id: ownReport, token: userToken })
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${ownReport}/run`, { token: userToken, data: {} })
    expect(run.status(), 'the user can still run the report').toBe(200)

    for (const format of ['csv', 'xlsx', 'json', 'pdf', 'xml', 'markdown']) {
      const response = await exportReport(request, ownReport, { format }, userToken)
      expect(response.status(), `POST export ${format}`).toBe(403)
    }
    expect((await apiRequest(request, 'GET', `/api/reports/reports/${ownReport}/export?format=csv`, { token: userToken })).status()).toBe(403)

    // The admin's finished export: the download route itself refuses (feature check before ownership).
    const adminExport = await exportReport(request, flatId, { format: 'csv', mode: 'async' })
    const { executionId } = (await adminExport.json()) as { executionId: string }
    expect((await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token: userToken })).status()).toBe(403)

    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token: userToken,
      data: { folderId: userFolder, name: `TC029 dash ${source}`, layout: { tiles: [{ id: 't1', kind: 'report', reportId: ownReport, x: 0, y: 0, w: 12, h: 4 }] } },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    const dashboardId = ((await dashboard.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/dashboards', id: dashboardId, token: userToken })
    expect((await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/export`, { token: userToken, data: { format: 'pdf' } })).status()).toBe(403)

    const schedule = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token: userToken,
      data: { reportId: ownReport, name: `TC029 schedule ${source}`, cadence: { kind: 'daily', time: '08:00' }, format: 'csv', recipients: [{ kind: 'email', value: email }] },
    })
    expect(schedule.status(), 'schedule create with reports.schedule but without reports.export').toBe(403)

    // UI: the builder has no Export menu, the schedules page no New schedule button.
    await loginAs(page, email, PASSWORD)
    await page.goto(`/backend/reports/${ownReport}`)
    await expect(page.getByRole('heading', { name: new RegExp(`no-export own ${source}`) }).or(page.getByText(`TC029 no-export own ${source}`)).first()).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('button', { name: 'Export', exact: true })).toHaveCount(0)
    await page.goto('/backend/reports/schedules')
    await expect(page.getByText('No schedules yet')).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('link', { name: /new schedule/i }).or(page.getByRole('button', { name: /new schedule/i }))).toHaveCount(0)
  })
})

async function loginAs(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.getByRole('button', { name: /login|sign in/i }).first().click()
  await page.waitForURL(/\/backend(?:\/.*)?$/, { timeout: 30_000 })
}
