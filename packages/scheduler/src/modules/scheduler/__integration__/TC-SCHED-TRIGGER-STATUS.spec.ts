import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createScheduleJob,
  deleteScheduleJob,
  uniqueScheduleName,
} from './helpers/scheduler'

const TRIGGER_STATUS_PATH = '/api/scheduler/trigger-status'
const SCHEDULED_JOBS_PAGE = '/backend/config/scheduled-jobs'
const INCIDENTS_PATH = '/api/scheduler/incidents'
const ALLOWED_STATUS_KEYS = new Set(['provider', 'mode', 'state', 'observedAt', 'reasonCode', 'executionBacklog'])

async function maybeCaptureScreenshot(
  page: import('@playwright/test').Page,
  filename: string,
): Promise<void> {
  const dir = process.env.OM_SCHEDULER_QA_SCREENSHOT_DIR?.trim()
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, filename), fullPage: true })
}

test.describe('TC-SCHED-TRIGGER-STATUS: Scheduler trigger provider status API and UI', () => {
  test('enforces live installation superadmin access and returns a sanitized status contract', async ({ request }) => {
    const unauthRes = await request.get(TRIGGER_STATUS_PATH)
    expect(unauthRes.status()).toBe(401)

    const adminToken = await getAuthToken(request, 'admin')
    const adminRes = await apiRequest(request, 'GET', TRIGGER_STATUS_PATH, { token: adminToken })
    expect(adminRes.status()).toBe(403)

    const employeeToken = await getAuthToken(request, 'employee')
    const employeeRes = await apiRequest(request, 'GET', TRIGGER_STATUS_PATH, { token: employeeToken })
    expect(employeeRes.status()).toBe(403)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const superRes = await apiRequest(request, 'GET', `${TRIGGER_STATUS_PATH}?fresh=1`, {
      token: superadminToken,
    })
    expect(superRes.status()).toBe(200)
    expect(superRes.headers()['cache-control'] ?? '').toContain('no-store')

    const body = (await superRes.json()) as Record<string, unknown>
    for (const key of Object.keys(body)) {
      expect(ALLOWED_STATUS_KEYS.has(key)).toBe(true)
    }
    expect(typeof body.provider).toBe('string')
    expect((body.provider as string).length).toBeGreaterThan(0)
    expect(['default', 'explicit']).toContain(body.mode)
    expect(['healthy', 'degraded', 'unknown']).toContain(body.state)
    expect(body.observedAt === null || typeof body.observedAt === 'string').toBe(true)

    const serialized = JSON.stringify(body)
    expect(serialized).not.toMatch(/redis:\/\/|postgres:\/\/|postgresql:\/\/|password|secret/i)
  })

  test('renders superadmin trigger status states with keyboard refresh and preserves table continuity', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'superadmin')
    const scheduleName = uniqueScheduleName('Trigger Status Smoke')
    let scheduleId: string | null = null
    const consoleErrors: string[] = []
    const pageErrors: string[] = []

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('pageerror', (err) => {
      pageErrors.push(err.message)
    })

    try {
      scheduleId = await createScheduleJob(request, token, {
        name: scheduleName,
        scopeType: 'tenant',
        scheduleType: 'interval',
        scheduleValue: '15m',
      })

      await login(page, 'superadmin')
      const search = new URLSearchParams({ search: scheduleName })
      await page.goto(`${SCHEDULED_JOBS_PAGE}?${search}`, { waitUntil: 'domcontentloaded' })

      const panel = page.getByTestId('scheduler-trigger-status-panel')
      await expect(panel).toBeVisible()
      await expect(panel.getByRole('heading', { name: /Recurring triggers/i })).toBeVisible()
      await expect(panel.getByText(/Provider:/i)).toBeVisible()
      await expect(page.getByText(scheduleName)).toBeVisible()

      const refreshButton = panel.getByRole('button', { name: /Refresh status/i })
      await expect(refreshButton).not.toHaveAttribute('aria-busy', 'true')
      await maybeCaptureScreenshot(page, 'superadmin-healthy-status.png')

      // Keyboard refresh triggers ?fresh=1 and keeps focus stable on the button.
      await refreshButton.focus()
      await expect(refreshButton).toBeFocused()
      const freshResponsePromise = page.waitForResponse((response) =>
        response.url().includes('/api/scheduler/trigger-status?fresh=1'),
      )
      await page.keyboard.press('Enter')
      const freshResponse = await freshResponsePromise
      expect(freshResponse.status()).toBe(200)
      await expect(refreshButton).not.toHaveAttribute('aria-busy', 'true')
      await expect(refreshButton).toBeFocused()

      // Degraded state renders actionable warning alert while keeping DataTable intact.
      await page.route('**/api/scheduler/trigger-status*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            provider: 'open-mercato/postgres',
            mode: 'explicit',
            state: 'degraded',
            observedAt: new Date().toISOString(),
            reasonCode: 'attention_required',
          }),
        })
      })
      await refreshButton.click()
      await expect(panel.getByText('Degraded')).toBeVisible()
      await expect(panel.getByText(/Recurring trigger delivery needs attention/i)).toBeVisible()
      await expect(panel.getByText(/attention_required/i)).toBeVisible()
      await expect(page.getByText(scheduleName)).toBeVisible()
      await maybeCaptureScreenshot(page, 'superadmin-degraded-status.png')

      // 5xx failure falls back to local Unknown state without emptying the schedule list.
      await page.unroute('**/api/scheduler/trigger-status*')
      await page.route('**/api/scheduler/trigger-status*', async (route) => {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Service unavailable' }),
        })
      })
      await refreshButton.click()
      await expect(panel.getByText('Unknown')).toBeVisible()
      await expect(panel.getByText(/Unable to verify recurring trigger status/i)).toBeVisible()
      await expect(page.getByText(scheduleName)).toBeVisible()
      await maybeCaptureScreenshot(page, 'superadmin-unknown-fallback.png')

      // Mobile viewport stacking check (no horizontal overflow on panel).
      await page.unroute('**/api/scheduler/trigger-status*')
      await page.setViewportSize({ width: 390, height: 844 })
      await refreshButton.click()
      await expect(panel).toBeVisible()
      await maybeCaptureScreenshot(page, 'superadmin-mobile-status.png')

      expect(pageErrors).toEqual([])
      const hydrationErrors = consoleErrors.filter((line) => /hydration|did not match/i.test(line))
      expect(hydrationErrors).toEqual([])
    } finally {
      await deleteScheduleJob(request, token, scheduleId)
    }
  })

  test('does not mount the trigger status panel or call the status endpoint for non-superadmin viewers', async ({ page, request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const scheduleName = uniqueScheduleName('Admin Visible Job')
    let scheduleId: string | null = null
    const statusRequests: string[] = []

    page.on('request', (req) => {
      if (req.url().includes(TRIGGER_STATUS_PATH)) {
        statusRequests.push(req.url())
      }
    })

    try {
      scheduleId = await createScheduleJob(request, adminToken, {
        name: scheduleName,
        scheduleType: 'interval',
        scheduleValue: '30m',
      })

      await login(page, 'admin')
      const search = new URLSearchParams({ search: scheduleName })
      await page.goto(`${SCHEDULED_JOBS_PAGE}?${search}`, { waitUntil: 'domcontentloaded' })

      await expect(page.getByText(scheduleName)).toBeVisible()
      await expect(page.getByTestId('scheduler-trigger-status-panel')).toHaveCount(0)
      expect(statusRequests).toEqual([])
      await maybeCaptureScreenshot(page, 'non-superadmin-panel-hidden.png')
    } finally {
      await deleteScheduleJob(request, adminToken, scheduleId)
    }
  })

  test('shows a worker backlog independently of clock health and resolves only visible incidents', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const scheduleName = uniqueScheduleName('Scheduler incident QA')
    const incidentId = randomUUID()
    const foreignId = randomUUID()
    const scheduleId = await createScheduleJob(request, token, {
      name: scheduleName, scopeType: 'tenant', scheduleType: 'interval', scheduleValue: '30m',
    })
    try {
      await withClient((client) => client.query(
        `insert into scheduled_job_occurrences (
           id, scheduled_job_id, tenant_id, scope_type, trigger_revision, scheduled_at,
           delivery_state, execution_state, attempt_count, attention_reason
         )
         select $1::uuid, id, tenant_id, 'tenant', trigger_revision, now(),
           'failed', 'attention_required', 5, 'publish_attempts_exhausted'
         from scheduled_jobs where id = $2
         union all
         select $3::uuid, id, $4::uuid, 'tenant', trigger_revision, now() + interval '1 second',
           'failed', 'attention_required', 5, 'publish_attempts_exhausted'
         from scheduled_jobs where id = $2`,
        [incidentId, scheduleId, foreignId, randomUUID()],
      ))
      expect((await apiRequest(request, 'PUT', INCIDENTS_PATH, { token, data: '{"id":' })).status()).toBe(400)
      const requestBody = { id: incidentId, outcome: 'confirmed_no_effect' }
      expect((await apiRequest(request, 'GET', INCIDENTS_PATH, { token: adminToken })).status()).toBe(403)
      expect((await apiRequest(request, 'PUT', INCIDENTS_PATH, { token: adminToken, data: requestBody })).status()).toBe(403)
      expect((await apiRequest(request, 'PUT', INCIDENTS_PATH, {
        token, data: { ...requestBody, id: foreignId },
      })).status()).toBe(404)

      await login(page, 'superadmin')
      await page.route('**/api/scheduler/trigger-status*', async (route) => {
        await route.fulfill({ json: {
          provider: 'open-mercato/postgres',
          mode: 'explicit',
          state: 'healthy',
          observedAt: new Date().toISOString(),
          executionBacklog: { count: 1, oldestAgeMs: 65_000, stalled: true },
        } })
      })
      await page.goto(SCHEDULED_JOBS_PAGE, { waitUntil: 'domcontentloaded' })
      const panel = page.getByTestId('scheduler-trigger-status-panel')
      await expect(panel.getByText('Healthy', { exact: true })).toBeVisible()
      await expect(panel.getByText('Scheduler execution backlog is stalled')).toBeVisible()
      await expect(panel.getByText('Oldest wait: 65 s')).toBeVisible()
      await panel.getByRole('button', { name: 'Review scheduler incidents' }).click()
      const incident = panel.getByRole('listitem').filter({ hasText: incidentId })
      await expect(incident.getByText('Publish attempts exhausted')).toBeVisible()
      await expect(incident.getByText(/Failed · 5 publish attempts/)).toBeVisible()
      await expect(incident.getByText(new RegExp(`occ-${incidentId}`))).toBeVisible()
      await expect(panel.getByText(new RegExp(foreignId))).toHaveCount(0)
      await maybeCaptureScreenshot(page, 'postgres-incident-backlog.png')

      await incident.getByRole('button').click()
      await page.getByRole('menuitem', { name: 'Confirmed no effect' }).click()
      const resolution = page.waitForResponse((response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === INCIDENTS_PATH,
      )
      await page.getByRole('button', { name: 'Resolve incident' }).click()
      const accepted = await resolution
      expect(accepted.status()).toBe(200)
      expect(await accepted.json()).toMatchObject({ ok: true, changed: true })
      const version = await accepted.request().headerValue(OPTIMISTIC_LOCK_HEADER_NAME)
      if (!version) throw new Error('[internal] Missing incident version header')
      await expect(incident).toHaveCount(0)
      const readAudit = () => withClient((client) => client.query(
        'select execution_state, resolution_outcome, resolved_by_user_id, resolved_at, updated_at from scheduled_job_occurrences where id = $1',
        [incidentId],
      ))
      const original = await readAudit()
      const updatedAt = original.rows[0]?.updated_at
      if (!(updatedAt instanceof Date)) throw new Error('[internal] Missing resolution timestamp')
      const stale = await apiRequest(request, 'PUT', INCIDENTS_PATH, {
        token, data: { ...requestBody, outcome: 'confirmed_completed' },
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version },
      })
      expect(stale.status()).toBe(409)
      expect(await stale.json()).toMatchObject({
        code: OPTIMISTIC_LOCK_CONFLICT_CODE, expectedUpdatedAt: version,
        currentUpdatedAt: updatedAt.toISOString(),
      })
      const repeated = await apiRequest(request, 'PUT', INCIDENTS_PATH, {
        token, data: { ...requestBody, outcome: 'confirmed_completed' },
      })
      expect(repeated.status()).toBe(200)
      expect(await repeated.json()).toMatchObject({ ok: true, changed: false })
      const audit = await readAudit()
      expect(audit.rows).toEqual(original.rows)
      expect(audit.rows[0]).toMatchObject({
        execution_state: 'attention_required', resolution_outcome: 'confirmed_no_effect', resolved_by_user_id: expect.any(String),
      })
      await maybeCaptureScreenshot(page, 'postgres-incident-resolved.png')
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
      await page.setViewportSize({ width: 390, height: 844 })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(panel.getByText('Wstrzymano wykonywanie zadań z kolejki harmonogramu')).toBeVisible()
      await panel.getByRole('button', { name: 'Sprawdź incydenty harmonogramu' }).click()
      await expect(panel.getByText('Brak otwartych incydentów w tym zakresie.')).toBeVisible()
      expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
      await maybeCaptureScreenshot(page, 'postgres-incidents-polish-mobile.png')
    } finally {
      await withClient((client) => client.query('delete from scheduled_job_occurrences where id in ($1, $2)', [incidentId, foreignId]))
      await deleteScheduleJob(request, token, scheduleId)
    }
  })

  test('recovers from an incidents load failure and surfaces an optimistic-lock conflict without overwriting', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const scheduleName = uniqueScheduleName('Scheduler incident conflict QA')
    const incidentId = randomUUID()
    const scheduleId = await createScheduleJob(request, token, {
      name: scheduleName, scopeType: 'tenant', scheduleType: 'interval', scheduleValue: '30m',
    })
    let incidentGetCount = 0

    try {
      await withClient((client) => client.query(
        `insert into scheduled_job_occurrences (
           id, scheduled_job_id, tenant_id, scope_type, trigger_revision, scheduled_at,
           delivery_state, execution_state, attempt_count, attention_reason
         )
         select $1::uuid, id, tenant_id, 'tenant', trigger_revision, now(),
           'accepted', 'attention_required', 1, 'publish_confirmation_unknown'
         from scheduled_jobs where id = $2`,
        [incidentId, scheduleId],
      ))

      await login(page, 'superadmin')
      await page.route('**/api/scheduler/trigger-status*', async (route) => {
        await route.fulfill({ json: {
          provider: 'open-mercato/postgres',
          mode: 'explicit',
          state: 'degraded',
          observedAt: new Date().toISOString(),
          reasonCode: 'attention_required',
        } })
      })
      await page.route('**/api/scheduler/incidents*', async (route) => {
        if (route.request().method() === 'GET' && incidentGetCount === 0) {
          incidentGetCount += 1
          await route.fulfill({ status: 500, json: { error: 'Temporary incidents read error' } })
          return
        }
        if (route.request().method() === 'GET') incidentGetCount += 1
        await route.continue()
      })

      await page.goto(SCHEDULED_JOBS_PAGE, { waitUntil: 'domcontentloaded' })
      const panel = page.getByTestId('scheduler-trigger-status-panel')
      await panel.getByRole('button', { name: 'Review scheduler incidents' }).click()
      await expect(panel.getByText('Unable to load scheduler incidents')).toBeVisible()
      await maybeCaptureScreenshot(page, 'postgres-incidents-load-error.png')

      await panel.getByRole('button', { name: 'Retry', exact: true }).click()
      const incident = panel.getByRole('listitem').filter({ hasText: incidentId })
      await expect(incident.getByText('Queue acceptance could not be confirmed')).toBeVisible()

      // A second operator resolves the incident concurrently while this UI holds the stale updatedAt.
      const concurrentRes = await apiRequest(request, 'PUT', INCIDENTS_PATH, {
        token,
        data: { id: incidentId, outcome: 'confirmed_completed' },
      })
      expect(concurrentRes.status()).toBe(200)
      expect(await concurrentRes.json()).toMatchObject({ ok: true, changed: true })

      // Stale UI attempt submits the old updatedAt header -> 409 -> conflict banner -> Refresh clears row.
      await incident.getByRole('button').click()
      await page.getByRole('menuitem', { name: 'Confirmed no effect' }).click()
      const staleResponse = page.waitForResponse((response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === INCIDENTS_PATH,
      )
      await page.getByRole('button', { name: 'Resolve incident' }).click()
      expect((await staleResponse).status()).toBe(409)

      const conflictBanner = page.getByTestId('record-conflict-banner')
      await expect(conflictBanner).toBeVisible()
      await maybeCaptureScreenshot(page, 'postgres-incident-stale-conflict.png')

      await conflictBanner.getByRole('button', { name: 'Refresh' }).click()
      await expect(incident).toHaveCount(0)

      // Confirm PostgreSQL retained the first operator's resolution and did not overwrite it.
      const audit = await withClient((client) => client.query(
        'select resolution_outcome, resolved_by_user_id from scheduled_job_occurrences where id = $1',
        [incidentId],
      ))
      expect(audit.rows[0]).toMatchObject({
        resolution_outcome: 'confirmed_completed',
        resolved_by_user_id: expect.any(String),
      })
    } finally {
      await withClient((client) => client.query('delete from scheduled_job_occurrences where id = $1', [incidentId]))
      await deleteScheduleJob(request, token, scheduleId)
    }
  })
})
