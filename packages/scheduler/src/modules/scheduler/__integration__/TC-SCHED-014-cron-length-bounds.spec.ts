import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  SCHEDULER_JOBS_PATH,
  SCHEDULER_TEST_COMMAND,
  createScheduleJob,
  deleteScheduleJob,
  getScheduleJobById,
  uniqueScheduleName,
} from './helpers/scheduler'

/**
 * TC-SCHED-014: Oversized and repeated-list cron expressions are rejected fast
 * with 400 before invoking `cron-parser`, preventing event-loop blocking across
 * tenants (#13917, GHSA-r9w7-75q6-r884).
 */
test.describe('TC-SCHED-014: scheduler cron expression length and complexity bounds', () => {
  test('accepts a valid complex 5-field cron expression on create', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    let scheduleId: string | null = null

    try {
      scheduleId = await createScheduleJob(request, token, {
        name: uniqueScheduleName('Valid Complex Cron'),
        scheduleType: 'cron',
        scheduleValue: '0,15,30,45 9-17 * * 1-5',
      })

      const stored = await getScheduleJobById(request, token, scheduleId)
      expect(stored).not.toBeNull()
      expect(stored!.scheduleType).toBe('cron')
      expect(stored!.scheduleValue).toBe('0,15,30,45 9-17 * * 1-5')
    } finally {
      await deleteScheduleJob(request, token, scheduleId)
    }
  })

  test('rejects a 10 KB repeated-list cron expression on create with 400 and no stall', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const oversizedCron = `${'*,'.repeat(5000)}* * * * *`

    const startedAt = Date.now()
    const [createResponse, listResponse] = await Promise.all([
      apiRequest(request, 'POST', SCHEDULER_JOBS_PATH, {
        token,
        data: {
          name: uniqueScheduleName('Oversized Cron 10KB'),
          scopeType: 'organization',
          scheduleType: 'cron',
          scheduleValue: oversizedCron,
          timezone: 'UTC',
          targetType: 'command',
          targetCommand: SCHEDULER_TEST_COMMAND,
          isEnabled: true,
        },
      }),
      apiRequest(request, 'GET', `${SCHEDULER_JOBS_PATH}?page=1&pageSize=1`, { token }),
    ])
    const elapsedMs = Date.now() - startedAt

    expect(createResponse.status(), '10 KB cron expression must be rejected with 400').toBe(400)
    expect(listResponse.status(), 'concurrent list request must succeed without stalling').toBe(200)
    expect(elapsedMs, 'rejection should complete without event-loop stall').toBeLessThan(5_000)

    const body = await readJsonSafe<{ error?: string; details?: Array<{ path?: Array<string | number> }> }>(
      createResponse,
    )
    const issuePaths = (body?.details ?? []).map((issue) => (issue.path ?? []).join('.'))
    expect(issuePaths).toContain('scheduleValue')
  })

  test('rejects a short cron expression exceeding the per-field list-item limit on create with 400', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const repeatedListCron = `${'*,'.repeat(60)}* * * * *`

    const response = await apiRequest(request, 'POST', SCHEDULER_JOBS_PATH, {
      token,
      data: {
        name: uniqueScheduleName('Over List Limit Cron'),
        scopeType: 'organization',
        scheduleType: 'cron',
        scheduleValue: repeatedListCron,
        timezone: 'UTC',
        targetType: 'command',
        targetCommand: SCHEDULER_TEST_COMMAND,
        isEnabled: true,
      },
    })

    expect(response.status(), '61-item list cron expression must be rejected with 400').toBe(400)
    const body = await readJsonSafe<{ error?: string; details?: Array<{ path?: Array<string | number> }> }>(response)
    const issuePaths = (body?.details ?? []).map((issue) => (issue.path ?? []).join('.'))
    expect(issuePaths).toContain('scheduleValue')
  })

  test('rejects oversized and over-limit cron expressions on update and preserves stored schedule', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    let scheduleId: string | null = null

    try {
      scheduleId = await createScheduleJob(request, token, {
        name: uniqueScheduleName('Update Cron Bounds'),
        scheduleType: 'cron',
        scheduleValue: '0 0 * * *',
      })

      const payloads = [`${'*,'.repeat(5000)}* * * * *`, `${'*,'.repeat(60)}* * * * *`]
      for (const badCron of payloads) {
        const response = await apiRequest(request, 'PUT', SCHEDULER_JOBS_PATH, {
          token,
          data: {
            id: scheduleId,
            scheduleType: 'cron',
            scheduleValue: badCron,
          },
        })

        expect(response.status(), 'invalid bounded cron update must be rejected with 400').toBe(400)
        const body = await readJsonSafe<{ error?: string; details?: Array<{ path?: Array<string | number> }> }>(
          response,
        )
        const issuePaths = (body?.details ?? []).map((issue) => (issue.path ?? []).join('.'))
        expect(issuePaths).toContain('scheduleValue')
      }

      const unchanged = await getScheduleJobById(request, token, scheduleId)
      expect(unchanged).not.toBeNull()
      expect(unchanged!.scheduleValue).toBe('0 0 * * *')
    } finally {
      await deleteScheduleJob(request, token, scheduleId)
    }
  })
})
