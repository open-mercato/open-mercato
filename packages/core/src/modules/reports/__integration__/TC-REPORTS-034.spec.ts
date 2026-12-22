import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { reportsRowTenantId, tickScheduleRunner } from './helpers/schedulerTicks'

/**
 * TC-REPORTS-034: the six reports notification types and the Polish UI.
 *
 *  1. `execution_ready` (background run) and `export_ready` (background export) reach the requester.
 *  2. A real scheduler tick: a due schedule sends `schedule_delivered` to its owner, and a
 *     due alert whose condition holds sends `alert_triggered` (in-app channel).
 *  3. `schedule_failed`: an alert whose measure left the report is disabled at once, with a
 *     readable reason; a schedule whose report is gone is disabled after its 3rd failure.
 *  4. `snapshot_failed` after the 3rd failed capture, with a readable reason.
 *  5. The notification panel in Polish shows no raw `reports.*` keys.
 *  6. Every reports backend page in Polish shows no raw `reports.*` keys.
 *  7. The pl, de, es and ko dictionaries translate every sentence (no English left over).
 *
 * The ephemeral app runs no scheduler: after a schedule or snapshot is made due the test sends the
 * "Reports schedule runner" tick the scheduler would send (`helpers/schedulerTicks.ts`). Due
 * dates and failure counters are moved in the database to avoid waiting a day (truncated
 * to milliseconds: the workers claim a run by comparing `next_run_at` with the value they
 * read through the ORM); a deleted report is simulated by pointing the row at an id that
 * does not exist.
 */

type Notification = {
  id: string
  type: string
  titleKey?: string
  bodyKey?: string
  bodyVariables?: Record<string, string>
  sourceEntityId?: string
  linkHref?: string | null
  actions?: Array<{ id: string; href?: string }>
}
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }

const TICK_TIMEOUT = 180_000

function readDictionary(locale: string): Record<string, string> {
  // Playwright runs from the repo root (ESM: no __dirname).
  const file = path.resolve(process.cwd(), 'packages/core/src/modules/reports/i18n', `${locale}.json`)
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
}

type Ctx = { request: APIRequestContext; admin: string; adminId: string; folderId: string; source: string; reportId: string; dashboardId: string }

