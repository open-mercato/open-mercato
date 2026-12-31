import { readFileSync, existsSync } from 'fs'
import path from 'path'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { reportsRowTenantId, tickScheduleRunner } from './helpers/schedulerTicks'

/**
 * TC-REPORTS-026: report schedules and alerts, end to end, through a
 * "Reports schedule runner" tick and the real `reports-schedule-runner` and
 * `reports-schedule-execute` workers. The ephemeral app runs no scheduler, so
 * each round enqueues the tick the scheduler would send (`helpers/schedulerTicks.ts`). Emails are read from the test
 * email capture file (`OM_TEST_EMAIL_CAPTURE_PATH`, default
 * `.ai/qa/email-capture.jsonl`); the capture holds subject, recipient, text and
 * links, not the attachment bytes.
 *
 * A schedule is made due by moving its `next_run_at` three days into the past,
 * which also checks that missed occurrences are not caught up.
 *
 * Round 1 (one tick):
 *  - plain delivery (CSV + XLSX + PDF) to the admin and to the employee's address:
 *    one execution, one email each, next run at the next regular occurrence;
 *  - per-recipient ACL: a report in the admin's private folder is skipped for
 *    the employee, and the owner's delivery notification names the skipped address;
 *  - run as owner (admin) reaches an external address;
 *  - a disabled schedule never runs;
 *  - alerts: fires (email + in-app), skips (no email), notify-once fires,
 *    changed_by_pct without a previous value skips, a deleted measure disables
 *    the schedule with a `schedule_failed` notification;
 *  - a broken report fails, retries with a 15 min backoff.
 * A further tick: nothing runs again (exactly once per occurrence).
 * Round 2: notify-once is suppressed, changed_by_pct with 0% change skips,
 *  the broken report fails again (30 min backoff).
 * Round 3: changed_by_pct with a previous value of 0 fires; the third failure
 *  disables the schedule and notifies the owner.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }
type CapturedEmail = { to: string; subject: string; links: string[]; text: string; capturedAt: string }
type ScheduleRow = {
  enabled: boolean
  next_run_at: Date | null
  last_run_at: Date | null
  failure_count: number
  last_condition_value: unknown
}
type ExecutionRow = { id: string; status: string }
type NotificationItem = { type: string; sourceEntityId?: string | null; bodyVariables?: Record<string, string> | null; createdAt: string }

const ROUND_TIMEOUT = 200_000
const CAPTURE_PATH = path.resolve(process.env.OM_TEST_EMAIL_CAPTURE_PATH ?? path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl'))

function jwtSubject(token: string): string {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { sub: string }
  return payload.sub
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
    const result = await client.query<ScheduleRow>(
      'select enabled, next_run_at, last_run_at, failure_count, last_condition_value from reports_schedules where id = $1',
      [id],
    )
    return result.rows[0]
  })
}

async function executions(scheduleId: string): Promise<ExecutionRow[]> {
  return withClient(async (client) => {
    const result = await client.query<ExecutionRow>(
      'select id, status from reports_executions where schedule_id = $1 order by started_at asc',
      [scheduleId],
    )
    return result.rows
  })
}

/** Make the schedules due: `next_run_at` three days ago (three missed daily occurrences), then send one runner tick. */
async function makeDue(ids: readonly string[]): Promise<void> {
  await withClient(async (client) => {
    await client.query("update reports_schedules set next_run_at = date_trunc('milliseconds', now() - interval '3 days') where id = any($1::uuid[])", [ids])
  })
  await tickScheduleRunner(await reportsRowTenantId('reports_schedules', ids[0]))
}

/** Wait until each schedule has run (`last_run_at` moved past `since`). */
async function waitForRuns(ids: readonly string[], since: Date): Promise<void> {
  await expect
    .poll(
      async () => {
        const rows = await Promise.all(ids.map((id) => scheduleRow(id)))
        return rows.filter((row) => row.last_run_at && new Date(row.last_run_at).getTime() >= since.getTime() - 1_000).length
      },
      { timeout: ROUND_TIMEOUT, intervals: [5_000] },
    )
    .toBe(ids.length)
}

