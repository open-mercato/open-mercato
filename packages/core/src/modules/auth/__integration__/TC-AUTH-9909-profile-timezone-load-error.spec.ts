import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-AUTH-9909: Profile time zone load error i18n and retry recovery
 * Source: issue #9909
 *
 * When GET /api/auth/profile fails at network level or returns 5xx in Polish locale,
 * /backend/profile/time-zone renders the translated Polish load error (never raw English
 * "Failed to fetch" or server error text) with a Retry button that recovers once the API
 * succeeds.
 */
test.describe('TC-AUTH-9909: Profile time zone load error i18n and retry', () => {
  test('shows Polish load error without raw Failed to fetch on network abort and recovers on retry', async ({ page, request, baseURL }) => {
    test.setTimeout(90_000)
    const token = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })

    let shouldFail = true
    const routePattern = '**/api/auth/profile'
    await page.route(routePattern, async (route) => {
      if (route.request().method() === 'GET' && shouldFail) {
        await route.abort('failed')
        return
      }
      await route.continue()
    })

    try {
      await page.goto('/backend/profile/time-zone')

      const alert = page.getByRole('alert').filter({ hasText: 'Nie udało się wczytać Twojej strefy czasowej.' })
      await expect(alert).toBeVisible()
      await expect(page.getByText('Failed to fetch')).toHaveCount(0)

      shouldFail = false
      await alert.getByRole('button', { name: 'Spróbuj ponownie' }).click()

      await expect(page.getByRole('combobox', { name: 'Strefa czasowa' })).toBeVisible()
      await expect(page.getByTestId('profile-time-zone-preview')).toBeVisible()
      await expect(alert).toHaveCount(0)
    } finally {
      await page.unroute(routePattern)
    }
  })

  test('shows Polish load error without raw server text on 500 response and recovers on retry', async ({ page, request, baseURL }) => {
    test.setTimeout(90_000)
    const token = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })

    let shouldFail = true
    const routePattern = '**/api/auth/profile'
    await page.route(routePattern, async (route) => {
      if (route.request().method() === 'GET' && shouldFail) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Internal Server Error' }),
        })
        return
      }
      await route.continue()
    })

    try {
      await page.goto('/backend/profile/time-zone')

      const alert = page.getByRole('alert').filter({ hasText: 'Nie udało się wczytać Twojej strefy czasowej.' })
      await expect(alert).toBeVisible()
      await expect(page.getByText('Internal Server Error')).toHaveCount(0)

      shouldFail = false
      await alert.getByRole('button', { name: 'Spróbuj ponownie' }).click()

      await expect(page.getByRole('combobox', { name: 'Strefa czasowa' })).toBeVisible()
      await expect(page.getByTestId('profile-time-zone-preview')).toBeVisible()
      await expect(alert).toHaveCount(0)
    } finally {
      await page.unroute(routePattern)
    }
  })
})
