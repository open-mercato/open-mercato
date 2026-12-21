import { expect, test } from '@playwright/test'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'directory'] }

test('TC-CRM-12421: Deals pipeline shows a visible Clear filters button that resets active filters and search while keeping the pipeline', async ({
  page,
  request,
}) => {
  test.slow()
  let actor: ScopedActor | null = null

  try {
    actor = await createMinimalRoleUser(request, {
      features: ['customers.deals.view', 'customers.pipelines.view'],
      label: 'crm-12421-clear-filters',
    })
    await actor.openSession(page, { locale: 'pl' })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/backend/customers/deals/pipeline')

    const main = page.getByRole('main')
    const statusTrigger = main.getByRole('button', { name: /^Status:/ })
    await expect(statusTrigger).toBeVisible({ timeout: 30_000 })

    const clearFiltersButton = main.getByRole('button', { name: 'Wyczyść filtry', exact: true })
    await expect(clearFiltersButton).toHaveCount(0)

    const pipelineTrigger = main.getByRole('button', { name: /^Lejek:/ })
    await expect(pipelineTrigger).toHaveAttribute('aria-pressed', 'true', { timeout: 20_000 })
    const initialPipelineText = (await pipelineTrigger.textContent())?.trim() ?? ''

    // Apply a Status filter
    await statusTrigger.click()
    const statusPopover = page.locator('[data-slot="popover-content"]').first()
    await expect(statusPopover).toBeVisible()
    const firstStatusOption = statusPopover.locator('button[aria-pressed="false"]').first()
    await expect(firstStatusOption).toBeVisible()
    await firstStatusOption.click()
    await statusPopover.getByRole('button', { name: 'Zastosuj', exact: true }).click()
    await expect(statusPopover).toBeHidden()
    await expect(statusTrigger).toHaveAttribute('aria-pressed', 'true')

    // Apply a Close date filter as well so multiple chips are active simultaneously
    const closeDateTrigger = main.getByRole('button', { name: /^Zamknięcie:/ })
    await closeDateTrigger.scrollIntoViewIfNeeded()
    await closeDateTrigger.click()
    const closePopover = page.locator('[data-slot="popover-content"]').filter({ hasText: 'Filtr: Planowane zamknięcie' })
    await expect(closePopover).toBeVisible()
    await closePopover.getByLabel('Od', { exact: true }).fill('2026-12-01')
    await closePopover.getByRole('button', { name: 'Zastosuj', exact: true }).click()
    await expect(closePopover).toBeHidden()
    await expect(closeDateTrigger).toHaveAttribute('aria-pressed', 'true')

    // Type a search term inside the board search input (not the sidebar searchbox)
    const searchInput = main.getByRole('searchbox').or(main.locator('input[type="search"], input[placeholder*="Szukaj"]')).first()
    await searchInput.fill('qa-filter-term')

    // Clear filters button is now visible at the end of the filter bar
    await expect(clearFiltersButton).toBeVisible()

    // Click Clear filters — resets active filters and search while keeping the pipeline
    await clearFiltersButton.click()

    await expect(clearFiltersButton).toHaveCount(0)
    await expect(statusTrigger).toHaveAttribute('aria-pressed', 'false')
    await expect(closeDateTrigger).toHaveAttribute('aria-pressed', 'false')
    await expect(searchInput).toHaveValue('')
    if (initialPipelineText) {
      await expect(pipelineTrigger).toHaveText(initialPipelineText)
    }

    // Mobile 390px check: inactive keeps chips + Sort on one line; active wraps only Clear filters onto row 2
    await page.setViewportSize({ width: 390, height: 844 })
    const sortTrigger = main.getByRole('button', { name: /^Sortuj:/ })
    await expect(sortTrigger).toBeVisible()
    const inactiveStatusBox = await statusTrigger.boundingBox()
    const inactiveSortBox = await sortTrigger.boundingBox()
    expect(Math.abs((inactiveStatusBox?.y ?? 0) - (inactiveSortBox?.y ?? 999))).toBeLessThan(8)

    await searchInput.fill('mobile-filter')
    await expect(clearFiltersButton).toBeVisible()
    const activeStatusBox = await statusTrigger.boundingBox()
    const activeSortBox = await sortTrigger.boundingBox()
    const clearBox = await clearFiltersButton.boundingBox()
    expect(Math.abs((activeStatusBox?.y ?? 0) - (activeSortBox?.y ?? 999))).toBeLessThan(8)
    expect(clearBox?.y ?? 0).toBeGreaterThan(activeStatusBox?.y ?? 0)
    await clearFiltersButton.click()
    await expect(clearFiltersButton).toHaveCount(0)
  } finally {
    if (actor) await actor.cleanup()
  }
})
