import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

/**
 * TC-STAFF-9263: Filtered empty state on Polish time entries list uses genitive plural (#9263).
 *
 * The entries page used to pass its capitalized nominative title (`Wpisy czasu`)
 * into `filterAwareEmptyState.entityNamePlural`, rendering
 * "Brak Wpisy czasu spełniających te filtry".
 */
const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const ENTRIES_PAGE = '/backend/staff/time-tracking/entries'

test.describe('TC-STAFF-9263: time entries empty filter message grammar (PL)', () => {
  test('renders grammatical Polish empty-filter message', async ({ page, context, baseURL }) => {
    test.skip(Boolean(process.env.OM_FORCE_LOCALE), 'Requires switching browser locale cookie to pl')
    const unmatchedPhrase = `no-match-${randomUUID()}`
    let origin: string | null = null

    try {
      await login(page, 'admin')
      origin = baseURL ?? new URL(page.url()).origin
      await context.addCookies([{ name: 'locale', value: 'pl', url: origin }])
      // The toolbar is visible in server HTML. Wait for the list request made
      // by the mounted entries page before opening its client-side overlay.
      const [initialList] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url())
          return response.request().method() === 'GET' && url.pathname === ENTRIES_PATH
            && url.searchParams.get('includeTotals') === 'true'
        }),
        page.goto(ENTRIES_PAGE, { waitUntil: 'domcontentloaded' }),
      ])
      expect(initialList.ok()).toBe(true)
      await page.getByRole('button', { name: /^Filtry/i }).click()
      const input = page.getByRole('textbox', { name: /Opis zawiera/i })
      await expect(input).toBeVisible({ timeout: 10_000 })
      await input.fill(unmatchedPhrase)
      const responsePromise = page.waitForResponse((response) => {
        if (response.request().method() !== 'GET' || !response.ok()) return false
        const url = new URL(response.url())
        return url.pathname === ENTRIES_PATH && url.searchParams.get('q') === unmatchedPhrase
      })
      await page.getByRole('button', { name: /^Zastosuj$/i }).last().click()
      await responsePromise

      const emptyState = page.getByTestId('filtered-empty-results')
      await expect(emptyState).toBeVisible({ timeout: 10_000 })
      await expect(emptyState).toContainText('Brak wpisów czasu spełniających te filtry')
      await expect(emptyState).not.toContainText('Wpisy czasu')
    } finally {
      if (origin) {
        await context.addCookies([{ name: 'locale', value: 'en', url: origin }]).catch(() => {})
      }
    }
  })
})
