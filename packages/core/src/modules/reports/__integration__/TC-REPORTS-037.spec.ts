import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { test, expect, request as playwrightRequest, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { reportsRowTenantId, tickScheduleRunner } from './helpers/schedulerTicks'

/**
 * TC-REPORTS-037: results reach people without them opening the report.
 *
 * Serial journeys, driven from the UI wherever a UI exists, checked on the end
 * result (captured email, bell, list, downloaded file), on a "Reports schedule
 * runner" tick and the real queue workers (the ephemeral app runs no scheduler, so
 * a due schedule is followed by the tick the scheduler would send, `helpers/schedulerTicks.ts`).
 *
 *  1. Scheduled email: the author creates a schedule in the New schedule form
 *     (daily, Europe/Warsaw, an external address and a user, CSV + PDF, send as
 *     owner); it is made due in the DB; the email (subject, preview table,
 *     attachment note, link) arrives; the recipient user follows the link; the
 *     list shows the next run; "Schedule delivered" is in the bell and opens the list.
 *  2. Alert: the list offers Edit; two alert schedules from the form; the one
 *     whose condition holds sends an email and a bell notification that opens
 *     the report, the other stays silent.
 *  3. Background export: Export > PDF from the report page always goes to the
 *     queue; the page says so; "Export ready" downloads the PDF. A background
 *     run (started through the API: the page offers "Run in background" only
 *     for reports estimated too heavy) sends "Report ready".
 *  4. Failure: the owner (employee) loses access to the report's folder; the
 *     third failure disables the schedule and notifies the owner in English and
 *     Polish; once access is back the owner re-enables it from the list.
 *
 * Every page is watched for page errors and 5xx responses.
 *
 * The email capture (`OM_TEST_EMAIL_CAPTURE_PATH`, default `.ai/qa/email-capture.jsonl`)
 * holds subject, recipient, text and links, not the attachments: attachments are
 * checked through the "attached" note and the absence of download links.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }
type CapturedEmail = { to: string; subject: string; links: string[]; text: string; capturedAt: string }
type Notification = {
  id: string
  type: string
  bodyVariables?: Record<string, string> | null
  sourceEntityId?: string | null
  linkHref?: string | null
  createdAt: string
}
type ScheduleRow = { enabled: boolean; next_run_at: Date | null; last_run_at: Date | null; failure_count: number }

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:5001'
const CAPTURE_PATH = path.resolve(process.env.OM_TEST_EMAIL_CAPTURE_PATH ?? path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl'))
const TICK_TIMEOUT = 200_000
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function jwtSubject(token: string): string {
  return (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub: string }).sub
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function readEmails(subject: string): CapturedEmail[] {
  if (!existsSync(CAPTURE_PATH)) return []
  return readFileSync(CAPTURE_PATH, 'utf8')
    .split('\n')
    .filter((line) => line.includes(subject))
    .map((line) => JSON.parse(line) as CapturedEmail)
    .filter((email) => email.subject === subject)
}

async function scheduleRow(id: string): Promise<ScheduleRow> {
  return withClient(async (client) => {
    const result = await client.query<ScheduleRow>('select enabled, next_run_at, last_run_at, failure_count from reports_schedules where id = $1', [id])
    return result.rows[0]
  })
}

async function scheduleIdByName(name: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>('select id from reports_schedules where name = $1 and deleted_at is null', [name])
    expect(result.rows, `schedule "${name}" stored`).toHaveLength(1)
    return result.rows[0].id
  })
}

async function executionStatuses(scheduleId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ status: string }>('select status from reports_executions where schedule_id = $1 order by started_at asc', [scheduleId])
    return result.rows.map((row) => row.status)
  })
}

/** Due one minute ago, truncated to milliseconds (the worker claims the run by comparing `next_run_at`), then one runner tick. */
async function makeDue(ids: readonly string[], extraSet = ''): Promise<void> {
  await withClient((client) =>
    client.query(
      `update reports_schedules set next_run_at = date_trunc('milliseconds', now() - interval '1 minute')${extraSet} where id = any($1::uuid[])`,
      [ids],
    ),
  )
  await tickScheduleRunner(await reportsRowTenantId('reports_schedules', ids[0]))
}

async function waitForRuns(ids: readonly string[], since: Date): Promise<void> {
  await expect
    .poll(
      async () => {
        const rows = await Promise.all(ids.map((id) => scheduleRow(id)))
        return rows.filter((row) => row.last_run_at && new Date(row.last_run_at).getTime() >= since.getTime() - 1_000).length
      },
      { timeout: TICK_TIMEOUT, intervals: [3_000] },
    )
    .toBe(ids.length)
}

/** Page errors and 5xx responses seen on a page. */
function watch(page: Page, problems: string[]): void {
  page.on('pageerror', (error) => problems.push(`pageerror on ${page.url()}: ${error.message}`))
  page.on('response', (response) => {
    if (response.status() >= 500) problems.push(`${response.status()} ${response.request().method()} ${response.url()}`)
  })
}

/** Type to search on the server, then pick the option (searchable CrudForm combobox). */
async function searchOption(page: Page, comboboxName: string | RegExp, query: string, option: string | RegExp) {
  await expect(async () => {
    const input = page.getByRole('combobox', { name: comboboxName })
    await input.fill('')
    await input.fill(query)
    await page.getByRole('option', { name: option }).first().click({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
}

async function pickOption(page: Page, comboboxName: string, option: string | RegExp) {
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.getByRole('combobox', { name: comboboxName }).click()
    await page.getByRole('option', { name: option }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

/** Open the bell and return the notification item that contains every given text. */
async function bellItem(page: Page, texts: readonly string[]): Promise<Locator> {
  let item: Locator | null = null
  await expect(async () => {
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: /notification|powiadom/i }).first().click()
    const panel = page.getByRole('dialog').last()
    await expect(panel).toBeVisible({ timeout: 5_000 })
    let candidate = panel.locator('[role="button"]')
    for (const text of texts) candidate = candidate.filter({ hasText: text })
    await expect(candidate.first()).toBeVisible({ timeout: 5_000 })
    item = candidate.first()
  }).toPass({ timeout: 60_000 })
  return item!
}

test.describe.serial('TC-REPORTS-037: results reach people without opening the report', () => {
  test.describe.configure({ timeout: 300_000, retries: 0 })
  const source = `qa037-${Date.now().toString(36)}`
  const externalEmail = `${source}-ext@example.com`
  const reportName = `TC037 deals ${source}`
  const sharedReportName = `TC037 shared ${source}`
  const deliveryName = `TC037 daily ${source}`
  const fireName = `TC037 alert fires ${source}`
  const quietName = `TC037 alert quiet ${source}`
  const failingName = `TC037 owner lost access ${source}`
  let request: APIRequestContext
  let admin = ''
  let employee = ''
  let employeeId = ''
  let reportId = ''
  let sharedReportId = ''
  let sharedFolderId = ''
  let shareId = ''
  const dealIds: string[] = []
  const scheduleIds: Record<string, string> = {}
  let reportLink = ''
  let exportExecutionId = ''
  let runNotification: Notification | null = null
  let problems: string[] = []

  async function notifications(token: string, type: string, sourceEntityId?: string): Promise<Notification[]> {
    const query = new URLSearchParams({ type, pageSize: '100' })
    if (sourceEntityId) query.set('sourceEntityId', sourceEntityId)
    const response = await apiRequest(request, 'GET', `/api/notifications?${query.toString()}`, { token })
    expect(response.ok()).toBe(true)
    return ((await response.json()) as { items: Notification[] }).items
  }

  async function waitForNotification(token: string, type: string, match: (item: Notification) => boolean, sourceEntityId?: string): Promise<Notification> {
    let found: Notification | undefined
    await expect
      .poll(async () => {
        found = (await notifications(token, type, sourceEntityId)).find(match)
        return Boolean(found)
      }, { timeout: TICK_TIMEOUT, intervals: [2_000] })
      .toBe(true)
    return found!
  }

  async function share(): Promise<void> {
    const response = await apiRequest(request, 'POST', '/api/reports/folder-shares', {
      token: admin,
      data: { folderId: sharedFolderId, principalType: 'user', principalId: employeeId, permission: 'view' },
    })
    expect(response.status(), await response.text()).toBe(201)
    shareId = ((await response.json()) as { id: string }).id
  }

  async function unshare(): Promise<void> {
    const response = await apiRequest(request, 'DELETE', `/api/reports/folder-shares?id=${shareId}`, { token: admin })
    expect(response.ok(), await response.text()).toBe(true)
    shareId = ''
  }

  async function createReport(folderId: string, name: string): Promise<string> {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: admin,
      data: {
        folderId,
        name,
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: {
          type: 'grouped',
          fields: ['status'],
          groupBy: ['status'],
          measures: [{ field: 'value_amount', aggregation: 'sum' }, { field: 'id', aggregation: 'count' }],
          filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
          sort: [],
        },
      },
    })
    expect(response.status(), await response.text()).toBe(201)
    return ((await response.json()) as { id: string }).id
  }

  async function adminPage(page: Page, url: string): Promise<void> {
    watch(page, problems)
    await login(page, 'admin')
    await page.goto(url)
  }

  test.beforeAll(async () => {
    request = await playwrightRequest.newContext({ baseURL: BASE_URL })
    admin = await getAuthToken(request, 'admin')
    employee = await getAuthToken(request, 'employee')
    employeeId = jwtSubject(employee)
    for (const [status, valueAmount] of [['win', 1234.5], ['in_progress', 40]] as const) {
      const deal = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: admin,
        data: { title: `TC037 ${status} ${source}`, source, status, valueAmount, valueCurrency: 'USD' },
      })
      expect(deal.ok(), await deal.text()).toBe(true)
      dealIds.push(((await deal.json()) as { id: string }).id)
    }
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: admin })
    const items = ((await folders.json()) as { items: FolderItem[] }).items
    reportId = await createReport(items.find((folder) => folder.kind === 'public' && !folder.parentFolderId)!.id, reportName)
    reportLink = `${BASE_URL}/backend/reports/${reportId}`
    // Journey 4: a private folder of the admin, shared with the employee who schedules from it.
    const folder = await apiRequest(request, 'POST', '/api/reports/folders', { token: admin, data: { kind: 'private', name: `TC037 shared ${source}` } })
    expect(folder.status(), await folder.text()).toBe(201)
    sharedFolderId = ((await folder.json()) as { id: string }).id
    sharedReportId = await createReport(sharedFolderId, sharedReportName)
    await share()
  })

  test.afterAll(async () => {
    for (const id of Object.values(scheduleIds)) await deleteEntityByBody(request, admin, '/api/reports/schedules', id).catch(() => undefined)
    for (const id of [reportId, sharedReportId]) if (id) await deleteEntityByBody(request, admin, '/api/reports/reports', id).catch(() => undefined)
    if (shareId) await apiRequest(request, 'DELETE', `/api/reports/folder-shares?id=${shareId}`, { token: admin }).catch(() => undefined)
    if (sharedFolderId) await apiRequest(request, 'DELETE', `/api/reports/folders?id=${sharedFolderId}&withSchedules=true`, { token: admin }).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, admin, '/api/customers/deals', id).catch(() => undefined)
    await request.dispose()
  })

  test.beforeEach(() => {
    problems = []
  })

  test.afterEach(() => {
    expect(problems, 'page errors and 5xx responses').toEqual([])
  })

  // ---------------------------------------------------------------- 1. Scheduled email

  test('1a. the author creates a daily schedule in the New schedule form', async ({ page }) => {
    await adminPage(page, '/backend/reports/schedules')
    await page.getByRole('link', { name: 'New schedule' }).first().click()
    await page.waitForURL(/\/backend\/reports\/schedules\/new/)
    await searchOption(page, /^Report/, source, reportName)
    await page.getByRole('textbox', { name: /^Name/ }).fill(deliveryName)
    await pickOption(page, 'Frequency', 'Daily')
    await page.getByLabel('Time', { exact: true }).fill('06:30')
    await searchOption(page, /^Timezone/, 'Europe/Warsaw', 'Europe/Warsaw')
    await expect(page.getByTestId('reports-schedule-cadence-preview')).toContainText('06:30')
    await page.getByRole('textbox', { name: /^Recipient emails/ }).fill(`${externalEmail}, employee@acme.com`)
    await page.getByTestId('reports-schedule-formats-trigger').click()
    await page.getByTestId('reports-schedule-format-pdf').click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('reports-schedule-formats-trigger')).toHaveText(/CSV.*PDF/)
    // An external address needs "Send as owner" (one run with the author's access).
    await page.getByRole('checkbox', { name: 'Send as owner' }).check()
    await page.getByRole('button', { name: 'Create schedule' }).first().click()
    await page.waitForURL(/\/backend\/reports\/schedules$/)
    await expect(page.getByText('Schedule created.')).toBeVisible()
    scheduleIds.delivery = await scheduleIdByName(deliveryName)

    const row = page.getByRole('row', { name: new RegExp(escapeRegExp(deliveryName)) })
    await expect(row).toBeVisible({ timeout: 30_000 })
    await expect(row).toContainText('06:30')
    await expect(row).toContainText('Europe/Warsaw')
    await expect(row).toContainText(/CSV, PDF/)
    await expect(row).toContainText('On')
    await expect(row).not.toContainText(UUID)
  })

  test('1b. the runner tick delivers it: subject, preview table, attachments, link', async () => {
    const since = new Date()
    await makeDue([scheduleIds.delivery])
    await waitForRuns([scheduleIds.delivery], since)
    expect(await executionStatuses(scheduleIds.delivery)).toEqual(['completed'])

    const subject = `${deliveryName}: ${reportName}`
    const emails = readEmails(subject)
    expect(emails.map((email) => email.to).sort()).toEqual(['employee@acme.com', externalEmail].sort())
    for (const email of emails) {
      expect(email.text).toContain(`Your scheduled report "${deliveryName}" returned 2 rows.`)
      // Preview table: column labels and formatted values, no raw keys or ids.
      expect(email.text).toMatch(/Status/)
      expect(email.text).toMatch(/\$1,234\.50/)
      expect(email.text).toMatch(/\$40\.00/)
      expect(email.text).not.toMatch(/sum_value_amount|count_id|value_amount/)
      expect(email.text).not.toMatch(UUID)
      expect(email.text).not.toMatch(/reports\.[a-z]+\.[a-z]/)
      // Small result: CSV and PDF are attached, no link fallback.
      expect(email.text).toContain('The full result is attached.')
      expect(email.links.some((link) => link.includes('/download'))).toBe(false)
      expect(email.links).toContain(reportLink)
    }
  })

  test('1c. the e-mail preview column headers are the measure labels the report page shows', async () => {
    // Measure columns without an alias are headed "AGG · Field" (columnHeaderLabel), as on the report page.
    const [email] = readEmails(`${deliveryName}: ${reportName}`)
    expect(email.text).not.toContain('Count Id')
    expect(email.text).toContain('Deal ID')
  })

  test('1c2. the e-mail preview shows the status labels, not raw enum values', async () => {
    // The deals `status` field reads its labels from the deal_status dictionary (`labelSource`).
    const [email] = readEmails(`${deliveryName}: ${reportName}`)
    expect(email.text).toContain('In progress')
    expect(email.text).not.toContain('in_progress')
  })

  test('1d. the recipient user follows the e-mail link and gets the report', async ({ page }) => {
    watch(page, problems)
    await login(page, 'employee')
    await page.goto(reportLink)
    await expect(page.getByText(reportName).first()).toBeVisible({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(page.getByTestId('reports-result-row').first()).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('body')).toContainText(/1,234\.50/)
  })

  test('1e. the schedule list shows the next regular run after the delivery', async ({ page }) => {
    const row = await scheduleRow(scheduleIds.delivery)
    expect(row.failure_count).toBe(0)
    const next = new Date(row.next_run_at!)
    expect(next.getTime()).toBeGreaterThan(Date.now())
    expect(next.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600 * 1000)
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' }).format(next)).toBe('06:30')

    await adminPage(page, '/backend/reports/schedules')
    const listed = page.getByRole('row', { name: new RegExp(escapeRegExp(deliveryName)) })
    await expect(listed).toBeVisible({ timeout: 30_000 })
    const nextRunIndex = await page.getByRole('columnheader').allInnerTexts().then((headers) => headers.findIndex((header) => /Next run/.test(header)))
    expect(nextRunIndex, 'Next run column').toBeGreaterThanOrEqual(0)
    await expect(listed.getByRole('cell').nth(nextRunIndex)).toHaveText(/\d{1,2}:\d{2}/)
  })

  test('1f. the schedule list tells when the schedule last ran', async ({ page }) => {
    await adminPage(page, '/backend/reports/schedules')
    await expect(page.getByRole('row', { name: new RegExp(escapeRegExp(deliveryName)) })).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('columnheader', { name: /Last run/ })).toBeVisible({ timeout: 5_000 })
  })

  test('1g. "Schedule delivered" is in the bell and opens the schedules list', async ({ page }) => {
    const delivered = await waitForNotification(admin, 'reports.schedule_delivered', () => true, scheduleIds.delivery)
    expect(delivered.bodyVariables?.delivered).toBe('2')
    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Schedule delivered', deliveryName])
    await expect(item).toContainText(`${deliveryName} was delivered to 2 recipients.`)
    await expect(item).not.toContainText(UUID)
    await item.getByText('Schedule delivered').click()
    await page.waitForURL(/\/backend\/reports\/schedules$/, { timeout: 30_000 })
    await expect(page.getByRole('row', { name: new RegExp(escapeRegExp(deliveryName)) })).toBeVisible({ timeout: 30_000 })
  })

  // ---------------------------------------------------------------- 2. Alert

  test('2a. an existing schedule can be turned into an alert from the list', async ({ page }) => {
    await adminPage(page, '/backend/reports/schedules')
    const row = page.getByRole('row', { name: new RegExp(escapeRegExp(deliveryName)) })
    await expect(row).toBeVisible({ timeout: 30_000 })
    await row.getByRole('button', { name: 'Open actions' }).click()
    await expect(page.getByRole('menuitem', { name: /Edit/ })).toBeVisible({ timeout: 5_000 })
  })

  test('2b. the author creates two alert schedules in the form', async ({ page }) => {
    await adminPage(page, '/backend/reports/schedules/new')
    for (const [name, threshold] of [[fireName, '100'], [quietName, '1000000']] as const) {
      await page.goto('/backend/reports/schedules/new')
      await searchOption(page, /^Report/, source, reportName)
      await page.getByRole('textbox', { name: /^Name/ }).fill(name)
      await page.getByRole('textbox', { name: /^Recipient emails/ }).fill('admin@acme.com')
      await page.getByRole('checkbox', { name: 'Send only when a condition is met' }).check()
      const measure = page.getByRole('combobox', { name: 'Measure' })
      await expect(measure).toContainText(/Value/)
      await expect(measure).not.toContainText('sum_value_amount')
      await page.getByRole('spinbutton', { name: 'Value' }).fill(threshold)
      await page.getByRole('button', { name: 'Create schedule' }).first().click()
      await page.waitForURL(/\/backend\/reports\/schedules$/)
      const row = page.getByRole('row', { name: new RegExp(escapeRegExp(name)) })
      await expect(row.getByTestId('reports-schedule-alert-summary')).toContainText(threshold)
      await expect(row.getByTestId('reports-schedule-alert-summary')).not.toContainText('sum_value_amount')
    }
    scheduleIds.fire = await scheduleIdByName(fireName)
    scheduleIds.quiet = await scheduleIdByName(quietName)
  })

  test('2c. a due alert fires (email + bell) when its condition holds and stays silent when not', async () => {
    const since = new Date()
    await makeDue([scheduleIds.fire, scheduleIds.quiet])
    await waitForRuns([scheduleIds.fire, scheduleIds.quiet], since)

    expect(await executionStatuses(scheduleIds.fire)).toEqual(['completed'])
    const fired = readEmails(`${fireName}: ${reportName}`)
    expect(fired.map((email) => email.to)).toEqual(['admin@acme.com'])
    expect(fired[0].text).toMatch(/\$1,234\.50/)
    const alert = await waitForNotification(admin, 'reports.alert_triggered', (item) => item.bodyVariables?.scheduleName === fireName, reportId)
    expect(alert.bodyVariables?.value).toBe('1,274.5')

    expect(await executionStatuses(scheduleIds.quiet)).toEqual(['skipped'])
    expect(readEmails(`${quietName}: ${reportName}`)).toEqual([])
    const quietAlerts = (await notifications(admin, 'reports.alert_triggered', reportId)).filter((item) => item.bodyVariables?.scheduleName === quietName)
    expect(quietAlerts).toEqual([])
    expect(await notifications(admin, 'reports.schedule_delivered', scheduleIds.quiet)).toEqual([])
  })

  test('2d. the alert notification names the measure, not its internal alias', async ({ page }) => {
    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Report alert', fireName])
    await expect(item).not.toContainText('sum_value_amount', { timeout: 5_000 })
    await expect(item).toContainText('SUM · Value')
  })

  test('2e. "View report" on the alert notification opens the report', async ({ page }) => {
    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Report alert', fireName])
    await expect(item).toContainText(reportName)
    await item.getByRole('button', { name: 'View report' }).click()
    await page.waitForURL(new RegExp(`/backend/reports/${reportId}$`), { timeout: 30_000 })
    await expect(page.getByText(reportName).first()).toBeVisible({ timeout: 30_000 })
  })

  test('2f. clicking the alert notification itself opens the report', async ({ page }) => {
    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Report alert', fireName])
    await item.getByText('Report alert').click()
    await page.waitForURL(new RegExp(`/backend/reports/${reportId}$`), { timeout: 15_000 })
  })

  // ---------------------------------------------------------------- 3. Background export / run

  test('3a. Export > PDF on the report page runs in the background and says so', async ({ page }) => {
    const since = Date.now()
    await adminPage(page, `/backend/reports/${reportId}`)
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await page.getByTestId('reports-export-pdf').click()
    await expect(page.getByText('The export is being prepared. You will be notified when the file is ready to download.')).toBeVisible()
    const ready = await waitForNotification(
      admin,
      'reports.export_ready',
      (item) => item.bodyVariables?.reportName === reportName && new Date(item.createdAt).getTime() >= since - 5_000,
    )
    exportExecutionId = ready.sourceEntityId!
    expect(ready.linkHref).toBe(`/api/reports/executions/${exportExecutionId}/download`)
  })

  test('3b. "Export ready" in the bell downloads the PDF', async ({ page }) => {
    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Export ready', reportName])
    await expect(item).toContainText(`${reportName} export is ready to download.`)
    const download = page.waitForEvent('download', { timeout: 30_000 })
    await item.getByRole('button', { name: 'Download export' }).click()
    const file = await download
    expect(file.suggestedFilename()).toMatch(/\.pdf$/)
    const content = readFileSync((await file.path())!)
    expect(content.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(content.length).toBeGreaterThan(1_000)
  })

  test('3c. a background run sends "Report ready" and its link opens the finished result', async ({ page }) => {
    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token: admin, data: { mode: 'async' } })
    expect(run.status(), await run.text()).toBe(202)
    const executionId = ((await run.json()) as { executionId: string }).executionId
    runNotification = await waitForNotification(admin, 'reports.execution_ready', (item) => item.linkHref?.includes(executionId) === true, reportId)

    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Report ready', reportName])
    await expect(item).toContainText(`${reportName} finished executing.`)
    await page.keyboard.press('Escape')
    await page.goto(runNotification.linkHref!)
    await expect(page.getByTestId('reports-result-row')).toHaveCount(2, { timeout: 30_000 })
    await expect(page.getByTestId('reports-result-row').filter({ hasText: 'win' })).toContainText('1,234.50')
  })

  test('3c2. the background-run result is formatted like a normal run', async ({ page }) => {
    // The background result keeps its meta (columns, currencies, fk labels), so money is formatted as on a normal run.
    await adminPage(page, runNotification!.linkHref!)
    await expect(page.getByTestId('reports-result-row').first()).toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('reports-result-row').filter({ hasText: 'win' })).toContainText('1,234.50', { timeout: 5_000 })
  })

  test('3d. clicking "Report ready" in the bell opens the finished result', async ({ page }) => {
    await adminPage(page, '/backend/reports')
    const item = await bellItem(page, ['Report ready', reportName])
    await item.getByText('Report ready').click()
    await page.waitForURL(/execution=/, { timeout: 15_000 })
  })

  // ---------------------------------------------------------------- 4. Failure path

  test('4a. the owner (employee) schedules a report from a folder shared with them', async ({ page }) => {
    watch(page, problems)
    await login(page, 'employee')
    await page.goto('/backend/reports/schedules/new')
    await searchOption(page, /^Report/, source, sharedReportName)
    await page.getByRole('textbox', { name: /^Name/ }).fill(failingName)
    await page.getByRole('textbox', { name: /^Recipient emails/ }).fill('employee@acme.com')
    await expect(page.getByRole('checkbox', { name: 'Send as owner' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Create schedule' }).first().click()
    await page.waitForURL(/\/backend\/reports\/schedules$/)
    await expect(page.getByRole('row', { name: new RegExp(escapeRegExp(failingName)) })).toContainText('On', { timeout: 30_000 })
    scheduleIds.failing = await scheduleIdByName(failingName)
  })

  test('4b. after the owner loses access, the third failure disables the schedule', async () => {
    await unshare()
    const since = new Date()
    await makeDue([scheduleIds.failing], ', failure_count = 2')
    await waitForRuns([scheduleIds.failing], since)
    const row = await scheduleRow(scheduleIds.failing)
    expect(row.enabled).toBe(false)
    expect(row.next_run_at).toBeNull()
    expect(row.failure_count).toBe(3)
    expect(await executionStatuses(scheduleIds.failing)).toEqual(['failed'])
    expect(readEmails(`${failingName}: ${sharedReportName}`)).toEqual([])
    const failed = await waitForNotification(employee, 'reports.schedule_failed', () => true, scheduleIds.failing)
    expect(failed.bodyVariables?.scheduleName).toBe(failingName)
    expect(failed.bodyVariables?.reason).not.toMatch(/^[a-z]+(_[a-z]+)+$/)
  })

  test('4c. "Schedule disabled" reads well in English and opens the schedules list', async ({ page }) => {
    watch(page, problems)
    await login(page, 'employee')
    await page.goto('/backend/reports')
    const item = await bellItem(page, ['Schedule disabled', failingName])
    await expect(item).toContainText(`${failingName} failed 3 times in a row and was disabled (the owner can no longer run the report).`)
    await expect(item).not.toContainText(/report_access_denied|reports\.notifications/)
    await item.getByText('Schedule disabled').click()
    await page.waitForURL(/\/backend\/reports\/schedules$/, { timeout: 30_000 })
  })

  test('4d. "Schedule disabled" reads well in Polish', async ({ page }) => {
    watch(page, problems)
    await login(page, 'employee')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: BASE_URL }])
    await page.goto('/backend/reports')
    const item = await bellItem(page, ['Harmonogram wyłączony', failingName])
    await expect(item).toContainText(`${failingName} zakończył się błędem 3 razy z rzędu i został wyłączony`)
    await expect(item).toContainText('właściciel nie może już uruchomić raportu', { timeout: 5_000 })
    await expect(item).not.toContainText('the owner')
  })

  test('4e. the owner finds the disabled schedule in their schedules list', async ({ page }) => {
    watch(page, problems)
    await login(page, 'employee')
    await page.goto('/backend/reports/schedules')
    await expect(page.getByRole('row', { name: new RegExp(escapeRegExp(failingName)) })).toContainText('Off', { timeout: 15_000 })
  })

  test('4f. once access is back the owner re-enables the schedule from the list', async ({ page }) => {
    await share()
    watch(page, problems)
    await login(page, 'employee')
    await page.goto('/backend/reports/schedules')
    const row = page.getByRole('row', { name: new RegExp(escapeRegExp(failingName)) })
    await expect(row).toContainText('Off', { timeout: 30_000 })
    await row.getByRole('button', { name: 'Open actions' }).click()
    await page.getByRole('menuitem', { name: 'Enable' }).click()
    await expect(page.getByText('Schedule enabled.')).toBeVisible()
    await expect(row).toContainText('On', { timeout: 30_000 })
    const stored = await scheduleRow(scheduleIds.failing)
    expect(stored.enabled).toBe(true)
    expect(stored.failure_count).toBe(0)
    expect(new Date(stored.next_run_at!).getTime()).toBeGreaterThan(Date.now())
  })
})
