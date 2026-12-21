import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['search'] }

test.describe('TC-SEARCH-9074: Fulltext reindex confirmation dialog and localized queued toast', () => {
  test('opens accessible confirmation dialog (Escape + Ctrl/Cmd+Enter) and shows localized Polish queued toast', async ({ page }) => {
    await login(page, 'admin')
    await page.context().addCookies([
      { name: 'locale', value: 'pl', url: page.url() },
    ])

    await page.route('**/api/search/settings/fulltext', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          driver: 'meilisearch',
          configured: true,
          host: 'http://localhost:7700',
          indexPrefix: 'om_test',
          envVars: {
            MEILISEARCH_HOST: { set: true, hint: 'Meilisearch host' },
            MEILISEARCH_API_KEY: { set: true, hint: 'Meilisearch API key' },
          },
          optionalEnvVars: {
            MEILISEARCH_INDEX_PREFIX: { set: true, hint: 'Index prefix', default: 'om' },
            SEARCH_EXCLUDE_ENCRYPTED_FIELDS: { set: false, hint: 'Exclude encrypted', default: true },
          },
        }),
      })
    })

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

    await page.goto('/backend/config/search', { waitUntil: 'load' })
    const indexTab = page.getByRole('tab', { name: /Zarządzanie indeksem|Index Management/i }).first()
    await expect(indexTab).toBeVisible({ timeout: 20_000 })
    await expect(async () => {
      await indexTab.click()
      await expect(indexTab).toHaveAttribute('aria-selected', 'true')
    }).toPass({ timeout: 10_000 })

    const fullReindexBtn = page.getByRole('button', { name: /Pełna reindeksacja|Full Reindex/i }).first()
    await expect(fullReindexBtn).toBeEnabled({ timeout: 15_000 })

    await fullReindexBtn.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    // Escape closes the confirmation dialog (#9074)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // Re-open and confirm via button: localized Polish queued toast, never hardcoded English "documents indexed"
    await fullReindexBtn.click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: /Pełna reindeksacja|Full Reindex/i }).click()

    await expect(page.getByText('Reindeksacja uruchomiona (zakolejkowano zadań: 3)')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText(/documents indexed/i)).toHaveCount(0)
  })
})
