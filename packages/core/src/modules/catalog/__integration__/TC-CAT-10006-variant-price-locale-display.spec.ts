import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  OMNIBUS_ACTOR_PASSWORD,
  PRICES_PATH,
  PRODUCTS_PATH,
  cleanupOmnibusTenantActor,
  createOmnibusProductFixture,
  createOmnibusTenantActor,
  uniqueStamp,
  type OmnibusTenantActor,
} from './omnibusHelpers'

const VARIANTS_PATH = '/api/catalog/variants'
const PRICE_KINDS_PATH = '/api/catalog/price-kinds'
const HIGH_PRECISION_PRICE = '12345678901234.123456789012345678'

type PriceRow = {
  id: string
  price_kind_id?: string
  priceKindId?: string
  unit_price_gross?: string
  unitPriceGross?: string
  unit_price_net?: string
  unitPriceNet?: string
}

async function listVariantPrices(request: APIRequestContext, token: string, variantId: string): Promise<PriceRow[]> {
  const response = await apiRequest(request, 'GET', `${PRICES_PATH}?variantId=${encodeURIComponent(variantId)}&pageSize=100`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: PriceRow[] }>(response)
  return Array.isArray(body?.items) ? body.items : []
}

async function createPriceKind(
  request: APIRequestContext,
  token: string,
  data: { code: string; title: string; currencyCode: string; displayMode: 'including-tax' | 'excluding-tax' },
): Promise<string> {
  const response = await apiRequest(request, 'POST', PRICE_KINDS_PATH, { token, data })
  expect(response.status()).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `price kind ${data.code}`)
}

