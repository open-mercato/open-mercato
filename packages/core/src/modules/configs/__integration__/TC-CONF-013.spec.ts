import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { restoreDateLocaleSettingsAfterEach } from '@open-mercato/core/helpers/integration/dateLocaleFixtures'

/**
 * TC-CONF-013: Date & time settings page
 * Source: `.ai/specs/2026-05-18-date-locale-settings.md` (Phase 4)
 *
 * The Settings > System > Date & time page loads, previews a chosen preset, saves it,
 * and the saved pattern is what the API reports. Restores the original settings.
 */
const PATH = '/api/configs/date-locale'

test.describe('TC-CONF-013: Date & time settings page', () => {
  // These tests change tenant-wide date settings; keep them from overlapping anything else that
  // renders dates if the suite's single worker is ever raised.
  test.describe.configure({ mode: 'serial' })
  restoreDateLocaleSettingsAfterEach()

  test('previews and saves a date format preset', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const originalResponse = await apiRequest(request, 'GET', PATH, { token })
    const original = (await originalResponse.json()) as { settings: Record<string, unknown> }

    try {
      await apiRequest(request, 'PUT', PATH, { token, data: { timeZone: 'UTC' } })
      await login(page, 'admin')
      await page.goto('/backend/config/date-locale')

      const preview = page.getByTestId('date-locale-preview')
      await expect(preview).toBeVisible()

      // CrudForm wraps each field in `[data-crud-field-id]`; its select trigger has no label link.
      await page.locator('[data-crud-field-id="dateFormatMode"]').getByRole('combobox').first().click()
      await page.getByRole('option', { name: /^yyyy-MM-dd/ }).click()
      await expect(preview).toContainText('2026-12-31')

      // CrudForm renders the save action in both its header and its footer.
      await page.getByRole('button', { name: 'Save settings' }).first().click()
      await expect(page.getByText('Date and time settings saved.')).toBeVisible()

      const saved = await apiRequest(request, 'GET', PATH, { token })
      const body = (await saved.json()) as { settings: { dateFormat: string | null } }
      expect(body.settings.dateFormat).toBe('yyyy-MM-dd')
    } finally {
      await apiRequest(request, 'PUT', PATH, { token, data: original.settings }).catch(() => {})
    }
  })

  // Regression (BUG-9453-2): non-bundled formatting locales must localize weekday, ordinal,
  // month, 12h dayPeriod, quarter, and era tokens via Intl without leaking English tokens.
  test('renders localized preview tokens for non-bundled formatting locales without English leaks', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'admin')
    const originalResponse = await apiRequest(request, 'GET', PATH, { token })
    const original = (await originalResponse.json()) as { settings: Record<string, unknown> }

    const cases: Array<{ locale: string; expectedTokens: RegExp[] }> = [
      {
        locale: 'fr-FR',
        expectedTokens: [/jeudi/i, /décembre/i, /trimestre/i],
      },
      {
        locale: 'ja-JP',
        expectedTokens: [/木曜日/, /午後/, /四半期/],
      },
      {
        locale: 'zh-CN',
        expectedTokens: [/星期四/, /下午/, /季度/],
      },
      {
        locale: 'ru-RU',
        expectedTokens: [/четверг/i, /декабр/i, /квартал/i],
      },
    ]

    try {
      await login(page, 'admin')

      for (const item of cases) {
        const saved = await apiRequest(request, 'PUT', PATH, {
          token,
          data: {
            ...original.settings,
            locale: item.locale,
            timeZone: 'UTC',
            dateTimeFormat: 'EEEE, do MMMM yyyy, h:mm a, QQQQ, GGGG',
          },
        })
        expect(saved.status()).toBe(200)

        await page.goto('/backend/config/date-locale')
        const preview = page.getByTestId('date-locale-preview')
        await expect(preview).toBeVisible()
        const previewText = await preview.innerText()
        for (const pattern of item.expectedTokens) {
          expect(previewText).toMatch(pattern)
        }
        expect(previewText).not.toMatch(/\b(Thursday|December|quarter|Anno Domini)\b/i)
      }
    } finally {
      await apiRequest(request, 'PUT', PATH, { token, data: original.settings }).catch(() => {})
    }
  })
})
