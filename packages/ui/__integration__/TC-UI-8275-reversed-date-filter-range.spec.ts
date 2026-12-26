import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createDealFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const cases = [
  {
    locale: 'en',
    fieldLabel: 'Created',
    addConditionLabel: 'Add condition',
    fieldSearchPlaceholder: 'Search field…',
    operatorAriaLabel: 'Select operator',
    betweenOption: 'between',
    startLabel: 'Start',
    endLabel: 'End',
    ruleError: 'End date must be on or after start date',
    bannerError: "1 filter is invalid — filters won't apply until the highlighted error is fixed.",
  },
  {
    locale: 'pl',
    fieldLabel: 'Data utworzenia',
    addConditionLabel: 'Dodaj warunek',
    fieldSearchPlaceholder: 'Wyszukaj pole…',
    operatorAriaLabel: 'Wybierz operator',
    betweenOption: 'pomiędzy',
    startLabel: 'Początek',
    endLabel: 'Koniec',
    ruleError: 'Data końcowa musi być równa lub późniejsza niż data początkowa',
    bannerError: '1 filtr jest nieprawidłowy — filtry nie zostaną zastosowane, dopóki nie poprawisz zaznaczonego błędu.',
  },
] as const

for (const scenario of cases) {
  test(`TC-UI-8275: ${scenario.locale} advanced date filter rejects reversed between range and applies once corrected`, async ({ page, request }) => {
    test.slow()
    const token = await getAuthToken(request)
    const suffix = randomUUID().slice(0, 8)
    const displayName = `QA 8275 ${scenario.locale} ${suffix}`
    const personId = await createPersonFixture(request, token, {
      firstName: 'QA8275',
      lastName: `${scenario.locale}-${suffix}`,
      displayName,
    })

    const reversedRangeRequests: string[] = []
    const onRequest = (req: import('@playwright/test').Request) => {
      if (!req.url().includes('/api/customers/people')) return
      const url = new URL(req.url())
      const entries = [...url.searchParams.entries()]
      const hasBetween = entries.some(([k, v]) => k.endsWith('[op]') && v === 'between')
      if (!hasBetween) return
      const valueEntry = entries.find(([k]) => k.endsWith('[value]'))
      if (!valueEntry) return
      try {
        const parsed = JSON.parse(valueEntry[1])
        if (Array.isArray(parsed) && parsed.length === 2 && Date.parse(String(parsed[1])) < Date.parse(String(parsed[0]))) {
          reversedRangeRequests.push(req.url())
        }
      } catch {
        // Ignore non-JSON filter values.
      }
    }
    page.on('request', onRequest)

    try {
      await page.setViewportSize({ width: 1440, height: 900 })
      await setAuthSessionCookies(page, token, { locale: scenario.locale })
      const query = new URLSearchParams({ search: displayName })
      await page.goto(`/backend/customers/people?${query.toString()}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible({ timeout: 15_000 })

      const warningDismiss = page.locator('[data-slot="alert"][data-status="warning"] [data-slot="alert-dismiss"]').first()
      if (await warningDismiss.isVisible({ timeout: 1_500 }).catch(() => false)) {
        await warningDismiss.click()
        await expect(warningDismiss).toBeHidden({ timeout: 5_000 })
      }

      const dates = await page.evaluate(() => {
        const fmt = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' })
        const now = Date.now()
        return {
          yesterday: fmt.format(new Date(now - 24 * 60 * 60 * 1000)),
          today: fmt.format(new Date(now)),
          tomorrow: fmt.format(new Date(now + 24 * 60 * 60 * 1000)),
        }
      })

      const trigger = page.getByTestId('advanced-filter-trigger').first()
      await trigger.click()
      const panel = page.getByTestId('advanced-filter-panel').first()
      await expect(panel).toBeVisible({ timeout: 10_000 })

      await panel.getByRole('button', { name: scenario.addConditionLabel, exact: true }).first().click()
      const searchInput = page.getByPlaceholder(scenario.fieldSearchPlaceholder).first()
      await expect(searchInput).toBeVisible({ timeout: 5_000 })
      await searchInput.fill(scenario.fieldLabel)
      const fieldOption = page.getByRole('option', { name: scenario.fieldLabel, exact: true }).first()
      await expect(fieldOption).toBeVisible({ timeout: 5_000 })
      await expect(fieldOption).toHaveAttribute('aria-selected', 'true')
      await searchInput.press('Enter')

      const operatorTrigger = panel.getByLabel(scenario.operatorAriaLabel, { exact: true }).first()
      await operatorTrigger.click()
      await page.getByRole('option', { name: scenario.betweenOption, exact: true }).first().click()

      const startInput = panel.getByLabel(scenario.startLabel, { exact: true }).first()
      const endInput = panel.getByLabel(scenario.endLabel, { exact: true }).first()
      await startInput.fill(dates.tomorrow)
      await endInput.fill(dates.yesterday)

      const ruleError = panel.getByTestId('filter-rule-error').first()
      await expect(ruleError).toBeVisible({ timeout: 5_000 })
      await expect(ruleError).toHaveText(scenario.ruleError)
      await expect(startInput).toHaveAttribute('aria-invalid', 'true')
      await expect(endInput).toHaveAttribute('aria-invalid', 'true')

      const banner = panel.getByTestId('filter-validation-banner').first()
      await expect(banner).toBeVisible()
      await expect(banner).toContainText(scenario.bannerError)

      const saveTrigger = panel.getByTestId('advanced-filter-save-trigger').first()
      await expect(saveTrigger).toBeDisabled()

      // Attempt explicit apply and close; reversed range must never apply or clear the list.
      await page.keyboard.press('ControlOrMeta+Enter')
      await expect(ruleError).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden({ timeout: 5_000 })
      await expect(page.getByTestId('active-filter-chips')).toBeHidden()
      await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible()
      expect(reversedRangeRequests).toEqual([])

      // Reopen and correct to an inclusive same-day range (today -> today).
      await trigger.click()
      await expect(panel).toBeVisible({ timeout: 5_000 })
      await expect(ruleError).toBeVisible()

      await startInput.fill(dates.today)
      await endInput.fill(dates.today)

      await expect(ruleError).toBeHidden({ timeout: 5_000 })
      await expect(banner).toBeHidden({ timeout: 5_000 })
      await expect(saveTrigger).toBeEnabled()

      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden({ timeout: 5_000 })

      const chipStrip = page.getByTestId('active-filter-chips').first()
      await expect(chipStrip).toBeVisible({ timeout: 5_000 })
      await expect(chipStrip).toContainText(`${dates.today} – ${dates.today}`)
      await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible({ timeout: 10_000 })

      // Reopen and adjust to an ascending range (yesterday -> tomorrow).
      await trigger.click()
      await expect(panel).toBeVisible({ timeout: 5_000 })
      await startInput.fill(dates.yesterday)
      await endInput.fill(dates.tomorrow)

      await expect(ruleError).toBeHidden({ timeout: 5_000 })
      await expect(banner).toBeHidden({ timeout: 5_000 })

      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden({ timeout: 5_000 })
      await expect(chipStrip).toContainText(`${dates.yesterday} – ${dates.tomorrow}`)
      await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible({ timeout: 10_000 })
      expect(reversedRangeRequests).toEqual([])
    } finally {
      page.off('request', onRequest)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
}

test('TC-UI-8275: saved reversed date filter stays open with error, Save dialog supports Ctrl+Enter, and Deals same-day Created range includes today', async ({ page, request }) => {
  test.slow()
  const token = await getAuthToken(request)
  const suffix = randomUUID().slice(0, 8)
  const personName = `QA 8275 Saved ${suffix}`
  const dealTitle = `QA 8275 Deal ${suffix}`
  const personId = await createPersonFixture(request, token, {
    firstName: 'QA8275',
    lastName: `Saved-${suffix}`,
    displayName: personName,
  })
  const dealId = await createDealFixture(request, token, { title: dealTitle })

  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await setAuthSessionCookies(page, token, { locale: 'en' })

    // 1. People: save a valid filter via Ctrl+Enter, inject a legacy reversed saved filter, and verify it keeps the panel open with error.
    await page.goto(`/backend/customers/people?${new URLSearchParams({ search: personName }).toString()}`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(personName, { exact: true }).first()).toBeVisible({ timeout: 15_000 })

    const dates = await page.evaluate(() => {
      const fmt = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' })
      const now = Date.now()
      return {
        yesterday: fmt.format(new Date(now - 24 * 60 * 60 * 1000)),
        today: fmt.format(new Date(now)),
        tomorrow: fmt.format(new Date(now + 24 * 60 * 60 * 1000)),
      }
    })

    const trigger = page.getByTestId('advanced-filter-trigger').first()
    await trigger.click()
    const panel = page.getByTestId('advanced-filter-panel').first()
    await expect(panel).toBeVisible({ timeout: 10_000 })

    await panel.getByRole('button', { name: 'Add condition', exact: true }).first().click()
    const searchInput = page.getByPlaceholder('Search field…').first()
    await searchInput.fill('Created')
    await expect(page.getByRole('option', { name: 'Created', exact: true }).first()).toHaveAttribute('aria-selected', 'true')
    await searchInput.press('Enter')

    await panel.getByLabel('Select operator', { exact: true }).first().click()
    await page.getByRole('option', { name: 'between', exact: true }).first().click()
    await panel.getByLabel('Start', { exact: true }).first().fill(dates.today)
    await panel.getByLabel('End', { exact: true }).first().fill(dates.today)

    const saveTrigger = panel.getByTestId('advanced-filter-save-trigger').first()
    await expect(saveTrigger).toBeEnabled()
    await saveTrigger.click()
    const saveDialog = page.getByRole('dialog', { name: 'Save filter' })
    await expect(saveDialog).toBeVisible({ timeout: 5_000 })
    const savedFilterName = `QA Today ${suffix}`
    await saveDialog.getByLabel('Filter name').fill(savedFilterName)
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(saveDialog).toBeHidden({ timeout: 5_000 })
    await expect(panel.getByRole('button', { name: savedFilterName, exact: true })).toBeVisible({ timeout: 5_000 })

    // Mutate localStorage to add a legacy saved reversed range under the exact same scoped key, then reopen panel and click it.
    const legacyName = `QA Legacy Reversed ${suffix}`
    await page.evaluate(({ name, start, end }) => {
      const storageKey = Object.keys(window.localStorage).find((k) => k.includes('advanced-filters:customers.people.list'))
      if (!storageKey) throw new Error('Saved filter storage key not found')
      const raw = JSON.parse(window.localStorage.getItem(storageKey) || '{"v":1,"filters":[]}')
      const filters = Array.isArray(raw) ? raw : raw.filters
      filters.unshift({
        id: 'qa-legacy-reversed',
        name,
        tree: {
          v: 2,
          root: {
            id: 'legacy-root',
            type: 'group',
            combinator: 'and',
            children: [{ id: 'legacy-rule', type: 'rule', field: 'created_at', operator: 'between', value: [start, end] }],
          },
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      window.localStorage.setItem(storageKey, JSON.stringify({ v: 1, filters }))
    }, { name: legacyName, start: dates.tomorrow, end: dates.yesterday })

    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden({ timeout: 5_000 })
    await trigger.click()
    await expect(panel).toBeVisible({ timeout: 5_000 })
    await panel.getByRole('button', { name: legacyName, exact: true }).click()

    // Panel MUST remain open and explain the reversed range immediately.
    await expect(panel).toBeVisible()
    await expect(panel.getByTestId('filter-rule-error').first()).toHaveText('End date must be on or after start date')
    await expect(panel.getByTestId('filter-validation-banner').first()).toContainText('1 filter is invalid')
    await expect(saveTrigger).toBeDisabled()

    // 2. Deals: same-day Created range (today -> today) must include the deal created today.
    await page.goto(`/backend/customers/deals?${new URLSearchParams({ search: dealTitle }).toString()}`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(dealTitle, { exact: true }).first()).toBeVisible({ timeout: 15_000 })

    const dealsTrigger = page.getByTestId('advanced-filter-trigger').first()
    await dealsTrigger.click()
    const dealsPanel = page.getByTestId('advanced-filter-panel').first()
    await expect(dealsPanel).toBeVisible({ timeout: 10_000 })
    await dealsPanel.getByRole('button', { name: 'Add condition', exact: true }).first().click()
    const dealsSearch = page.getByPlaceholder('Search field…').first()
    await dealsSearch.fill('Created')
    await expect(page.getByRole('option', { name: 'Created', exact: true }).first()).toHaveAttribute('aria-selected', 'true')
    await dealsSearch.press('Enter')

    await dealsPanel.getByLabel('Select operator', { exact: true }).first().click()
    await page.getByRole('option', { name: 'between', exact: true }).first().click()
    await dealsPanel.getByLabel('Start', { exact: true }).first().fill(dates.today)
    await dealsPanel.getByLabel('End', { exact: true }).first().fill(dates.today)

    await page.keyboard.press('Escape')
    await expect(dealsPanel).toBeHidden({ timeout: 5_000 })
    await expect(page.getByTestId('active-filter-chips').first()).toContainText(`${dates.today} – ${dates.today}`)
    await expect(page.getByText(dealTitle, { exact: true }).first()).toBeVisible({ timeout: 10_000 })
  } finally {
    await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, token, '/api/customers/people', personId)
  }
})
