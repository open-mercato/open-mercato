import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createScheduleJob,
  deleteScheduleJob,
  uniqueScheduleName,
} from './helpers/scheduler'

const SCHEDULED_JOBS_PAGE = '/backend/config/scheduled-jobs'

async function maybeCaptureScreenshot(
  page: import('@playwright/test').Page,
  filename: string,
): Promise<void> {
  const dir = process.env.OM_SCHEDULER_QA_SCREENSHOT_DIR?.trim()
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, filename), fullPage: true })
}

type ExecutionsResponse = {
  items?: Array<{
    id?: string
    scheduleId?: string
    status?: string
    outcome?: string | null
    reasonCode?: string | null
    triggerType?: string
    queueName?: string
  }>
  total?: number
  page?: number
  pageSize?: number
  error?: string
}

test.describe('TC-SCHED-EXECUTIONS-TRANSPORT: Scheduler executions DTO and staff SSE bridge', () => {
  test('serves scoped scheduler execution history DTO and clean queue-job inspection without 500s', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const unrelatedScheduleId = randomUUID()
    let scheduleId: string | null = null

    try {
      scheduleId = await createScheduleJob(request, token, {
        name: uniqueScheduleName('Execution History DTO'),
        scopeType: 'tenant',
        scheduleType: 'interval',
        scheduleValue: '30m',
      })

      const unauthExec = await request.get(`/api/scheduler/jobs/${scheduleId}/executions`)
      expect(unauthExec.status()).toBe(401)

      const execRes = await apiRequest(request, 'GET', `/api/scheduler/jobs/${scheduleId}/executions?view=durable&page=1&pageSize=10`, {
        token,
      })
      expect(process.env.QUEUE_STRATEGY === 'async' ? [200] : [200, 400]).toContain(execRes.status())
      const execBody = await readJsonSafe<ExecutionsResponse>(execRes)
      expect(Array.isArray(execBody?.items)).toBe(true)
      if (execRes.status() === 200) {
        expect(typeof execBody?.total).toBe('number')
        expect(execBody?.page).toBe(1)
        expect(execBody?.pageSize).toBe(10)

        await withClient((client) => client.query(
          `insert into scheduled_job_executions (
             scheduled_job_id, run_id, tenant_id, organization_id, scope_type, queue_job_id,
             trigger_source, started_at, finished_at, attempts_made, outcome, write_token
           )
           select case when series.slot <= 10 then schedule.id else $1::uuid end,
             'queue:qa-history-' || series.slot, schedule.tenant_id, schedule.organization_id,
             schedule.scope_type, 'qa-history-' || series.slot, 'scheduled',
             now() - series.slot * interval '1 minute', case when series.slot <> 1 then now() end, 1,
             case when series.slot = 1 then null
                  when series.slot < 11 and series.slot % 2 = 0 then 'dispatched' else 'failed' end,
             gen_random_uuid()
           from scheduled_jobs as schedule cross join generate_series(0, 110) as series(slot)
           where schedule.id = $2`,
          [unrelatedScheduleId, scheduleId],
        ))
        for (const page of [1, 2]) {
          const response = await apiRequest(request, 'GET', `/api/scheduler/jobs/${scheduleId}/executions?view=durable&page=${page}&pageSize=10`, { token })
          expect(response.status()).toBe(200)
          const history = await readJsonSafe<ExecutionsResponse>(response)
          expect(history?.total).toBe(11)
          expect(history?.items?.map((row) => row.id)).toEqual(page === 1
            ? Array.from({ length: 10 }, (_, index) => `qa-history-${index}`)
            : ['qa-history-10'])
          if (page === 1) {
            expect(history?.items?.find((row) => row.id === 'qa-history-1')).toMatchObject({
              outcome: 'attention_required', reasonCode: 'execution_result_unknown',
            })
          }
        }
      } else {
        expect(typeof execBody?.error).toBe('string')
      }

      const queueJobRes = await apiRequest(
        request,
        'GET',
        '/api/scheduler/queue-jobs/nonexistent-job-id?queue=scheduler-execution',
        { token },
      )
      expect([400, 404]).toContain(queueJobRes.status())
    } finally {
      if (scheduleId) await withClient((client) => client.query(
        'delete from scheduled_job_executions where scheduled_job_id in ($1, $2)',
        [scheduleId, unrelatedScheduleId],
      ))
      await deleteScheduleJob(request, token, scheduleId)
    }
  })

  test('establishes the live event bridge on the scheduled jobs page', async ({ page, request }) => {
    test.setTimeout(120_000)

    const token = await getAuthToken(request, 'superadmin')
    let scheduleId: string | null = null
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    try {
      const scheduleName = uniqueScheduleName('SSE Bridge Scheduled Job')
      scheduleId = await createScheduleJob(request, token, {
        name: scheduleName,
        scopeType: 'tenant',
        scheduleType: 'interval',
        scheduleValue: '30m',
      })

      await login(page, 'superadmin')
      await page.goto(`${SCHEDULED_JOBS_PAGE}/${scheduleId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(scheduleName)).toBeVisible()
      await expect
        .poll(async () => page.evaluate(() => Boolean((window as { __omEventBridgeReady?: boolean }).__omEventBridgeReady)), {
          timeout: 15_000,
        })
        .toBe(true)
      await maybeCaptureScreenshot(page, 'schedule-detail-sse-ready.png')
      expect(pageErrors).toEqual([])
    } finally {
      await deleteScheduleJob(request, token, scheduleId)
    }
  })
})

test('shows a history read error, retries the same page, and loads older runs', async ({ page, request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const scheduleId = await createScheduleJob(request, token, {
    name: uniqueScheduleName('Execution History Paging'),
    scopeType: 'tenant',
    scheduleType: 'interval',
    scheduleValue: '30m',
  })
  const now = new Date().toISOString()
  const latest = Array.from({ length: 10 }, (_, index) => {
    if (index === 1) {
      return {
        id: 'recent-1',
        startedAt: now,
        finishedAt: null,
        triggerType: 'scheduled',
        status: 'failed',
        outcome: 'attention_required',
        reasonCode: 'execution_result_unknown',
        errorMessage: 'execution_result_unknown',
      }
    }
    if (index === 2) {
      return {
        id: 'recent-2',
        startedAt: now,
        finishedAt: now,
        triggerType: 'scheduled',
        status: 'completed',
        outcome: 'skipped',
        reasonCode: null,
        errorMessage: null,
      }
    }
    return {
      id: `recent-${index}`,
      startedAt: now,
      finishedAt: now,
      triggerType: 'scheduled',
      status: 'completed',
      outcome: 'dispatched',
      reasonCode: null,
      errorMessage: null,
    }
  })
  const older = {
    id: 'older',
    startedAt: now,
    finishedAt: now,
    triggerType: 'manual',
    status: 'failed',
    outcome: 'failed',
    reasonCode: null,
    errorMessage: 'Target queue timed out',
  }
  const requests: string[] = []
  const firstRead = Promise.withResolvers<void>()

  try {
    await login(page, 'superadmin')
    await page.route(`**/api/scheduler/jobs/${scheduleId}/executions?**`, async (route) => {
      const pageNumber = new URL(route.request().url()).searchParams.get('page') ?? ''
      requests.push(pageNumber)
      if (requests.length === 1) {
        await firstRead.promise
        await route.fulfill({ status: 500, json: { error: 'History read unavailable' } })
      } else {
        await route.fulfill({
          json: { page: Number(pageNumber), pageSize: 10, total: 11, items: pageNumber === '1' ? latest : [older] },
        })
      }
    })
    await page.goto(`${SCHEDULED_JOBS_PAGE}/${scheduleId}`, { waitUntil: 'domcontentloaded' })

    const history = page.getByText('Recent Executions', { exact: true })
    await expect(history).toBeVisible()
    await expect(page.getByText('Loading execution history…')).toBeVisible()
    firstRead.resolve()
    await expect(page.getByRole('alert').filter({ hasText: 'Failed to fetch execution history' })).toBeVisible()
    await expect(page.getByText('No executions yet')).toHaveCount(0)
    await maybeCaptureScreenshot(page, 'schedule-history-retry.png')
    await page.getByRole('button', { name: 'Retry history' }).click()
    await expect(page.getByText('Dispatched', { exact: true })).toHaveCount(8)
    await expect(page.getByText('Needs attention', { exact: true })).toHaveCount(1)
    await expect(page.getByText('Skipped', { exact: true })).toHaveCount(1)

    // Verify ExecutionDetailsDialog shows distinct outcome messages and translated reason codes.
    const viewDetailsButtons = page.getByRole('button', { name: 'View Details' })
    await viewDetailsButtons.nth(0).click()
    const detailsDialog = page.getByRole('dialog')
    await expect(detailsDialog).toBeVisible()
    await expect(detailsDialog.getByText('The target job was queued. Its completion is tracked by the target queue.')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(detailsDialog).toHaveCount(0)

    await viewDetailsButtons.nth(1).click()
    await expect(detailsDialog).toBeVisible()
    await expect(detailsDialog.getByText('Execution outcome could not be confirmed')).toBeVisible()
    await maybeCaptureScreenshot(page, 'schedule-execution-details-attention.png')
    await page.keyboard.press('Escape')
    await expect(detailsDialog).toHaveCount(0)

    await viewDetailsButtons.nth(2).click()
    await expect(detailsDialog).toBeVisible()
    await expect(detailsDialog.getByText('This execution was skipped.')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(detailsDialog).toHaveCount(0)

    await page.getByRole('button', { name: 'Next page' }).click()
    await expect(page.getByRole('cell', { name: 'Manual', exact: true })).toBeVisible()
    await expect(page.getByText('Dispatched', { exact: true })).toHaveCount(0)
    await maybeCaptureScreenshot(page, 'schedule-history-older-runs.png')
    expect(requests).toEqual(['1', '1', '2'])

    await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByText('Ostatnie wykonania', { exact: true })).toBeVisible()
    await maybeCaptureScreenshot(page, 'schedule-history-polish.png')
  } finally {
    firstRead.resolve()
    await deleteScheduleJob(request, token, scheduleId)
  }
})
