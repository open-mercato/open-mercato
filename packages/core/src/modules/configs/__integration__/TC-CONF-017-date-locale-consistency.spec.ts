import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { restoreDateLocaleSettingsAfterEach } from '@open-mercato/core/helpers/integration/dateLocaleFixtures'

const SETTINGS_PATH = '/api/configs/date-locale'
const PROFILE_PATH = '/api/auth/profile'

/**
 * TC-CONF-017: Date & time settings and profile time zone consistency (#9626)
 * Covers:
 * - Settings > Date & time hint clarifies no deployment default even when a tenant zone is set
 * - Settings > Date & time format option samples follow the configured formatting locale
 * - Zone search matches spaces in place of underscores on both Settings and Profile pages
 * - Cmd/Ctrl+Enter submits both Settings > Date & time and Profile > Time zone
 */
test.describe('TC-CONF-017: Date & time settings and profile time zone consistency', () => {
  test.describe.configure({ mode: 'serial' })
  restoreDateLocaleSettingsAfterEach()

  test('Settings > Date & time covers hint, locale samples, space search, and Ctrl+Enter save', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const originalResponse = await apiRequest(request, 'GET', SETTINGS_PATH, { token })
    expect(originalResponse.status()).toBe(200)
    const original = (await originalResponse.json()) as {
      settings: Record<string, unknown>
      envDefaults?: { timeZone?: string | null }
    }

    try {
      const saved = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token,
        data: { ...original.settings, timeZone: 'Europe/Warsaw', locale: 'pl-PL' },
      })
      expect(saved.status()).toBe(200)

      await login(page, 'admin')
      await page.goto('/backend/config/date-locale')

      if (!original.envDefaults?.timeZone) {
        await expect(page.getByText(/no deployment default/)).toBeVisible()
      }
      await expect(page.getByText(/nothing configured/)).toHaveCount(0)

      const dateFormatTrigger = page.getByRole('combobox', { name: /Date format/ })
      await dateFormatTrigger.click()
      await expect(page.getByRole('option', { name: /31 gru 2026/ }).first()).toBeVisible()
      await page.keyboard.press('Escape')

      const tzInput = page.getByRole('combobox', { name: 'Time zone' })
      await tzInput.click()
      await tzInput.fill('New York')
      await expect(page.getByRole('option', { name: 'America/New_York' })).toBeVisible()
      await page.getByRole('option', { name: 'America/New_York' }).click()

      const putPromise = page.waitForResponse(
        (response) => response.url().includes(SETTINGS_PATH) && response.request().method() === 'PUT',
      )
      await tzInput.press('Control+Enter')
      const putResponse = await putPromise
      expect(putResponse.status()).toBe(200)
      expect((await putResponse.json()).settings.timeZone).toBe('America/New_York')
    } finally {
      const restored = await apiRequest(request, 'PUT', SETTINGS_PATH, { token, data: original.settings })
      expect(restored.status()).toBe(200)
    }
  })

  test('Profile > Time zone covers space search and Ctrl+Enter save', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const originalProfileResponse = await apiRequest(request, 'GET', PROFILE_PATH, { token })
    expect(originalProfileResponse.status()).toBe(200)
    const originalProfile = (await originalProfileResponse.json()) as {
      timezone?: string | null
    }

    try {
      await login(page, 'admin')
      await page.goto('/backend/profile/time-zone')

      const tzInput = page.getByRole('combobox', { name: 'Time zone' })
      await tzInput.click()
      await tzInput.fill('New York')
      await expect(page.getByRole('option', { name: 'America/New_York' })).toBeVisible()
      await tzInput.fill('America/New York')

      const putPromise = page.waitForResponse(
        (response) => response.url().includes(PROFILE_PATH) && response.request().method() === 'PUT',
      )
      await tzInput.press('Control+Enter')
      const putResponse = await putPromise
      expect(putResponse.status()).toBe(200)
      expect((await putResponse.json()).timezone).toBe('America/New_York')
    } finally {
      const restoredProfile = await apiRequest(request, 'PUT', PROFILE_PATH, {
        token,
        data: { timezone: originalProfile.timezone ?? null },
      })
      expect(restoredProfile.status()).toBe(200)
    }
  })
})