async function notificationsFor(request: APIRequestContext, token: string, type: string, sourceEntityId: string): Promise<NotificationItem[]> {
  const response = await apiRequest(request, 'GET', `/api/notifications?type=${encodeURIComponent(type)}&pageSize=100`, { token })
  expect(response.ok()).toBe(true)
  const items = ((await response.json()) as { items: NotificationItem[] }).items
  return items.filter((item) => item.sourceEntityId === sourceEntityId)
}

test.describe.serial('TC-REPORTS-026: schedules and alerts end to end', () => {
  test.describe.configure({ timeout: 360_000, retries: 0 })
  const source = `qa026-${Date.now().toString(36)}`
  const externalEmail = `${source}-ext@example.com`
  let admin = ''
  let employee = ''
  let adminId = ''
  let request: APIRequestContext
  const reportIds: Record<string, string> = {}
  const reportNames: Record<string, string> = {}
  const scheduleIds: Record<string, string> = {}
  const scheduleNames: Record<string, string> = {}
  const dealIds: string[] = []
  let round1Start = new Date(0)

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: source })
  const groupedDefinition = (measures: Array<Record<string, unknown>>) => ({
    type: 'grouped',
    fields: ['status'],
    groupBy: ['status'],
    measures,
    filters: [SRC()],
    sort: [],
  })
  const COUNT = { field: 'id', aggregation: 'count', alias: 'deals' }
  const SUM = { field: 'value_amount', aggregation: 'sum' }
  const subjectOf = (key: string, reportKey: string) => `${scheduleNames[key]}: ${reportNames[reportKey]}`

  async function createReport(key: string, folderId: string) {
    const name = `TC026 ${key} ${source}`
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: admin,
      data: { folderId, name, type: 'grouped', datasetId: 'customers.deals', definition: groupedDefinition([COUNT, SUM]) },
    })
    expect(response.status(), `report ${key}`).toBe(201)
    reportIds[key] = ((await response.json()) as { id: string }).id
    reportNames[key] = name
  }

  async function createSchedule(key: string, reportKey: string, extra: Record<string, unknown>, token = admin) {
    const name = `TC026 ${key} ${source}`
    const response = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token,
      data: { reportId: reportIds[reportKey], name, cadence: 'daily@03:00', timezone: 'UTC', ...extra },
    })
    expect(response.status(), `schedule ${key}: ${await response.text()}`).toBe(201)
    scheduleIds[key] = ((await response.json()) as { id: string }).id
    scheduleNames[key] = name
  }

  test.beforeAll(async ({ playwright }) => {
    request = await playwright.request.newContext({ baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:5001' })
    admin = await getAuthToken(request, 'admin')
    employee = await getAuthToken(request, 'employee')
    adminId = jwtSubject(admin)
    for (const [status, value] of [['open', 100], ['open', 200], ['win', 300]] as const) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: admin,
        data: { title: `TC026 ${status} ${value}`, source, status, valueAmount: value, valueCurrency: 'USD', ownerUserId: adminId },
      })
      expect(response.ok(), 'deal fixture').toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: admin })
    const items = ((await folders.json()) as { items: FolderItem[] }).items
    const privateFolder = items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    const publicFolder = items.find((folder) => folder.kind === 'public' && !folder.parentFolderId)!.id
    await createReport('public', publicFolder)
    for (const key of ['private', 'alert', 'deleted', 'broken']) await createReport(key, privateFolder)
  })

  test.afterAll(async () => {
    for (const id of Object.values(scheduleIds)) await deleteEntityByBody(request, admin, '/api/reports/schedules', id).catch(() => undefined)
    for (const id of Object.values(reportIds)) await deleteEntityByBody(request, admin, '/api/reports/reports', id).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, admin, '/api/customers/deals', id).catch(() => undefined)
    await request.dispose()
  })

  test('create-time policy: external addresses, run-as owner and unknown alert measures are refused', async () => {
    const external = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token: admin,
      data: { reportId: reportIds.public, name: `TC026 refused ${source}`, cadence: 'daily@03:00', timezone: 'UTC', recipients: [{ type: 'email', email: externalEmail }] },
    })
    expect(external.status()).toBe(403)
    expect(((await external.json()) as { code?: string }).code).toBe('REPORT_SCHEDULE_EXTERNAL_RECIPIENT_FORBIDDEN')

    const runAsOwner = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token: employee,
      data: { reportId: reportIds.public, name: `TC026 refused ${source}`, cadence: 'daily@03:00', timezone: 'UTC', runAs: 'owner', recipients: [{ type: 'user', userId: jwtSubject(employee) }] },
    })
    expect(runAsOwner.status()).toBe(403)
    expect(((await runAsOwner.json()) as { code?: string }).code).toBe('REPORT_SCHEDULE_RUN_AS_OWNER_FORBIDDEN')

    const unknownMeasure = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token: admin,
      data: {
        reportId: reportIds.alert,
        name: `TC026 refused ${source}`,
        cadence: 'daily@03:00',
        timezone: 'UTC',
        recipients: [{ type: 'user', userId: adminId }],
        condition: { measure: 'no_such_measure', op: '>', value: 0 },
      },
    })
    expect(unknownMeasure.status()).toBe(400)
    expect(((await unknownMeasure.json()) as { code?: string }).code).toBe('REPORT_ALERT_UNKNOWN_MEASURE')
  })

  test('round 1: every due schedule runs once on a runner tick', async () => {
    const me = [{ type: 'user', userId: adminId }]
    await createSchedule('plain', 'public', { recipients: [{ type: 'user', userId: adminId }, { type: 'email', email: 'employee@acme.com' }], formats: ['csv', 'xlsx', 'pdf'] })
    await createSchedule('acl', 'private', { recipients: [{ type: 'user', userId: adminId }, { type: 'email', email: 'employee@acme.com' }] })
    await createSchedule('owner', 'public', { runAs: 'owner', recipients: [{ type: 'email', email: externalEmail }] })
    await createSchedule('off', 'public', { enabled: false, recipients: me })
    await createSchedule('fire', 'alert', { recipients: me, condition: { measure: 'deals', op: '>=', value: 3, channels: ['email', 'in_app'] } })
    await createSchedule('skip', 'alert', { recipients: me, condition: { measure: 'deals', op: '>', value: 100 } })
    await createSchedule('once', 'alert', { recipients: me, condition: { measure: 'deals', op: '>', value: 0, notifyOnce: true } })
    await createSchedule('pct', 'alert', { recipients: me, condition: { measure: 'deals', op: 'changed_by_pct', value: 10 } })
    await createSchedule('deleted', 'deleted', { recipients: me, condition: { measure: 'deals', op: '>', value: 0 } })
    await createSchedule('broken', 'broken', { recipients: me })

    // The watched measure disappears from the report after the alert was saved.
    const dropMeasure = await apiRequest(request, 'PUT', '/api/reports/reports', {
      token: admin,
      data: { id: reportIds.deleted, definition: groupedDefinition([SUM]) },
    })
    expect(dropMeasure.ok(), 'report update without the alert measure').toBe(true)
    // The report breaks after the schedule was saved: its measure names a field that no longer exists.
    await withClient(async (client) => {
      await client.query(
        `update reports_reports set definition_json = jsonb_set(definition_json, '{measures}', '[{"field":"qa_removed_field","aggregation":"sum"}]'::jsonb) where id = $1`,
        [reportIds.broken],
      )
    })

    round1Start = new Date()
    const ran = ['plain', 'acl', 'owner', 'fire', 'skip', 'once', 'pct', 'deleted', 'broken'].map((key) => scheduleIds[key])
    await makeDue([...ran, scheduleIds.off])
    await waitForRuns(ran, round1Start)
  })

  test('plain delivery: one completed run, one email per recipient, next run at the next 03:00 UTC', async () => {
    expect((await executions(scheduleIds.plain)).map((row) => row.status)).toEqual(['completed'])
    const emails = readEmails(subjectOf('plain', 'public'))
    expect(emails.map((email) => email.to).sort()).toEqual(['admin@acme.com', 'employee@acme.com'])
    for (const email of emails) {
      expect(email.text).toMatch(/returned \d+ rows/)
      expect(email.text).toContain('The full result is attached.')
      expect(email.links).toContain(`${process.env.BASE_URL ?? 'http://127.0.0.1:5001'}/backend/reports/${reportIds.public}`)
      expect(email.links.some((link) => link.includes('/download')), 'no link fallback below the attachment limit').toBe(false)
    }
    const row = await scheduleRow(scheduleIds.plain)
    expect(row.failure_count).toBe(0)
    const next = new Date(row.next_run_at!)
    expect(next.getTime()).toBeGreaterThan(Date.now())
    expect(next.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3600 * 1000)
    expect(next.getUTCHours()).toBe(3)
    expect(next.getUTCMinutes()).toBe(0)
    const delivered = await notificationsFor(request, admin, 'reports.schedule_delivered', scheduleIds.plain)
    expect(delivered.length).toBeGreaterThanOrEqual(1)
    expect(delivered[0].bodyVariables?.delivered).toBe('2')
    expect(delivered[0].bodyVariables?.skipped).toBe('0')
  })

  test('per-recipient ACL: the employee cannot open the private report and is skipped', async () => {
    expect((await executions(scheduleIds.acl)).map((row) => row.status)).toEqual(['completed'])
    expect(readEmails(subjectOf('acl', 'private')).map((email) => email.to)).toEqual(['admin@acme.com'])
    const delivered = await notificationsFor(request, admin, 'reports.schedule_delivered', scheduleIds.acl)
    expect(delivered[0]?.bodyVariables?.delivered).toBe('1')
    expect(delivered[0]?.bodyVariables?.skipped).toBe('1')
    expect(delivered[0]?.bodyVariables?.skippedRecipients).toContain('employee@acme.com')
  })

  test('run as owner reaches an external address; a disabled schedule never runs', async () => {
    expect((await executions(scheduleIds.owner)).map((row) => row.status)).toEqual(['completed'])
    expect(readEmails(subjectOf('owner', 'public')).map((email) => email.to)).toEqual([externalEmail])
    expect(await executions(scheduleIds.off)).toEqual([])
    expect((await scheduleRow(scheduleIds.off)).last_run_at).toBeNull()
  })

  test('alerts in round 1: fire (email + in-app), skip, notify-once fires, changed_by_pct waits for a previous value', async () => {
    expect((await executions(scheduleIds.fire)).map((row) => row.status)).toEqual(['completed'])
    expect(readEmails(subjectOf('fire', 'alert')).map((email) => email.to)).toEqual(['admin@acme.com'])
    const inApp = await notificationsFor(request, admin, 'reports.alert_triggered', reportIds.alert)
    expect(inApp.some((item) => item.bodyVariables?.scheduleName === scheduleNames.fire && item.bodyVariables?.value === '3')).toBe(true)

    expect((await executions(scheduleIds.skip)).map((row) => row.status)).toEqual(['skipped'])
    expect(readEmails(subjectOf('skip', 'alert'))).toEqual([])
    expect(await notificationsFor(request, admin, 'reports.schedule_delivered', scheduleIds.skip)).toEqual([])

    expect((await executions(scheduleIds.once)).map((row) => row.status)).toEqual(['completed'])
    expect(readEmails(subjectOf('once', 'alert'))).toHaveLength(1)

    expect((await executions(scheduleIds.pct)).map((row) => row.status)).toEqual(['skipped'])
    expect(readEmails(subjectOf('pct', 'alert'))).toEqual([])
    const pctState = (await scheduleRow(scheduleIds.pct)).last_condition_value as Record<string, { values: Record<string, number> }>
    expect(pctState[adminId]?.values?.__total).toBe(3)
  })

  test('a deleted alert measure disables the schedule and notifies the owner', async () => {
    const runs = await executions(scheduleIds.deleted)
    expect(runs.map((run) => run.status)).toEqual(['failed'])
    // error_text is encrypted at rest; the execution API returns it decrypted.
    const detail = await apiRequest(request, 'GET', `/api/reports/executions/${runs[0].id}`, { token: admin })
    expect(((await detail.json()) as { error?: string | null }).error).toBe('alert_measure_missing')
    const row = await scheduleRow(scheduleIds.deleted)
    expect(row.enabled).toBe(false)
    expect(row.next_run_at).toBeNull()
    expect(await notificationsFor(request, admin, 'reports.schedule_failed', scheduleIds.deleted)).toHaveLength(1)
  })

  test('a broken report fails and retries after 15 minutes', async () => {
    const runs = await executions(scheduleIds.broken)
    expect(runs.map((run) => run.status)).toEqual(['failed'])
    const row = await scheduleRow(scheduleIds.broken)
    expect(row.enabled).toBe(true)
    expect(row.failure_count).toBe(1)
    const delay = new Date(row.next_run_at!).getTime() - new Date(row.last_run_at!).getTime()
    expect(delay).toBeGreaterThan(14 * 60_000)
    expect(delay).toBeLessThan(16 * 60_000)
    expect(await notificationsFor(request, admin, 'reports.schedule_failed', scheduleIds.broken)).toEqual([])
  })

  test('the next tick runs nothing again: exactly once per occurrence, no catch-up', async () => {
    await tickScheduleRunner(await reportsRowTenantId('reports_schedules', scheduleIds.plain))
    expect(await executions(scheduleIds.plain)).toHaveLength(1)
    expect(readEmails(subjectOf('plain', 'public'))).toHaveLength(2)
    expect(await executions(scheduleIds.fire)).toHaveLength(1)
  })

  test('round 2: notify-once is suppressed, 0% change skips, the broken report backs off 30 minutes', async () => {
    const since = new Date()
    const ids = [scheduleIds.once, scheduleIds.pct, scheduleIds.broken]
    await makeDue(ids)
    await waitForRuns(ids, since)

    expect((await executions(scheduleIds.once)).map((row) => row.status)).toEqual(['completed', 'skipped'])
    expect(readEmails(subjectOf('once', 'alert'))).toHaveLength(1)
    const onceState = (await scheduleRow(scheduleIds.once)).last_condition_value as Record<string, { met: boolean }>
    expect(onceState[adminId]?.met).toBe(true)

    expect((await executions(scheduleIds.pct)).map((row) => row.status)).toEqual(['skipped', 'skipped'])
    expect(readEmails(subjectOf('pct', 'alert'))).toEqual([])

    const broken = await scheduleRow(scheduleIds.broken)
    expect(broken.failure_count).toBe(2)
    expect(broken.enabled).toBe(true)
    const delay = new Date(broken.next_run_at!).getTime() - new Date(broken.last_run_at!).getTime()
    expect(delay).toBeGreaterThan(29 * 60_000)
    expect(delay).toBeLessThan(31 * 60_000)
  })

  test('round 3: changed_by_pct fires after a previous value of 0; the third failure disables the schedule', async () => {
    await withClient(async (client) => {
      await client.query('update reports_schedules set last_condition_value = $2::jsonb where id = $1', [
        scheduleIds.pct,
        JSON.stringify({ [adminId]: { values: { __total: 0 }, met: false, at: new Date().toISOString() } }),
      ])
    })
    const since = new Date()
    const ids = [scheduleIds.pct, scheduleIds.broken]
    await makeDue(ids)
    await waitForRuns(ids, since)

    expect((await executions(scheduleIds.pct)).map((row) => row.status)).toEqual(['skipped', 'skipped', 'completed'])
    expect(readEmails(subjectOf('pct', 'alert'))).toHaveLength(1)

    const broken = await scheduleRow(scheduleIds.broken)
    expect(broken.failure_count).toBe(3)
    expect(broken.enabled).toBe(false)
    expect(broken.next_run_at).toBeNull()
    expect((await executions(scheduleIds.broken)).map((row) => row.status)).toEqual(['failed', 'failed', 'failed'])
    const failed = await notificationsFor(request, admin, 'reports.schedule_failed', scheduleIds.broken)
    expect(failed).toHaveLength(1)
    expect(failed[0].bodyVariables?.scheduleName).toBe(scheduleNames.broken)
  })
})
