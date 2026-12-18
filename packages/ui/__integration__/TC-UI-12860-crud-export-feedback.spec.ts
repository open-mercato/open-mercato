import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const cases = [
  {
    locale: 'en',
    viewport: { width: 1440, height: 900 },
    format: 'csv',
    exportLabel: 'Export',
    fullExportLabel: 'Full data export',
    dismissLabel: 'Dismiss notification',
    error: 'Too many rows to export with this sort. Narrow your filters or sort by a non-encrypted column, such as ID.',
  },
  {
    locale: 'pl',
    viewport: { width: 390, height: 844 },
    format: 'json',
    exportLabel: 'Eksportuj',
    fullExportLabel: 'Eksport pełnych danych',
    dismissLabel: 'Zamknij powiadomienie',
    error: 'Za dużo wierszy do wyeksportowania przy tym sortowaniu. Zawęź filtry lub posortuj według niezaszyfrowanej kolumny, na przykład ID.',
  },
]

for (const scenario of cases) {
  test(`TC-UI-12860: ${scenario.locale} ${scenario.format.toUpperCase()} export shows sort-cap guidance and downloads on retry`, async ({ page, context, request }, testInfo) => {
    const token = await getAuthToken(request)
    const companyName = `QA export ${randomUUID()}`
    const companiesApi = '/api/customers/companies'
    const companyId = await createCompanyFixture(request, token, companyName)

    try {
      await page.setViewportSize(scenario.viewport)
      await setAuthSessionCookies(page, token, { locale: scenario.locale })
      const query = new URLSearchParams({ search: companyName, sortField: 'name', sortDir: 'asc' })
      await page.goto(`/backend/customers/companies?${query}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByRole('link', { name: companyName, exact: true })).toBeVisible()

      const isFullExport = (url: URL) => url.pathname === companiesApi
        && url.searchParams.get('exportScope') === 'full'
        && url.searchParams.get('format') === scenario.format
      await context.route(isFullExport, (route) => route.fulfill({
        status: 422,
        json: { code: 'EXPORT_SORT_ROW_CAP_EXCEEDED' },
      }), { times: 1 })

      async function chooseFullExport() {
        await page.getByRole('button', { name: scenario.exportLabel, exact: true }).click()
        const menu = page.getByRole('menu').filter({ hasText: scenario.fullExportLabel })
        await menu.getByRole('button', { name: scenario.format.toUpperCase(), exact: true }).last().click()
      }

      await chooseFullExport()
      const guidance = page.getByRole('alert').filter({ hasText: scenario.error })
      await expect(guidance).toBeVisible()
      expect(context.pages()).toEqual([page])
      await testInfo.attach(`${scenario.locale}-sort-cap-guidance`, { body: await page.screenshot(), contentType: 'image/png' })

      const dismiss = guidance.getByRole('button', { name: scenario.dismissLabel })
      if (await dismiss.isVisible()) await dismiss.click()
      const [download, response] = await Promise.all([
        page.waitForEvent('download'),
        page.waitForResponse((response) => isFullExport(new URL(response.url()))),
        chooseFullExport(),
      ])
      expect(response.ok()).toBe(true)
      const disposition = response.headers()['content-disposition']
      expect(disposition).toContain(`filename="${download.suggestedFilename()}"`)
      expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${scenario.format}$`))
      const outputPath = await download.path()
      expect(await readFile(outputPath, 'utf8')).toContain(companyName)
      await expect(guidance).toBeHidden()
      expect(context.pages()).toEqual([page])
      await testInfo.attach(`${scenario.locale}-successful-export`, { body: await page.screenshot(), contentType: 'image/png' })
    } finally {
      await deleteEntityIfExists(request, token, companiesApi, companyId)
    }
  })
}
