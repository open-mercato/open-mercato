import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['currencies'] }

async function gotoWithChromeReady(page: Page, url: string): Promise<void> {
  const chromeResponse = page.waitForResponse(
    (candidate) => candidate.url().includes('/api/auth/admin/nav') && candidate.request().method() === 'GET',
  )
  await page.goto(url)
  expect((await chromeResponse).ok(), `Expected /api/auth/admin/nav to succeed on ${url}`).toBe(true)
}

test.describe('TC-CUR-15025: Currencies and exchange rates list action gating', () => {
  test('hides manage actions from view-only users and shows them to managers', async ({ browser, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(adminToken)

    const actors: ScopedActor[] = []
    let fromCurrency: { id: string; code: string } | null = null
    let toCurrency: { id: string; code: string } | null = null
    let exchangeRateId: string | null = null

    try {
      fromCurrency = await createRandomCurrencyFixture(request, adminToken, {
        name: 'QA ViewOnly From Currency',
        symbol: 'F',
      })
      toCurrency = await createRandomCurrencyFixture(request, adminToken, {
        name: 'QA ViewOnly To Currency',
        symbol: 'T',
      })

      const createRateRes = await apiRequest(request, 'POST', '/api/currencies/exchange-rates', {
        token: adminToken,
        data: {
          organizationId,
          tenantId,
          fromCurrencyCode: fromCurrency.code,
          toCurrencyCode: toCurrency.code,
          rate: '1.2345',
          date: new Date().toISOString(),
          source: 'Manual',
          isActive: true,
        },
      })
      expect(createRateRes.status(), 'Create exchange rate fixture').toBe(201)
      const rateBody = await readJsonSafe<{ id?: string }>(createRateRes)
      exchangeRateId = expectId(rateBody?.id, '/api/currencies/exchange-rates')

      const viewer = await createMinimalRoleUser(request, {
        label: 'cur-viewer',
        features: ['currencies.view', 'currencies.rates.view', 'currencies.fetch.view'],
      })
      actors.push(viewer)

      const manager = await createMinimalRoleUser(request, {
        label: 'cur-manager',
        features: [
          'currencies.view',
          'currencies.manage',
          'currencies.rates.view',
          'currencies.rates.manage',
          'currencies.fetch.view',
          'currencies.fetch.manage',
        ],
      })
      actors.push(manager)

      const emptyViewer = await createMinimalRoleUser(request, {
        label: 'cur-empty-viewer',
        features: ['currencies.view', 'currencies.rates.view', 'currencies.fetch.view'],
        organizations: 'fresh',
      })
      actors.push(emptyViewer)

      const pairLabel = `${fromCurrency.code} → ${toCurrency.code}`

      // 1. View-only user: lists load, all manage controls & row actions are hidden, row click does not navigate.
      {
        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await viewer.openSession(page, { locale: 'en' })

          await gotoWithChromeReady(page, `/backend/currencies?search=${encodeURIComponent(fromCurrency.code)}`)
          const currencyRow = page.locator('tbody tr', { hasText: fromCurrency.code }).first()
          await expect(currencyRow).toBeVisible()
          await expect(page.locator('a[href="/backend/currencies/create"]')).toHaveCount(0)
          await expect(currencyRow.getByRole('button', { name: 'Open actions' })).toHaveCount(0)
          await currencyRow.click()
          await expect(page).toHaveURL(/\/backend\/currencies/)

          await gotoWithChromeReady(page, '/backend/exchange-rates')
          const rateRow = page.locator('tbody tr', { hasText: pairLabel }).first()
          await expect(rateRow).toBeVisible()
          await expect(page.locator('a[href="/backend/exchange-rates/create"]')).toHaveCount(0)
          await expect(rateRow.getByRole('button', { name: 'Open actions' })).toHaveCount(0)
          await rateRow.click()
          await expect(page).toHaveURL(/\/backend\/exchange-rates/)
        } finally {
          await context.close()
        }
      }

      // 2. Empty-state view-only user: empty lists do not show Add Currency / Add Exchange Rate CTAs.
      {
        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await emptyViewer.openSession(page, { locale: 'en' })

          await gotoWithChromeReady(page, '/backend/currencies')
          await expect(page.locator('a[href="/backend/currencies/create"]')).toHaveCount(0)

          await gotoWithChromeReady(page, '/backend/exchange-rates')
          await expect(page.locator('a[href="/backend/exchange-rates/create"]')).toHaveCount(0)
        } finally {
          await context.close()
        }
      }

      // 3. Manager user: Add buttons and full row action menus are visible on both lists.
      {
        const context = await browser.newContext()
        try {
          const page = await context.newPage()
          await manager.openSession(page, { locale: 'en' })

          await gotoWithChromeReady(page, `/backend/currencies?search=${encodeURIComponent(fromCurrency.code)}`)
          await expect(page.locator('a[href="/backend/currencies/create"]').first()).toBeVisible()
          const currencyRow = page.locator('tbody tr', { hasText: fromCurrency.code }).first()
          await expect(currencyRow).toBeVisible()
          await currencyRow.getByRole('button', { name: 'Open actions' }).click()
          const currencyMenu = page.getByRole('menu')
          await expect(currencyMenu.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
          await expect(currencyMenu.getByRole('menuitem', { name: 'Set as Base' })).toBeVisible()
          await expect(currencyMenu.getByRole('menuitem', { name: 'Delete' })).toBeVisible()

          await gotoWithChromeReady(page, '/backend/exchange-rates')
          await expect(page.locator('a[href="/backend/exchange-rates/create"]').first()).toBeVisible()
          const rateRow = page.locator('tbody tr', { hasText: pairLabel }).first()
          await expect(rateRow).toBeVisible()
          await rateRow.getByRole('button', { name: 'Open actions' }).click()
          const rateMenu = page.getByRole('menu')
          await expect(rateMenu.getByRole('menuitem', { name: 'Edit' })).toBeVisible()
          await expect(rateMenu.getByRole('menuitem', { name: 'Delete' })).toBeVisible()
        } finally {
          await context.close()
        }
      }
    } finally {
      for (const actor of actors) await actor.cleanup()
      await deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/exchange-rates', exchangeRateId)
      await deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', fromCurrency?.id ?? null)
      await deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', toCurrency?.id ?? null)
    }
  })
})