async function saveVariant(page: Page, locale: 'en' | 'pl'): Promise<void> {
  const saved = page.waitForResponse((response) => response.url().includes(VARIANTS_PATH) && response.request().method() === 'PUT')
  await page.getByRole('button', { name: locale === 'pl' ? 'Zapisz zmiany' : 'Save changes', exact: true }).last().click()
  expect((await saved).status()).toBe(200)
  await expect(page).toHaveURL(/\/backend\/catalog\/products\/[^/]+(?:[?#].*)?$/, { timeout: 20_000 })
}

for (const locale of ['pl', 'en'] as const) {
  const sep = locale === 'pl' ? ',' : '.'

  test.describe(`TC-CAT-10006: variant price locale display (${locale})`, () => {
    let adminToken: string
    let actor: OmnibusTenantActor | null = null
    let productId: string | null = null
    let variantId: string | null = null
    const priceKindIds: string[] = []
    const priceIds: string[] = []
    let titles: Record<'plnSaved' | 'plnEmpty' | 'jpyFraction' | 'kwdEmpty' | 'kwdSaved' | 'precise', string>

    test.beforeAll(async ({ request }) => {
      adminToken = await getAuthToken(request, 'superadmin')
      const stamp = uniqueStamp()
      const slug = stamp.replace(/[^a-z0-9]+/gi, '_').toLowerCase()
      actor = await createOmnibusTenantActor(request, adminToken, stamp, ['catalog.*', 'sales.*'])
      productId = await createOmnibusProductFixture(request, actor.token, stamp)

      const variantRes = await apiRequest(request, 'POST', VARIANTS_PATH, {
        token: actor.token,
        data: { productId, name: `Locale Variant ${stamp}`, sku: `LOC-10006-${stamp}`, isDefault: true },
      })
      expect(variantRes.status()).toBe(201)
      variantId = expectId((await readJsonSafe<{ id?: string }>(variantRes))?.id, 'variant id')

      titles = {
        plnSaved: `PLN Saved ${stamp}`,
        plnEmpty: `PLN Empty ${stamp}`,
        jpyFraction: `JPY Fraction ${stamp}`,
        kwdEmpty: `KWD Empty ${stamp}`,
        kwdSaved: `KWD Saved ${stamp}`,
        precise: `Precise ${stamp}`,
      }

      const plnSavedId = await createPriceKind(request, actor.token, {
        code: `pln_saved_${slug}`, title: titles.plnSaved, currencyCode: 'PLN', displayMode: 'including-tax',
      })
      const plnEmptyId = await createPriceKind(request, actor.token, {
        code: `pln_empty_${slug}`, title: titles.plnEmpty, currencyCode: 'PLN', displayMode: 'including-tax',
      })
      const jpyFractionId = await createPriceKind(request, actor.token, {
        code: `jpy_frac_${slug}`, title: titles.jpyFraction, currencyCode: 'JPY', displayMode: 'excluding-tax',
      })
      const kwdEmptyId = await createPriceKind(request, actor.token, {
        code: `kwd_empty_${slug}`, title: titles.kwdEmpty, currencyCode: 'KWD', displayMode: 'excluding-tax',
      })
      const kwdSavedId = await createPriceKind(request, actor.token, {
        code: `kwd_saved_${slug}`, title: titles.kwdSaved, currencyCode: 'KWD', displayMode: 'excluding-tax',
      })
      const preciseId = await createPriceKind(request, actor.token, {
        code: `precise_${slug}`, title: titles.precise, currencyCode: 'PLN', displayMode: 'excluding-tax',
      })
      priceKindIds.push(plnSavedId, plnEmptyId, jpyFractionId, kwdEmptyId, kwdSavedId, preciseId)

      const seedPrices = [
        { priceKindId: plnSavedId, currencyCode: 'PLN', unitPriceGross: '246.0000' },
        { priceKindId: jpyFractionId, currencyCode: 'JPY', unitPriceNet: '246.5000' },
        { priceKindId: kwdSavedId, currencyCode: 'KWD', unitPriceNet: '246.0000' },
        { priceKindId: preciseId, currencyCode: 'PLN', unitPriceNet: HIGH_PRECISION_PRICE },
      ]
      for (const entry of seedPrices) {
        const res = await apiRequest(request, 'POST', PRICES_PATH, {
          token: actor.token,
          data: { productId, variantId, taxRate: 0, ...entry },
        })
        expect(res.status()).toBe(201)
        priceIds.push(expectId((await readJsonSafe<{ id?: string }>(res))?.id, 'seeded price id'))
      }
    })

    test.afterAll(async ({ request }) => {
      try {
        if (actor) {
          if (variantId) {
            const response = await apiRequest(request, 'GET', `${PRICES_PATH}?variantId=${encodeURIComponent(variantId)}&pageSize=100`, { token: actor.token })
            const remaining = response.ok() ? await readJsonSafe<{ items?: PriceRow[] }>(response) : null
            for (const row of remaining?.items ?? []) await deleteGeneralEntityIfExists(request, actor.token, PRICES_PATH, row.id)
          }
          for (const id of priceIds) await deleteGeneralEntityIfExists(request, actor.token, PRICES_PATH, id)
          await deleteGeneralEntityIfExists(request, actor.token, VARIANTS_PATH, variantId)
          await deleteGeneralEntityIfExists(request, actor.token, PRODUCTS_PATH, productId)
          for (const id of priceKindIds) await deleteGeneralEntityIfExists(request, actor.token, PRICE_KINDS_PATH, id)
        }
      } finally {
        await cleanupOmnibusTenantActor(request, adminToken, actor)
      }
    })

    test.beforeEach(async ({ page, baseURL }) => {
      const loginRes = await page.request.post('/api/auth/login', {
        form: { email: actor!.email, password: OMNIBUS_ACTOR_PASSWORD },
      })
      expect(loginRes.ok()).toBe(true)
      await page.context().addCookies([
        { name: 'om_selected_tenant', value: actor!.tenantId, url: baseURL! },
        { name: 'om_selected_org', value: actor!.organizationId, url: baseURL! },
        { name: 'locale', value: locale, url: baseURL! },
        { name: 'om_demo_notice_ack', value: 'ack', url: baseURL! },
        { name: 'om_cookie_notice_ack', value: 'ack', url: baseURL! },
        { name: 'om_feedback_suppress', value: '1', url: baseURL! },
      ])
    })

    test('displays localized prices and placeholders, preserves precision, and round-trips edits', async ({ page, request }) => {
      const variantUrl = `/backend/catalog/products/${productId}/variants/${variantId}`
      await page.goto(variantUrl, { waitUntil: 'domcontentloaded' })

      const plnSavedInput = page.getByLabel(titles.plnSaved, { exact: true })
      const plnEmptyInput = page.getByLabel(titles.plnEmpty, { exact: true })
      const jpyFractionInput = page.getByLabel(titles.jpyFraction, { exact: true })
      const kwdEmptyInput = page.getByLabel(titles.kwdEmpty, { exact: true })
      const kwdSavedInput = page.getByLabel(titles.kwdSaved, { exact: true })
      const preciseInput = page.getByLabel(titles.precise, { exact: true })

      await expect(plnSavedInput).toHaveValue(`246${sep}00`, { timeout: 20_000 })
      await expect(plnSavedInput).toHaveAttribute('placeholder', `0${sep}00`)
      await expect(plnEmptyInput).toHaveValue('')
      await expect(plnEmptyInput).toHaveAttribute('placeholder', `0${sep}00`)
      await expect(jpyFractionInput).toHaveValue(`246${sep}5`)
      await expect(jpyFractionInput).toHaveAttribute('placeholder', '0')
      await expect(kwdEmptyInput).toHaveValue('')
      await expect(kwdEmptyInput).toHaveAttribute('placeholder', `0${sep}000`)
      await expect(kwdSavedInput).toHaveValue(`246${sep}000`)
      await expect(preciseInput).toHaveValue(HIGH_PRECISION_PRICE.replace('.', sep))

      // Edit one price with locale format, blur to verify padding, and leave high-precision untouched.
      await plnSavedInput.fill(`245${sep}5`)
      await plnSavedInput.blur()
      await expect(plnSavedInput).toHaveValue(`245${sep}50`)

      // Clearing a field keeps it empty on blur instead of snapping back to 0.
      await plnEmptyInput.fill(`12${sep}34`)
      await plnEmptyInput.fill('')
      await plnEmptyInput.blur()
      await expect(plnEmptyInput).toHaveValue('')

      await saveVariant(page, locale)

      const rows = await listVariantPrices(request, actor!.token, variantId!)
      const byKind = new Map(rows.map((row) => [row.price_kind_id ?? row.priceKindId, row]))
      expect(byKind.get(priceKindIds[0])?.unit_price_gross ?? byKind.get(priceKindIds[0])?.unitPriceGross).toBe('245.5')
      expect(byKind.get(priceKindIds[1])).toBeUndefined()
      expect(byKind.get(priceKindIds[2])?.unit_price_net ?? byKind.get(priceKindIds[2])?.unitPriceNet).toBe('246.5')
      expect(byKind.get(priceKindIds[3])).toBeUndefined()
      expect(byKind.get(priceKindIds[4])?.unit_price_net ?? byKind.get(priceKindIds[4])?.unitPriceNet).toBe('246')
      expect(byKind.get(priceKindIds[5])?.unit_price_net ?? byKind.get(priceKindIds[5])?.unitPriceNet).toBe(HIGH_PRECISION_PRICE)

      await page.goto(variantUrl, { waitUntil: 'domcontentloaded' })
      await expect(plnSavedInput).toHaveValue(`245${sep}50`, { timeout: 20_000 })
      await expect(plnEmptyInput).toHaveValue('')
      await expect(jpyFractionInput).toHaveValue(`246${sep}5`)
      await expect(kwdEmptyInput).toHaveValue('')
      await expect(kwdSavedInput).toHaveValue(`246${sep}000`)
      await expect(preciseInput).toHaveValue(HIGH_PRECISION_PRICE.replace('.', sep))
    })
  })
}
