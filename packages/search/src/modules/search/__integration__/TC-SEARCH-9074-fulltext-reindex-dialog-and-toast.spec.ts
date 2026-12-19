import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['search'] }

test.describe('TC-SEARCH-9074: Fulltext reindex confirmation dialog and localized queued toast', () => {
  test('opens accessible confirmation dialog that closes on Escape and shows localized Polish queued toast', async ({ page }) => {
    await login(page, 'admin')
    await page.context().addCookies([
      { name: 'locale', value: 'pl', url: page.url() },
    ])

    await page.route('**/api/search/reindex', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          action: 'reindex',
          entityId: null,
          useQueue: true,
          result: {
            entitiesProcessed: 4,
            recordsIndexed: 42,
            jobsEnqueued: 3,
          },
        }),
      })
    })

    await page.goto('/backend/config/search')
    const indexTab = page.getByRole('tab', { name: /Zarządzanie indeksem|Index Management/i })
    await expect(indexTab).toBeVisible({ timeout: 20_000 })
    await indexTab.click()

    const fullReindexBtn = page.getByRole('button', { name: /Pełna reindeksacja|Full Reindex/i }).first()
    if (await fullReindexBtn.isDisabled()) {
      test.skip(true, 'Fulltext search provider is not configured/ready in this environment')
      return
    }

    await fullReindexBtn.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    // Escape closes the confirmation dialog (#9074)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // Confirming shows localized Polish queued toast, never hardcoded English "documents indexed"
    await fullReindexBtn.click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: /Pełna reindeksacja|Full Reindex/i }).click()

    await expect(page.getByText('Reindeksacja uruchomiona (zakolejkowano zadań: 3)')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(/documents indexed/i)).toHaveCount(0)
  })
})
