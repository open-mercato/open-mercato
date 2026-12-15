import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type SchedulesBody = {
  schedulerAvailable: boolean
  schedules: Array<{
    id: string
    enabled: boolean
    preset: 'daily' | 'twice_daily' | 'weekly' | 'custom'
    cron: string
    timezone: 'UTC'
    verifyAfter: boolean
    nextRunAt: string | null
  }>
}

/**
 * TC-BACKUPS-UI-003: superadmin saves a backup schedule and sees the updated cron and next-run preview persist.
 */
test.describe('TC-BACKUPS-UI-003: backup schedule save and next-run preview', () => {
  test('saves schedule changes via UI, rejects sub-hour cron via API, and persists across reload', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'superadmin')
    const initialRes = await apiRequest(request, 'GET', '/api/backups/schedules', { token })
    expect(initialRes.status()).toBe(200)
    const initial = await readJsonSafe<SchedulesBody>(initialRes)
    expect(initial).toBeTruthy()
    test.skip(!initial!.schedulerAvailable, 'Scheduler module is not available in this test environment')

    // Reject sub-hour cron (< 1h interval)
    const invalidRes = await apiRequest(request, 'PUT', '/api/backups/schedules', {
      token,
      data: {
        schedules: [
          {
            id: initial!.schedules[0]?.id,
            enabled: false,
            preset: 'custom',
            cron: '*/15 * * * *',
            timezone: 'UTC',
            verifyAfter: false,
          },
        ],
      },
    })
    expect(invalidRes.status()).toBe(400)
    const invalidBody = await readJsonSafe<{ code?: string }>(invalidRes)
    expect(invalidBody?.code).toBe('cron_interval_too_short')

    try {
      await login(page, 'superadmin')
      await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-schedule-card')).toBeVisible()

      // Update time (UTC) to 03:30 and save
      const timeInput = page.getByTestId('backups-schedule-card').locator('input[placeholder="02:00"]')
      await expect(timeInput).toBeVisible()
      await timeInput.fill('03:30')

      await expect(page.getByTestId('backups-schedule-preview')).toContainText('cron 30 3 * * *')

      const putPromise = page.waitForResponse(
        (res) => res.url().includes('/api/backups/schedules') && res.request().method() === 'PUT',
      )
      await page.getByTestId('backups-schedule-card').getByRole('button', { name: /save schedule/i }).click()
      const putRes = await putPromise
      expect(putRes.status()).toBe(200)

      // Reload and confirm persisted cron
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backups-schedule-preview')).toContainText('cron 30 3 * * *')
    } finally {
      if (initial?.schedules?.length) {
        await apiRequest(request, 'PUT', '/api/backups/schedules', {
          token,
          data: {
            schedules: initial.schedules.map((s) => ({
              id: s.id,
              enabled: s.enabled,
              preset: s.preset,
              cron: s.cron,
              timezone: 'UTC',
              verifyAfter: s.verifyAfter,
            })),
          },
        }).catch(() => undefined)
      }
    }
  })
})
