import { expect, test } from '@playwright/test'
import { locales as shippedLocales } from '@open-mercato/shared/lib/i18n/config'
import { resolveLocaleLabel } from '@open-mercato/shared/lib/i18n/locale-label'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'

/**
 * TC-TRANS-023: Served locale set without an app allow-list
 *
 * The integration app does not call `restrictLocales`, so these checks pin the
 * unrestricted contract every touched path must keep: the locale API, request
 * negotiation and the language selector all serve the full shipped set. The
 * narrowed behavior is covered by unit tests (see
 * `.ai/specs/2026-11-30-narrow-supported-locales.md` → Integration Coverage).
 */
test.describe('TC-TRANS-023: Served locale set without an app allow-list', () => {
  test('GET /api/translations/locales serves every shipped locale', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const response = await apiRequest(request, 'GET', '/api/translations/locales', { token })
    expect(response.status()).toBe(200)

    const body = (await response.json()) as { locales: string[]; servable: string[] }
    expect(body.servable).toEqual(expect.arrayContaining([...shippedLocales]))
  })

  test('negotiates a shipped locale from Accept-Language', async ({ request }) => {
    const response = await request.get(`${BASE_URL}/login`, {
      headers: { 'Accept-Language': 'de-DE,de;q=0.9' },
    })
    expect(response.status()).toBe(200)
    expect(await response.text()).toMatch(/<html[^>]*\slang="de"/)
  })

  test('POST /api/auth/locale accepts a shipped locale and rejects one the app does not serve', async ({ request }) => {
    const accepted = await request.post(`${BASE_URL}/api/auth/locale`, { data: { locale: 'de' } })
    expect(accepted.status()).toBe(200)

    const rejected = await request.post(`${BASE_URL}/api/auth/locale`, { data: { locale: 'fr' } })
    expect(rejected.status()).toBe(400)
  })

  test('the language selector offers every shipped locale', async ({ page }) => {
    test.setTimeout(60_000)
    await login(page, 'admin')

    await page.getByTestId('profile-dropdown-trigger').click()
    await page.getByRole('menuitem', { name: /Language/i }).click()

    const dropdown = page.getByTestId('profile-dropdown')
    for (const locale of shippedLocales) {
      await expect(dropdown.getByRole('button', { name: resolveLocaleLabel(locale), exact: true })).toBeVisible()
    }
  })
})
