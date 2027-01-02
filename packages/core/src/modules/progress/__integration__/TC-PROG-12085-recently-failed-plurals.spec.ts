import { expect, test, type Browser, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

type FailedFixtureState = {
  count: number
}

function buildFailedJobs(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `failed-plural-job-${index + 1}`,
    jobType: 'customers.bulk_delete',
    name: `Failed operation ${index + 1}`,
    status: 'failed' as const,
    progressPercent: 40,
    processedCount: 4,
    totalCount: 10,
    cancellable: false,
    errorMessage: `Operation ${index + 1} failed`,
  }))
}

async function openBackendWithLocale(
  browser: Browser,
  baseURL: string,
  token: string,
  locale: 'pl' | 'en',
  state: FailedFixtureState,
): Promise<Page> {
  const { organizationId, tenantId } = getTokenContext(token)
  const context = await browser.newContext({ baseURL })
  try {
    await context.addCookies([
      { name: 'auth_token', value: token, url: baseURL, httpOnly: true },
      { name: 'om_selected_org', value: organizationId, url: baseURL },
      { name: 'om_selected_tenant', value: tenantId, url: baseURL },
      { name: 'locale', value: locale, url: baseURL },
    ])
    const page = await context.newPage()
    await page.route('**/api/progress/active', (route) =>
      route.fulfill({
        json: {
          active: [],
          recentlyCompleted: buildFailedJobs(state.count),
        },
      }),
    )
    await acknowledgeGlobalNotices(page)
    await page.goto('/backend', { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveURL(/\/backend(?:\/|$)/)
    return page
  } catch (error) {
    await context.close()
    throw error
  }
}

test('TC-PROG-12085: ProgressTopBar renders Polish singular (1), few (2), and many (5) failed operation labels', async ({
  browser,
  baseURL,
  request,
}) => {
  if (!baseURL) throw new Error('[internal] Playwright baseURL is required')
  const token = await getAuthToken(request, 'admin')
  const state: FailedFixtureState = { count: 1 }
  let page: Page | null = null

  try {
    page = await openBackendWithLocale(browser, baseURL, token, 'pl', state)

    const singularButton = page.getByRole('button', {
      name: '1 operacja zakończona niepowodzeniem',
      exact: true,
    })
    await expect(singularButton).toBeVisible()
    await expect(
      page.getByRole('button', { name: '1 operacji zakończonych niepowodzeniem', exact: true }),
    ).toHaveCount(0)

    await singularButton.click()
    await expect(page.getByTestId('progress-top-bar-panel')).toContainText('Operation 1 failed')

    state.count = 2
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      page.getByRole('button', { name: '2 operacje zakończone niepowodzeniem', exact: true }),
    ).toBeVisible()

    state.count = 5
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      page.getByRole('button', { name: '5 operacji zakończonych niepowodzeniem', exact: true }),
    ).toBeVisible()
  } finally {
    await page?.context().close().catch(() => undefined)
  }
})

test('TC-PROG-12085: ProgressTopBar renders English singular (1) and plural (2) failed operation labels', async ({
  browser,
  baseURL,
  request,
}) => {
  if (!baseURL) throw new Error('[internal] Playwright baseURL is required')
  const token = await getAuthToken(request, 'admin')
  const state: FailedFixtureState = { count: 1 }
  let page: Page | null = null

  try {
    page = await openBackendWithLocale(browser, baseURL, token, 'en', state)
    await expect(
      page.getByRole('button', { name: '1 operation failed', exact: true }),
    ).toBeVisible()

    state.count = 2
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      page.getByRole('button', { name: '2 operations failed', exact: true }),
    ).toBeVisible()
  } finally {
    await page?.context().close().catch(() => undefined)
  }
})
