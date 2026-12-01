import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { createRandomCurrencyFixture, deleteCurrenciesEntityIfExists } from '@open-mercato/core/helpers/integration/currenciesFixtures'

const PRICES = '/api/catalog/prices'
const field = (page: Page, id: string) => page.locator(`[data-crud-field-id="${id}"] input`)
const save = (page: Page) => page.locator('button[type="submit"]').last().click()

async function pick(page: Page, id: string, query: string, label: RegExp) {
  const input = page.locator(`[data-crud-field-id="${id}"]`).getByRole('combobox')
  await input.click()
  await input.fill(query)
  await page.getByRole('option', { name: label }).first().click()
}

type PriceSetup = {
  token: string
  title: string
  productId: string
  kindId: string
  currencyCode: string
}

const test = base.extend<{ priceSetup: PriceSetup; priceId: string }>({
  priceSetup: async ({ request }, use) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().replace(/-/g, '')
    const title = `Decimal${stamp}`
    let productId: string | null = null
    let kindId: string | null = null
    let currencyId: string | null = null
    try {
      productId = await createProductFixture(request, token, { title, sku: title })
      const kind = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
        token, data: { code: title.toLowerCase(), title, displayMode: 'excluding-tax' },
      })
      expect(kind.status()).toBe(201)
      kindId = expectId((await readJsonSafe<{ id?: string }>(kind))?.id, 'price-kind fixture id')
      const currency = await createRandomCurrencyFixture(request, token, { name: title })
      currencyId = currency.id
      await use({ token, title, productId, kindId, currencyCode: currency.code })
    } finally {
      if (productId) {
        const response = await apiRequest(request, 'GET', `${PRICES}?productId=${productId}&pageSize=100`, { token })
        const body = await readJsonSafe<{ items?: { id: string }[] }>(response)
        for (const row of body?.items ?? []) await deleteGeneralEntityIfExists(request, token, PRICES, row.id)
      }
      await deleteGeneralEntityIfExists(request, token, '/api/catalog/price-kinds', kindId)
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId)
      await deleteCatalogProductIfExists(request, token, productId)
    }
  },
  priceId: async ({ request, priceSetup }, use) => {
    const { token, productId, kindId, currencyCode } = priceSetup
    const response = await apiRequest(request, 'POST', PRICES, {
      token, data: { productId, priceKindId: kindId, currencyCode, unitPriceNet: '12.5', unitPriceGross: '15.38', taxRate: '23.04', minQuantity: 1 },
    })
    expect(response.status()).toBe(201)
    await use(expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'price fixture id'))
  },
})

async function readPrice(request: APIRequestContext, token: string, priceId: string) {
  const response = await apiRequest(request, 'GET', `${PRICES}?ids=${priceId}&pageSize=1`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items: Record<string, unknown>[] }>(response)
  expect(body?.items).toHaveLength(1)
  return body!.items[0]
}

const amount = (row: Record<string, unknown>, suffix: 'net' | 'gross') => Number(row[`unit_price_${suffix}`] ?? row[suffix === 'net' ? 'unitPriceNet' : 'unitPriceGross'])

for (const locale of ['pl', 'en']) {
  test.describe(`flat price rules (${locale})`, () => {
    test.beforeEach(async ({ page }) => {
      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: locale, url: new URL(page.url()).origin }])
    })

    test('creates a price with localized decimals', async ({ page, request, priceSetup }) => {
      const { token, title, currencyCode } = priceSetup
      await page.goto('/backend/catalog/prices/create')
      await pick(page, 'productId', title, new RegExp(title))
      await pick(page, 'priceKindId', '', new RegExp(title))
      await pick(page, 'currencyCode', currencyCode, new RegExp(`^${currencyCode}`))
      await field(page, 'unitPriceNet').fill(locale === 'pl' ? '12,50' : '12.50')
      await field(page, 'unitPriceGross').fill(locale === 'pl' ? '15,38' : '15.38')
      await field(page, 'taxRate').fill('23.04')
      const createdPromise = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === PRICES)
      await save(page)
      const created = await createdPromise
      expect(created.status()).toBe(201)
      const priceId = expectId((await created.json() as { id?: string }).id, 'created price id')
      await expect(page).toHaveURL(/\/backend\/catalog\/prices(\?.*)?$/)

      const row = await readPrice(request, token, priceId)
      expect(amount(row, 'net')).toBe(12.5)
      expect(amount(row, 'gross')).toBe(15.38)
    })

    test('rejects invalid edits without changing the saved price', async ({ page, request, priceSetup, priceId }) => {
      const { token } = priceSetup
      await page.goto(`/backend/catalog/prices/${priceId}/edit`)
      await expect(field(page, 'unitPriceNet')).toHaveValue(/^12\.50*$/)
      for (const invalid of ['12,3,4', '-1', '1 2']) {
        const before = await readPrice(request, token, priceId)
        await field(page, 'unitPriceNet').fill(invalid)
        await field(page, 'unitPriceGross').fill('999')
        await save(page)
        await expect(page.getByText(locale === 'pl' ? 'Podaj poprawną, nieujemną cenę.' : 'Provide a valid non-negative price.').first()).toBeVisible()
        expect(await readPrice(request, token, priceId)).toEqual(before)
      }
    })

    for (const [net, gross] of [['21,25', '26,146'], ['1.500', '1.8456'], ['0', '0']]) {
      test(`persists decimal amounts ${net} and ${gross}`, async ({ page, request, priceSetup, priceId }) => {
        const { token } = priceSetup
        const editUrl = `/backend/catalog/prices/${priceId}/edit`
        await page.goto(editUrl)
        await expect(field(page, 'unitPriceNet')).toHaveValue(/^12\.50*$/)
        await field(page, 'unitPriceNet').fill(net)
        await field(page, 'unitPriceGross').fill(gross)
        const updatedPromise = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === PRICES)
        await save(page)
        expect((await updatedPromise).status()).toBe(200)
        await expect(page).toHaveURL(/\/backend\/catalog\/prices(\?.*)?$/)
        const row = await readPrice(request, token, priceId)
        expect(amount(row, 'net')).toBe(Number(net.replace(',', '.')))
        expect(amount(row, 'gross')).toBe(Number(gross.replace(',', '.')))
        await page.goto(editUrl)
        await expect(field(page, 'unitPriceNet')).toHaveValue(String(row.unit_price_net ?? row.unitPriceNet))
      })
    }

    test('reports concurrent price changes and preserves the newer price', async ({ page, request, priceSetup, priceId }) => {
      const { token } = priceSetup
      await page.goto(`/backend/catalog/prices/${priceId}/edit`)
      await expect(field(page, 'unitPriceNet')).toHaveValue(/^12\.50*$/)
      const bumped = await apiRequest(request, 'PUT', PRICES, { token, data: { id: priceId, unitPriceNet: '7.5', unitPriceGross: '9.23' } })
      expect(bumped.status()).toBe(200)
      const beforeStale = await readPrice(request, token, priceId)
      await field(page, 'unitPriceNet').fill('88,50')
      const stalePromise = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === PRICES)
      await save(page)
      expect((await stalePromise).status()).toBe(409)
      await expect(page.getByTestId('record-conflict-banner')).toBeVisible()
      expect(await readPrice(request, token, priceId)).toEqual(beforeStale)
    })
  })
}
