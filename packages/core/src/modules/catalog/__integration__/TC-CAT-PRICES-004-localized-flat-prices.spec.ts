import { randomUUID } from 'node:crypto'
import { expect, test as base, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { createRandomCurrencyFixture, deleteCurrenciesEntityIfExists } from '@open-mercato/core/helpers/integration/currenciesFixtures'

const PRICES = '/api/catalog/prices'
const PRICE_KINDS = '/api/catalog/price-kinds'
const PRICE_LIST_URL = /\/backend\/catalog\/prices(\?.*)?$/
const field = (page: Page, id: string) => page.locator(`[data-crud-field-id="${id}"] input`)
const save = (page: Page) => page.locator('button[type="submit"]').last().click()

type PriceRow = Record<string, unknown>
type PriceFixtures = {
  title: string
  currencyCode: string
  rememberPrice: (id: string) => void
  seedPrice: () => Promise<string>
  readPrice: () => Promise<PriceRow>
  changePrice: (id: string) => Promise<void>
}

const test = base.extend<{ priceFixtures: PriceFixtures }>({
  priceFixtures: async ({ request }, provideFixture) => {
    const token = await getAuthToken(request, 'admin')
    const title = `Decimal${randomUUID().replace(/-/g, '')}`
    let productId: string | null = null
    let kindId: string | null = null
    let currencyId: string | null = null
    let priceId: string | null = null
    try {
      productId = await createProductFixture(request, token, { title, sku: title })
      const kind = await apiRequest(request, 'POST', PRICE_KINDS, {
        token, data: { code: title.toLowerCase(), title, displayMode: 'excluding-tax' },
      })
      expect(kind.status()).toBe(201)
      kindId = expectId((await readJsonSafe<{ id?: string }>(kind))?.id, 'price-kind fixture id')
      const currency = await createRandomCurrencyFixture(request, token, { name: title })
      currencyId = currency.id
      await provideFixture({
        title,
        currencyCode: currency.code,
        rememberPrice: (id) => { priceId = id },
        seedPrice: async () => {
          const response = await apiRequest(request, 'POST', PRICES, {
            token,
            data: {
              productId, priceKindId: kindId, currencyCode: currency.code,
              unitPriceNet: '12.5', unitPriceGross: '15.38', taxRate: 23.04,
            },
          })
          expect(response.status()).toBe(201)
          const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'seeded price id')
          priceId = id
          return id
        },
        readPrice: async () => {
          const response = await apiRequest(request, 'GET', `${PRICES}?ids=${priceId}&pageSize=1`, { token })
          expect(response.status()).toBe(200)
          const body = await readJsonSafe<{ items: PriceRow[] }>(response)
          expect(body?.items).toHaveLength(1)
          return body!.items[0]
        },
        changePrice: async (id) => {
          const response = await apiRequest(request, 'PUT', PRICES, {
            token, data: { id, unitPriceNet: '7.5', unitPriceGross: '9.23' },
          })
          expect(response.status()).toBe(200)
        },
      })
    } finally {
      if (!priceId && productId) {
        const response = await apiRequest(request, 'GET', `${PRICES}?productId=${productId}&pageSize=100`, { token })
        const body = await readJsonSafe<{ items?: { id: string }[] }>(response)
        for (const row of body?.items ?? []) await deleteGeneralEntityIfExists(request, token, PRICES, row.id)
      }
      await deleteGeneralEntityIfExists(request, token, PRICES, priceId)
      await deleteGeneralEntityIfExists(request, token, PRICE_KINDS, kindId)
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId)
      await deleteCatalogProductIfExists(request, token, productId)
    }
  },
})

function amount(row: PriceRow, suffix: 'net' | 'gross') {
  return row[`unit_price_${suffix}`] ?? row[suffix === 'net' ? 'unitPriceNet' : 'unitPriceGross']
}

async function pick(page: Page, id: string, query: string, label: RegExp) {
  const input = page.locator(`[data-crud-field-id="${id}"]`).getByRole('combobox')
  await input.click()
  await input.fill(query)
  await page.getByRole('option', { name: label }).first().click()
}

async function openForm(page: Page, locale: string, formUrl: string) {
  await login(page, 'admin')
  await page.context().addCookies([{ name: 'locale', value: locale, url: new URL(page.url()).origin }])
  await page.goto(formUrl, { waitUntil: 'domcontentloaded' })
}

