import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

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
  test('renders grammatical Polish empty-filter message', async ({ page, context, request, baseURL }) => {
    test.skip(Boolean(process.env.OM_FORCE_LOCALE), 'Requires switching browser locale cookie to pl')
    const unmatchedPhrase = `no-match-${randomUUID()}`
    let origin: string | null = null

    try {
      const token = await getAuthToken(request, 'admin')
      const selfResponse = await apiRequest(request, 'GET', '/api/staff/team-members/self', { token })
      expect(selfResponse.ok()).toBe(true)
      const self = await readJsonSafe<{ member?: { id?: string } | null }>(selfResponse)
      const selfId = self?.member?.id
      await setAuthSessionCookies(page, token, { locale: 'pl', baseUrl: baseURL })
      const initialEntries = page.waitForResponse((response) => {
        if (response.request().method() !== 'GET' || !response.ok()) return false
        const url = new URL(response.url())
        return url.pathname === ENTRIES_PATH
          && url.searchParams.get('includeTotals') === 'true'
          && (!selfId || url.searchParams.get('staffMemberId') === selfId)
      })
      await page.goto(ENTRIES_PAGE, { waitUntil: 'domcontentloaded' })
      origin = baseURL ?? new URL(page.url()).origin
      await initialEntries
      await expect(page.getByRole('button', { name: /^Filtry/i })).toBeVisible({ timeout: 15_000 })

      await page.getByRole('button', { name: /^Filtry/i }).click()
      const input = page.getByRole('textbox', { name: /Opis zawiera/i })
      await expect(input).toBeVisible({ timeout: 10_000 })
      await input.fill(unmatchedPhrase)
      const responsePromise = page.waitForResponse((response) => {
        if (response.request().method() !== 'GET' || !response.ok()) return false
        const url = new URL(response.url())
        return url.pathname === ENTRIES_PATH && url.searchParams.get('q') === unmatchedPhrase
      })
      await expect(input).toHaveValue(unmatchedPhrase)
      await page.getByRole('button', { name: /^Zastosuj$/i }).last().click()
      const filteredResponse = await responsePromise
      expect(filteredResponse.status()).toBe(200)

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
