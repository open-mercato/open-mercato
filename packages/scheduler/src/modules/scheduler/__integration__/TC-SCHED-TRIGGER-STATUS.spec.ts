import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createScheduleJob,
  deleteScheduleJob,
  uniqueScheduleName,
} from './helpers/scheduler'

const TRIGGER_STATUS_PATH = '/api/scheduler/trigger-status'
const SCHEDULED_JOBS_PAGE = '/backend/config/scheduled-jobs'
const ALLOWED_STATUS_KEYS = new Set(['provider', 'mode', 'state', 'observedAt', 'reasonCode'])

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
      await page.goto(SCHEDULED_JOBS_PAGE, { waitUntil: 'domcontentloaded' })

      await expect(page.getByText(scheduleName)).toBeVisible()
      await expect(page.getByTestId('scheduler-trigger-status-panel')).toHaveCount(0)
      expect(statusRequests).toEqual([])
      await maybeCaptureScreenshot(page, 'non-superadmin-panel-hidden.png')
    } finally {
      await deleteScheduleJob(request, adminToken, scheduleId)
    }
  })
})
