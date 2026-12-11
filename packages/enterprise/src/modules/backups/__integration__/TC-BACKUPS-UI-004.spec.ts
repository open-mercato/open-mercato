import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type StatusBody = {
  configured: boolean
  missing: string[]
}

/**
 * TC-BACKUPS-UI-004: unconfigured environment shows missing-env checklist, disables Back up now, and returns 412.
 */
test.describe('TC-BACKUPS-UI-004: unconfigured backups state', () => {
  test('displays setup checklist without secrets, disables Back up now, and rejects run/enable with 412', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'superadmin')
    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token })
    expect(statusRes.status()).toBe(200)
    const status = await readJsonSafe<StatusBody>(statusRes)
    expect(status).toBeTruthy()
    test.skip(
      Boolean(status?.configured),
      'Backups environment is configured on this server; unconfigured-state test requires unset backup env vars',
    )

    expect(status!.missing.length).toBeGreaterThan(0)

    const runRes = await apiRequest(request, 'POST', '/api/backups/runs', { token, data: {} })
    expect(runRes.status()).toBe(412)
    const runBody = await readJsonSafe<{ code?: string; missing?: string[] }>(runRes)
    expect(runBody?.code).toBe('backup_not_configured')
    expect(runBody?.missing?.length).toBeGreaterThan(0)

    const enableScheduleRes = await apiRequest(request, 'PUT', '/api/backups/schedules', {
      token,
      data: {
        schedules: [
          { enabled: true, preset: 'daily', cron: '0 2 * * *', timezone: 'UTC', verifyAfter: false },
        ],
      },
    })
    expect(enableScheduleRes.status()).toBe(412)

    await login(page, 'superadmin')
    await page.goto('/backend/config/backups', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backups-not-configured-banner')).toBeVisible()
    await expect(page.getByTestId('backups-run-now-button')).toBeDisabled()
    for (const key of status!.missing) {
      await expect(page.getByTestId(`backups-missing-${key}`)).toBeVisible()
    }
  })
})
