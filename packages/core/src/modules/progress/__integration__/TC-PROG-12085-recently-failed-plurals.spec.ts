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

test('TC-PROG-12085: ProgressTopBar renders Polish and English plural forms for failed operations', async ({
  browser,
  baseURL,
  request,
}) => {
  if (!baseURL) throw new Error('[internal] Playwright baseURL is required')
  const token = await getAuthToken(request, 'admin')
  const plState: FailedFixtureState = { count: 1 }
  const enState: FailedFixtureState = { count: 1 }
  const pages: Page[] = []

  try {
    // Polish: 1 (one) -> "1 operacja zakończona niepowodzeniem"
    const plPage = await openBackendWithLocale(browser, baseURL, token, 'pl', plState)
    pages.push(plPage)
    const singularButton = plPage.getByRole('button', {
      name: '1 operacja zakończona niepowodzeniem',
      exact: true,
    })
    await expect(singularButton).toBeVisible()
    await expect(
      plPage.getByRole('button', { name: '1 operacji zakończonych niepowodzeniem', exact: true }),
    ).toHaveCount(0)

    await singularButton.click()
    await expect(plPage.getByTestId('progress-top-bar-panel')).toContainText('Operation 1 failed')

    // Polish: 2 (few) -> "2 operacje zakończone niepowodzeniem"
    plState.count = 2
    await plPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      plPage.getByRole('button', { name: '2 operacje zakończone niepowodzeniem', exact: true }),
    ).toBeVisible()

    // Polish: 5 (many) -> "5 operacji zakończonych niepowodzeniem"
    plState.count = 5
    await plPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      plPage.getByRole('button', { name: '5 operacji zakończonych niepowodzeniem', exact: true }),
    ).toBeVisible()

    // Polish: 12 (many, teens excluded from few) -> "12 operacji zakończonych niepowodzeniem"
    plState.count = 12
    await plPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      plPage.getByRole('button', { name: '12 operacji zakończonych niepowodzeniem', exact: true }),
    ).toBeVisible()

    // English: 1 -> "1 operation failed", 2 -> "2 operations failed"
    const enPage = await openBackendWithLocale(browser, baseURL, token, 'en', enState)
    pages.push(enPage)
    await expect(
      enPage.getByRole('button', { name: '1 operation failed', exact: true }),
    ).toBeVisible()

    enState.count = 2
    await enPage.reload({ waitUntil: 'domcontentloaded' })
    await expect(
      enPage.getByRole('button', { name: '2 operations failed', exact: true }),
    ).toBeVisible()
  } finally {
    await Promise.all(pages.map((page) => page.context().close().catch(() => undefined)))
  }
})