test.describe('TC-REPORTS-034: notifications and i18n', () => {
  test.describe.configure({ timeout: 300_000, retries: 0 })
  const ctx = {} as Ctx
  const cleanup: Array<{ path: string; id: string }> = []
  const dealIds: string[] = []

  async function notifications(type: string, sourceEntityId?: string): Promise<Notification[]> {
    const query = new URLSearchParams({ type, pageSize: '50' })
    if (sourceEntityId) query.set('sourceEntityId', sourceEntityId)
    const response = await apiRequest(ctx.request, 'GET', `/api/notifications?${query.toString()}`, { token: ctx.admin })
    expect(response.ok()).toBe(true)
    return ((await response.json()) as { items: Notification[] }).items
  }

  async function waitForNotification(type: string, match: (item: Notification) => boolean, sourceEntityId?: string, timeout = TICK_TIMEOUT): Promise<Notification> {
    let found: Notification | undefined
    await expect.poll(async () => {
      found = (await notifications(type, sourceEntityId)).find(match)
      return Boolean(found)
    }, { timeout, intervals: [2_000] }).toBe(true)
    return found!
  }

  async function createReport(name: string, extra: Record<string, unknown> = {}) {
    const response = await apiRequest(ctx.request, 'POST', '/api/reports/reports', {
      token: ctx.admin,
      data: {
        folderId: ctx.folderId,
        name: `TC034 ${name} ${ctx.source}`,
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: {
          type: 'grouped',
          fields: ['status'],
          groupBy: ['status'],
          measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'total' }],
          filters: [{ kind: 'literal', field: 'source', op: 'eq', value: ctx.source }],
          sort: [],
        },
        ...extra,
      },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/reports', id })
    return id
  }

  async function createSchedule(name: string, reportId: string, condition: Record<string, unknown> | null) {
    const response = await apiRequest(ctx.request, 'POST', '/api/reports/schedules', {
      token: ctx.admin,
      data: {
        reportId,
        name: `TC034 ${name} ${ctx.source}`,
        cadence: 'daily@03:17',
        timezone: 'UTC',
        recipients: [{ type: 'user', userId: ctx.adminId }],
        formats: ['csv'],
        ...(condition ? { condition } : {}),
      },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/schedules', id })
    return id
  }

  test.beforeAll(async () => {
    const request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    ctx.request = request
    ctx.admin = await getAuthToken(request, 'admin')
    ctx.adminId = (JSON.parse(Buffer.from(ctx.admin.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub: string }).sub
    ctx.source = `qa-notif-034-${Date.now().toString(36)}`
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: ctx.admin })
    ctx.folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    for (const [status, valueAmount] of [['won', 300], ['open', 40]] as const) {
      const deal = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: ctx.admin,
        data: { title: `TC034 ${status}`, source: ctx.source, status, valueAmount, valueCurrency: 'USD' },
      })
      expect(deal.ok(), await deal.text()).toBe(true)
      dealIds.push(((await deal.json()) as { id: string }).id)
    }
    ctx.reportId = await createReport('base')
    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token: ctx.admin,
      data: { folderId: ctx.folderId, name: `TC034 dash ${ctx.source}`, layout: { tiles: [{ id: 'r', kind: 'report', reportId: ctx.reportId, x: 0, y: 0, w: 6, h: 4 }] } },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    ctx.dashboardId = ((await dashboard.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/dashboards', id: ctx.dashboardId })
  })

  test.afterAll(async () => {
    for (const entry of cleanup.reverse()) await deleteEntityByBody(ctx.request, ctx.admin, entry.path, entry.id)
    for (const id of dealIds) await deleteEntityByBody(ctx.request, ctx.admin, '/api/customers/deals', id)
    await ctx.request.dispose()
  })

  test('execution_ready and export_ready reach the requester', async () => {
    const run = await apiRequest(ctx.request, 'POST', `/api/reports/reports/${ctx.reportId}/run`, { token: ctx.admin, data: { mode: 'async' } })
    expect(run.status(), await run.text()).toBe(202)
    const executionId = ((await run.json()) as { executionId: string }).executionId
    const ready = await waitForNotification('reports.execution_ready', (item) => item.linkHref?.includes(executionId) === true, ctx.reportId, 60_000)
    expect(ready.titleKey).toBe('reports.notifications.execution_ready.title')
    expect(ready.bodyVariables?.reportName).toBe(`TC034 base ${ctx.source}`)

    const exported = await apiRequest(ctx.request, 'POST', `/api/reports/reports/${ctx.reportId}/export`, { token: ctx.admin, data: { format: 'csv', mode: 'async' } })
    expect(exported.status(), await exported.text()).toBe(202)
    const exportId = ((await exported.json()) as { executionId: string }).executionId
    const file = await waitForNotification('reports.export_ready', () => true, exportId, 60_000)
    expect(file.linkHref).toContain(`/api/reports/executions/${exportId}/download`)
    expect(file.actions?.find((action) => action.id === 'download')?.href).toContain(exportId)
  })

  test('a scheduler tick delivers a due schedule and fires a due alert', async () => {
    const reportId = await createReport('tick')
    const deliveredId = await createSchedule('delivered', reportId, null)
    const alertId = await createSchedule('alert', reportId, { measure: 'total', op: '>', value: 100, scope: 'any_group', channels: ['in_app'] })
    await withClient((client) => client.query("update reports_schedules set next_run_at = date_trunc('milliseconds', now() - interval '1 minute') where id = any($1::uuid[])", [[deliveredId, alertId]]))
    await tickScheduleRunner(await reportsRowTenantId('reports_schedules', deliveredId))

    const delivered = await waitForNotification('reports.schedule_delivered', () => true, deliveredId)
    expect(delivered.bodyVariables?.scheduleName).toBe(`TC034 delivered ${ctx.source}`)
    expect(delivered.bodyVariables?.delivered).toBe('1')

    const alert = await waitForNotification('reports.alert_triggered', (item) => item.bodyVariables?.scheduleName === `TC034 alert ${ctx.source}`, reportId)
    // Only the won group (300) is above 100.
    expect(alert.bodyVariables?.measure).toBe('total')
    expect(alert.bodyVariables?.value).toContain('300')

    // Each due schedule ran once and moved to its next regular run.
    const rows = await withClient((client) => client.query<{ id: string; next_run_at: Date; failure_count: number }>('select id, next_run_at, failure_count from reports_schedules where id = any($1::uuid[])', [[deliveredId, alertId]]))
    for (const row of rows.rows) {
      expect(row.failure_count).toBe(0)
      expect(new Date(row.next_run_at).getTime()).toBeGreaterThan(Date.now())
    }
  })

  test('schedule_failed: a missing alert measure disables the schedule at once', async () => {
    const reportId = await createReport('measure gone')
    const scheduleId = await createSchedule('measure gone', reportId, { measure: 'total', op: '>', value: 1, channels: ['in_app'] })
    await withClient((client) => client.query(
      "update reports_schedules set condition_json = jsonb_set(condition_json, '{measure}', '\"gone\"'), next_run_at = date_trunc('milliseconds', now() - interval '1 minute') where id = $1",
      [scheduleId],
    ))
    await tickScheduleRunner(await reportsRowTenantId('reports_schedules', scheduleId))
    const failed = await waitForNotification('reports.schedule_failed', () => true, scheduleId)
    expect(failed.bodyVariables?.reason).toBe(readDictionary('en')['reports.notifications.schedule_failed.reasons.alert_measure_missing'])
    const row = await withClient((client) => client.query<{ enabled: boolean }>('select enabled from reports_schedules where id = $1', [scheduleId]))
    expect(row.rows[0].enabled).toBe(false)
  })

  test('schedule_failed after the third failure names the reason in words', async () => {
    const reportId = await createReport('report gone')
    const scheduleId = await createSchedule('report gone', reportId, null)
    await withClient((client) => client.query(
      "update reports_schedules set report_id = gen_random_uuid(), failure_count = 2, next_run_at = date_trunc('milliseconds', now() - interval '1 minute') where id = $1",
      [scheduleId],
    ))
    await tickScheduleRunner(await reportsRowTenantId('reports_schedules', scheduleId))
    const failed = await waitForNotification('reports.schedule_failed', () => true, scheduleId)
    const row = await withClient((client) => client.query<{ enabled: boolean }>('select enabled from reports_schedules where id = $1', [scheduleId]))
    expect(row.rows[0].enabled).toBe(false)
    expect(failed.bodyVariables?.reason).not.toBe('report_not_found')
  })

  test('snapshot_failed after the third failed capture', async () => {
    const reportId = await createReport('snapshot gone')
    const response = await apiRequest(ctx.request, 'POST', '/api/reports/snapshots', {
      token: ctx.admin,
      data: { reportId, name: `TC034 snapshot ${ctx.source}`, cadence: 'daily@03:17', timezone: 'UTC' },
    })
    expect(response.status(), await response.text()).toBe(201)
    const snapshotId = ((await response.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/snapshots', id: snapshotId })
    await withClient((client) => client.query(
      "update reports_snapshots set report_id = gen_random_uuid(), failure_count = 2, next_run_at = date_trunc('milliseconds', now() - interval '1 minute') where id = $1",
      [snapshotId],
    ))
    await tickScheduleRunner(await reportsRowTenantId('reports_snapshots', snapshotId))
    const failed = await waitForNotification('reports.snapshot_failed', () => true, snapshotId)
    expect(failed.bodyVariables?.snapshotName).toBe(`TC034 snapshot ${ctx.source}`)
    expect(failed.bodyVariables?.reason).toBe(readDictionary('en')['reports.notifications.snapshot_failed.reasons.report_not_found'])
    const row = await withClient((client) => client.query<{ enabled: boolean; last_error: string }>('select enabled, last_error from reports_snapshots where id = $1', [snapshotId]))
    expect(row.rows[0]).toEqual({ enabled: false, last_error: 'report_not_found' })
  })

  test('the notification panel in Polish shows no raw reports keys', async ({ page }) => {
    const pl = readDictionary('pl')
    if (!(await notifications('reports.execution_ready', ctx.reportId)).length) {
      const run = await apiRequest(ctx.request, 'POST', `/api/reports/reports/${ctx.reportId}/run`, { token: ctx.admin, data: { mode: 'async' } })
      expect(run.status()).toBe(202)
      await waitForNotification('reports.execution_ready', () => true, ctx.reportId, 60_000)
    }
    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: process.env.BASE_URL || 'http://localhost:3000' }])
    await page.goto('/backend/reports')
    await expect(page.getByRole('heading', { name: pl['reports.list.title'] }).first()).toBeVisible()
    await page.getByRole('button', { name: /powiadomie|notification/i }).first().click()
    const panel = page.getByRole('dialog').last()
    await expect(panel).toBeVisible()
    await expect(panel).toContainText(`TC034 base ${ctx.source}`)
    await expect(panel).not.toContainText(/reports\.notifications\./)
  })

  test('reports pages in Polish show no raw reports keys', async ({ page }) => {
    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: process.env.BASE_URL || 'http://localhost:3000' }])
    const pages = [
      '/backend/reports',
      '/backend/reports/new',
      `/backend/reports/${ctx.reportId}`,
      '/backend/reports/dashboards',
      '/backend/reports/dashboards/new',
      `/backend/reports/dashboards/${ctx.dashboardId}`,
      '/backend/reports/schedules',
      '/backend/reports/schedules/new',
      '/backend/reports/snapshots',
      '/backend/reports/snapshots/new',
      '/backend/reports/embeds',
      '/backend/reports/embeds/new',
    ]
    const rawKey = /\breports\.[a-z][A-Za-z0-9_]*\.[A-Za-z0-9_.]+/
    for (const url of pages) {
      await page.goto(url)
      // No `networkidle`: the notifications SSE stream keeps the network busy.
      await expect(page.locator('body'), url).toContainText('Raporty', { timeout: 30_000 })
      await expect(page.getByText(/Ładowanie|Loading/).first(), url).toHaveCount(0, { timeout: 30_000 }).catch(() => undefined)
      const text = await page.locator('body').innerText()
      expect(text.match(rawKey)?.[0] ?? null, `raw key on ${url}`).toBeNull()
    }
  })

  for (const locale of ['pl', 'de', 'es', 'ko'] as const) {
    test(`the ${locale} dictionary has no English sentences left`, async () => {
      const en = readDictionary('en')
      const dictionary = readDictionary(locale)
      expect(Object.keys(dictionary).sort()).toEqual(Object.keys(en).sort())
      const untranslated = Object.keys(en).filter((key) => dictionary[key] === en[key] && /[a-z]{3,} [a-z]{3,}/.test(en[key]))
      expect(untranslated).toEqual([])
    })
  }
})
