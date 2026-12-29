import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'catalog', 'dictionaries', 'auth', 'directory'] }

const scenarios = [
  {
    locale: 'pl',
    addLineButton: 'Dodaj pozycję',
    dialogTitle: 'Dodaj pozycję',
    customLineButton: 'Pozycja niestandardowa',
    nameLabel: /^Nazwa/i,
    expectedPlaceholder: 'np. pc',
    invalidUnits: ['szt.', '1'],
    expectedErrorPrefix: 'Podany kod jednostki nie został znaleziony.',
  },
  {
    locale: 'en',
    addLineButton: 'Add item',
    dialogTitle: 'Add line',
    customLineButton: 'Custom line',
    nameLabel: /^Name/i,
    expectedPlaceholder: 'e.g. pc',
    invalidUnits: ['szt.'],
    expectedErrorPrefix: 'The specified unit code is not recognized.',
  },
] as const

test.describe('TC-SALES-10677: custom line unit placeholder and readable unknown unit error', () => {
  for (const scenario of scenarios) {
    test(`shows canonical unit placeholder, readable error hinting accepted units, and saves hinted unit (${scenario.locale})`, async ({
      page,
      request,
    }) => {
      const token = await getAuthToken(request, 'admin')
      const lineName = `Test service ${scenario.locale} ${randomUUID().slice(0, 6)}`
      let quoteId: string | null = null

      try {
        quoteId = await createSalesQuoteFixture(request, token, 'USD')

        await login(page, 'admin')
        const localeResponse = await page.request.post('/api/auth/locale', {
          data: { locale: scenario.locale },
        })
        expect(localeResponse.status()).toBe(200)

        await page.goto(`/backend/sales/quotes/${quoteId}`)
        await page.getByRole('button', { name: scenario.addLineButton, exact: true }).first().click()

        const dialog = page.getByRole('dialog', { name: scenario.dialogTitle })
        await expect(dialog).toBeVisible()
        await expect(dialog.getByText(/Loading|Ładowanie/i)).toHaveCount(0)
        await dialog.getByRole('button', { name: scenario.customLineButton, exact: true }).click()

        const unitField = dialog.locator('[data-crud-field-id="quantityUnit"]')
        const unitInput = unitField.locator('input').first()
        await expect(unitInput).toBeVisible()
        await expect(unitInput).toHaveAttribute('placeholder', scenario.expectedPlaceholder)
        await expect(unitInput).toHaveAttribute('list', /.+/)

        await dialog.getByRole('textbox', { name: scenario.nameLabel }).fill(lineName)
        await dialog.locator('[data-crud-field-id="quantity"] input').first().fill('1')
        await dialog.locator('[data-crud-field-id="unitPrice"] input').first().fill('100')

        const submitButton = dialog.getByRole('button', { name: scenario.addLineButton, exact: true })

        for (const invalidUnit of scenario.invalidUnits) {
          await unitInput.fill(invalidUnit)
          const [rejectedResponse] = await Promise.all([
            page.waitForResponse(
              (res) =>
                res.request().method() === 'POST'
                && new URL(res.url()).pathname === '/api/sales/quote-lines',
            ),
            submitButton.click(),
          ])
          expect(rejectedResponse.status()).toBe(400)

          await expect(dialog).toBeVisible()
          await expect(dialog.getByText(scenario.expectedErrorPrefix, { exact: false }).first()).toBeVisible()
          await expect(dialog.getByText(/\bpc\b/).first()).toBeVisible()
          await expect(page.getByText('uom.unit_not_found')).toHaveCount(0)
        }

        await unitInput.fill('pc')
        const [savedResponse] = await Promise.all([
          page.waitForResponse(
            (res) =>
              res.request().method() === 'POST'
              && new URL(res.url()).pathname === '/api/sales/quote-lines',
          ),
          submitButton.click(),
        ])
        expect(savedResponse.status()).toBe(201)
        await expect(dialog).toBeHidden()
        await expect(page.getByText(lineName)).toBeVisible()

        const linesResponse = await apiRequest(
          request,
          'GET',
          `/api/sales/quote-lines?quoteId=${encodeURIComponent(quoteId)}&pageSize=20`,
          { token },
        )
        expect(linesResponse.status()).toBe(200)
        const linesBody = await readJsonSafe<{
          items?: Array<{ name?: string; quantityUnit?: string; quantity_unit?: string }>
        }>(linesResponse)
        const savedLine = (linesBody?.items ?? []).find((item) => item.name === lineName)
        expect(savedLine, 'Saved custom line should exist on the quote').toBeTruthy()
        expect(savedLine?.quantityUnit ?? savedLine?.quantity_unit).toBe('pc')
      } finally {
        await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      }
    })
  }
})