async function openSeededEditForm(page: Page, locale: string, fixtures: PriceFixtures) {
  const priceId = await fixtures.seedPrice()
  const editUrl = `/backend/catalog/prices/${priceId}/edit`
  await openForm(page, locale, editUrl)
  await expect(field(page, 'unitPriceNet')).toHaveValue(/^12\.50*$/)
  return { priceId, editUrl }
}

function waitForPriceSave(page: Page, method: 'POST' | 'PUT') {
  return page.waitForResponse(response => response.request().method() === method && new URL(response.url()).pathname === PRICES)
}

for (const locale of ['pl', 'en']) {
  test(`creates a flat price with locale decimals (${locale})`, async ({ page, priceFixtures }) => {
    await openForm(page, locale, '/backend/catalog/prices/create')
    await pick(page, 'productId', priceFixtures.title, new RegExp(priceFixtures.title))
    await pick(page, 'priceKindId', '', new RegExp(priceFixtures.title))
    await pick(page, 'currencyCode', priceFixtures.currencyCode, new RegExp(`^${priceFixtures.currencyCode}`))
    await field(page, 'unitPriceNet').fill(locale === 'pl' ? '12,50' : '12.50')
    await field(page, 'unitPriceGross').fill(locale === 'pl' ? '15,38' : '15.38')
    await field(page, 'taxRate').fill('23.04')
    const createdPromise = waitForPriceSave(page, 'POST')
    await save(page)
    const created = await createdPromise
    expect(created.status()).toBe(201)
    priceFixtures.rememberPrice(expectId((await created.json() as { id?: string }).id, 'created price id'))
    await expect(page).toHaveURL(PRICE_LIST_URL)
    const row = await priceFixtures.readPrice()
    expect(Number(amount(row, 'net'))).toBe(12.5)
    expect(Number(amount(row, 'gross'))).toBe(15.38)
  })

  test(`rejects invalid flat-price edits without changing stored prices (${locale})`, async ({ page, priceFixtures }) => {
    await openSeededEditForm(page, locale, priceFixtures)
    const before = await priceFixtures.readPrice()
    const error = locale === 'pl' ? 'Podaj poprawną, nieujemną cenę.' : 'Provide a valid non-negative price.'
    for (const invalid of ['12,3,4', '-1', '1 2']) {
      await field(page, 'unitPriceNet').fill(invalid)
      await field(page, 'unitPriceGross').fill('999')
      await save(page)
      await expect(page.getByText(error).first()).toBeVisible()
      expect(await priceFixtures.readPrice()).toEqual(before)
    }
  })

  for (const [net, gross] of [['21,25', '26,146'], ['1.500', '1.8456'], ['0', '0']]) {
    test(`updates and reloads flat prices ${net} and ${gross} (${locale})`, async ({ page, priceFixtures }) => {
      const { editUrl } = await openSeededEditForm(page, locale, priceFixtures)
      await field(page, 'unitPriceNet').fill(net)
      await field(page, 'unitPriceGross').fill(gross)
      const updatedPromise = waitForPriceSave(page, 'PUT')
      await save(page)
      expect((await updatedPromise).status()).toBe(200)
      await expect(page).toHaveURL(PRICE_LIST_URL)
      const row = await priceFixtures.readPrice()
      expect(Number(amount(row, 'net'))).toBe(Number(net.replace(',', '.')))
      expect(Number(amount(row, 'gross'))).toBe(Number(gross.replace(',', '.')))
      await page.goto(editUrl, { waitUntil: 'domcontentloaded' })
      await expect(field(page, 'unitPriceNet')).toHaveValue(String(amount(row, 'net')))
    })
  }

  test(`rejects a stale flat-price edit without overwriting newer values (${locale})`, async ({ page, priceFixtures }) => {
    const { priceId } = await openSeededEditForm(page, locale, priceFixtures)
    await priceFixtures.changePrice(priceId)
    const beforeStale = await priceFixtures.readPrice()
    await field(page, 'unitPriceNet').fill('88,50')
    const stalePromise = waitForPriceSave(page, 'PUT')
    await save(page)
    expect((await stalePromise).status()).toBe(409)
    await expect(page.getByTestId('record-conflict-banner')).toBeVisible()
    expect(await priceFixtures.readPrice()).toEqual(beforeStale)
  })
}
