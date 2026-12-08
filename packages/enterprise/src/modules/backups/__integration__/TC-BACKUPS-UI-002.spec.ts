import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-BACKUPS-UI-002: admin without backups.* features gets 403 from API and sees no Backups menu entry.
 */
test.describe('TC-BACKUPS-UI-002: backups is superadmin-only by default', () => {
  test('admin gets 403 from all backups API endpoints and sees no Settings > System > Backups link', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')

    const statusRes = await apiRequest(request, 'GET', '/api/backups/status', { token: adminToken })
    expect(statusRes.status()).toBe(403)

    const runsRes = await apiRequest(request, 'GET', '/api/backups/runs', { token: adminToken })
    expect(runsRes.status()).toBe(403)

    const createRes = await apiRequest(request, 'POST', '/api/backups/runs', {
      token: adminToken,
      data: {},
    })
    expect(createRes.status()).toBe(403)

    const runPath = `/api/backups/runs/${randomUUID()}`
    for (const [method, path] of [
      ['GET', runPath],
      ['GET', `${runPath}/manifest`],
      ['POST', `${runPath}/verify`],
      ['POST', `${runPath}/resume`],
      ['DELETE', runPath],
    ]) {
      const response = await apiRequest(request, method, path, { token: adminToken })
      expect(response.status()).toBe(403)
    }

    const schedulesRes = await apiRequest(request, 'GET', '/api/backups/schedules', { token: adminToken })
    expect(schedulesRes.status()).toBe(403)

    const putScheduleRes = await apiRequest(request, 'PUT', '/api/backups/schedules', {
      token: adminToken,
      data: {
        schedules: [
          { enabled: false, preset: 'daily', cron: '0 2 * * *', timezone: 'UTC', verifyAfter: false },
        ],
      },
    })
    expect(putScheduleRes.status()).toBe(403)

    await login(page, 'admin')
    await page.goto('/backend/settings', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
    await expect(page.locator('a[href="/backend/config/backups"]')).toHaveCount(0)
  })
})
