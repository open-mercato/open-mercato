import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'customers'],
}

type SettingsResponse = {
  autoCreateEnabled: boolean
  autoCreateExcludedDomains: string[]
  autoCreateMaxAttendees: number
  updatedAt: string | null
}

test.describe('TC-CALSYNC-003 user connections page and org settings UI hydration', () => {
  test('hydrates /backend/profile/calendar-sync and persists org settings via /backend/calendar-sync/settings', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const initialRes = await apiRequest(request, 'GET', '/api/calendar_sync/settings', { token })
    expect(initialRes.status()).toBe(200)
    const initial = (await readJsonSafe<SettingsResponse>(initialRes))!

    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    try {
      await login(page, 'admin')

      // User connections page (Calendar Hub)
      await page.goto('/backend/profile/calendar-sync')
      await expect(page.getByRole('heading', { name: /Calendar Hub/i }).first()).toBeVisible()

      const providersRes = await apiRequest(request, 'GET', '/api/calendar_sync/providers', { token })
      expect(providersRes.status()).toBe(200)
      const providersBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(providersRes)
      expect(Array.isArray(providersBody?.items)).toBe(true)
      expect(JSON.stringify(providersBody)).not.toContain('clientSecret')

      // Org settings page
      await page.goto('/backend/calendar-sync/settings')
      await expect(page.getByRole('heading', { name: /Calendar Sync Settings/i }).first()).toBeVisible()

      // Save settings through the UI and verify round-trip
      const updatedLimit = initial.autoCreateMaxAttendees === 100 ? 99 : initial.autoCreateMaxAttendees + 1
      const limit = page.locator('#calendar-sync-max-attendees')
      await limit.fill(String(updatedLimit))
      const saveBtn = page.getByRole('button', { name: /Save/i }).first()
      await expect(saveBtn).toBeVisible()
      const [saveRes] = await Promise.all([
        page.waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/calendar_sync/settings' && res.request().method() === 'PUT',
        ),
        saveBtn.click(),
      ])
      expect(saveRes.status()).toBe(200)
      await page.reload()
      await expect(limit).toHaveValue(String(updatedLimit))
      expect(pageErrors).toEqual([])
    } finally {
      const latestRes = await apiRequest(request, 'GET', '/api/calendar_sync/settings', { token })
      const latest = await readJsonSafe<SettingsResponse>(latestRes)
      await apiRequest(request, 'PUT', '/api/calendar_sync/settings', {
        token,
        headers: latest?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt } : undefined,
        data: {
          autoCreateEnabled: initial.autoCreateEnabled,
          autoCreateExcludedDomains: initial.autoCreateExcludedDomains,
          autoCreateMaxAttendees: initial.autoCreateMaxAttendees,
        },
      })
    }
  })
})
