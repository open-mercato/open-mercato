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

    // Type a search term inside the board search input (not the sidebar searchbox)
    const searchInput = main.getByRole('searchbox').or(main.locator('input[type="search"], input[placeholder*="Szukaj"]')).first()
    await searchInput.fill('qa-filter-term')

    // Clear filters button is now visible at the end of the filter bar
    await expect(clearFiltersButton).toBeVisible()

    // Click Clear filters — resets active filters and search while keeping the pipeline
    await clearFiltersButton.click()

    await expect(clearFiltersButton).toHaveCount(0)
    await expect(statusTrigger).toHaveAttribute('aria-pressed', 'false')
    await expect(searchInput).toHaveValue('')
    if (initialPipelineText) {
      await expect(pipelineTrigger).toHaveText(initialPipelineText)
    }
  } finally {
    if (actor) await actor.cleanup()
  }
})
