import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { bumpRecordViaApi, expectConflictBanner } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { createLinkFixture, deleteCheckoutEntityIfExists, readLink } from './helpers/fixtures'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'audit_logs', 'catalog', 'customers', 'currencies'],
}

type SavedLine = { productId: string; name: string; unitPriceOverride: { amount: string; currencyCode: string } | null; currencyCode: string }

function overrideOf(line: SavedLine): [number, string] | null {
  return line.unitPriceOverride ? [Number(line.unitPriceOverride.amount), line.unitPriceOverride.currencyCode] : null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cartLines(page: Page): Locator {
  return page.getByTestId('checkout-cart-template-line')
}

function saveButton(page: Page): Locator {
  return page.locator('form').getByRole('button', { name: 'Save', exact: true })
}

async function pickComboboxOption(page: Page, combobox: Locator, query: string, optionName: RegExp): Promise<void> {
  await combobox.click()
  await combobox.fill(query)
  await page.getByRole('option', { name: optionName }).first().click()
}

async function addLineWithProduct(page: Page, productTitle: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Add line' }).click()
  const line = cartLines(page).last()
  await pickComboboxOption(page, line.getByRole('combobox').first(), productTitle, new RegExp(escapeRegExp(productTitle)))
  return line
}

async function openLinkEditor(page: Page, linkId: string, expectedLines: number): Promise<void> {
  await page.goto(`/backend/checkout/pay-links/${encodeURIComponent(linkId)}`, { waitUntil: 'domcontentloaded' })
  await expect(cartLines(page)).toHaveCount(expectedLines, { timeout: 20_000 })
}

async function saveAndReturnToList(page: Page): Promise<void> {
  await saveButton(page).click()
  await expect(page).toHaveURL(/\/backend\/checkout\/pay-links(?:\?.*)?$/, { timeout: 20_000 })
}

async function readSavedLines(request: Parameters<typeof readLink>[0], token: string, linkId: string): Promise<SavedLine[]> {
  const link = await readLink(request, token, linkId)
  return ((link as unknown as { cartTemplateLines?: SavedLine[] }).cartTemplateLines ?? [])
}

async function findLinkIdByName(name: string): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from checkout_links where name = $1 and deleted_at is null order by created_at desc limit 1',
      [name],
    )
    return result.rows[0]?.id ?? null
  })
}

async function deleteCartTemplateRows(linkId: string | null): Promise<void> {
  if (!linkId) return
  await withClient(async (client) => {
    await client.query('delete from checkout_link_cart_templates where link_id = $1', [linkId]).catch(() => undefined)
  })
}

/**
 * TC-CHKT-061: the admin link form edits a simple checkout link's cart lines with the link
 * (spec §4.3, D-CH3-3): the pricing group is hidden, lines are created, reordered, repriced and
 * removed in the link's CrudForm and saved in one PUT; a second currency is refused with a field
 * error; a stale save surfaces the record-conflict message (C20: lines are guarded by the link).
 */
test.describe('TC-CHKT-061: link form cart lines', () => {
  test('a line-only UI save preserves the whole persisted record including null settings and sparse customer fields', async ({ page, request }) => {
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const productTitle = `QA Preservation ${stamp}`
    let token: string | null = null
    let productId: string | null = null
    let linkId: string | null = null
    try {
      token = await getAuthToken(request)
      productId = await createProductFixture(request, token, { title: productTitle, sku: `QA-PRESERVE-${stamp}` })
      const input = { name: `QA TC-CHKT-061 preservation ${stamp}`, pricingMode: 'fixed' as const,
        checkoutType: 'simple_checkout', gatewayProviderKey: 'mock', status: 'draft' as const, cartTemplateLines: [] }
      linkId = (await createLinkFixture(request, token, input)).id
      const before = await readLink(request, token, linkId) as unknown as Record<string, unknown>
      expect(before).toMatchObject({ primaryColor: null, secondaryColor: null, backgroundColor: null,
        fixedPriceCurrencyCode: null, customAmountCurrencyCode: null })
      const customerFields = before.customerFieldsSchema as Array<Record<string, unknown>>
      expect(customerFields.length).toBeGreaterThan(0)
      expect(customerFields.every((field) => !Object.hasOwn(field, 'options'))).toBe(true)
      await login(page, 'admin')
      await openLinkEditor(page, linkId, 0)
      const line = await addLineWithProduct(page, productTitle)
      await line.getByRole('spinbutton').fill('3')
      await line.getByLabel('Fixed gross price of line 1').fill('12.34')
      await saveAndReturnToList(page)
      const after = await readLink(request, token, linkId) as unknown as Record<string, unknown>
      const { updatedAt: beforeVersion, cartTemplateLines: beforeLines, ...beforeSettings } = before
      const { updatedAt: afterVersion, cartTemplateLines: afterLines, ...afterSettings } = after
      expect(beforeLines).toEqual([])
      expect(afterLines).toEqual([expect.objectContaining({ productId, quantity: 3,
        unitPriceOverride: { amount: '12.34', currencyCode: 'USD' } })])
      expect(afterVersion).not.toBe(beforeVersion)
      expect(afterSettings).toEqual(beforeSettings)
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
      await deleteCartTemplateRows(linkId)
      await deleteCatalogProductIfExists(request, token, productId)
    }
  })

  test('creates, reorders, reprices and removes cart lines; refuses a second currency; surfaces a conflict', async ({ page, request }) => {
    test.setTimeout(180_000)
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const linkName = `QA TC-CHKT-061 ${stamp}`
    const firstTitle = `QA Beans ${stamp}`
    const secondTitle = `QA Mug ${stamp}`
    let token: string | null = null
    let firstProductId: string | null = null
    let secondProductId: string | null = null
    let linkId: string | null = null

    try {
      token = await getAuthToken(request)
      firstProductId = await createProductFixture(request, token, { title: firstTitle, sku: `QA-BEANS-${stamp}` })
      secondProductId = await createProductFixture(request, token, { title: secondTitle, sku: `QA-MUG-${stamp}` })

      await login(page, 'admin')
      await page.goto('/backend/checkout/pay-links/create', { waitUntil: 'domcontentloaded' })
      await expect(async () => {
        await page.getByRole('button', { name: 'Simple checkout' }).click()
        await expect(page.getByText('Cart lines', { exact: true }).first()).toBeVisible({ timeout: 2_000 })
      }).toPass({ timeout: 30_000 })
      await expect(page.getByRole('button', { name: 'Fixed price' })).toHaveCount(0)
      await expect(page.getByText('Flat rate shipping (net)', { exact: true })).toBeVisible()
      await fillControlledInput(page.getByLabel('Flat rate shipping (net)', { exact: true }), '5.00')
      await fillControlledInput(page.getByLabel('Flat rate tax rate (%)', { exact: true }), '23')

      const firstLine = await addLineWithProduct(page, firstTitle)
      await firstLine.getByLabel('Fixed gross price of line 1').fill('10.00')
      await addLineWithProduct(page, secondTitle)
      await fillControlledInput(page.getByPlaceholder('January consulting session'), linkName)
      const gatewaySelect = page.locator('select:has(option[value="mock"])').first()
      await gatewaySelect.selectOption('mock')
      await expect(gatewaySelect).toHaveValue('mock')

      const createResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/checkout/links')
      await saveButton(page).click()
      const created = await createResponse
      expect(created.status(), 'link create should be 201').toBe(201)
      await expect(page).toHaveURL(/\/backend\/checkout\/pay-links(?:\?.*)?$/, { timeout: 20_000 })
      linkId = await findLinkIdByName(linkName)
      expect(linkId, 'created link id').toBeTruthy()

      const link = await readLink(request, token, linkId!)
      expect((link as unknown as { checkoutType?: string }).checkoutType).toBe('simple_checkout')
      expect(link).toMatchObject({
        flatRateShipping: { amount: '5', currencyCode: 'USD' },
        flatRateShippingTaxRate: '23',
      })
      expect((await readSavedLines(request, token, linkId!)).map((line) => [line.productId, overrideOf(line)])).toEqual([
        [firstProductId, [10, 'USD']],
        [secondProductId, null],
      ])

      await openLinkEditor(page, linkId!, 2)
      await expect(page.getByLabel('Flat rate shipping (net)', { exact: true })).toHaveValue(/^5(?:\.0+)?$/)
      await page.getByLabel('Move line 2 up').click()
      await page.getByLabel('Fixed gross price of line 1').fill('25.50')
      await saveAndReturnToList(page)
      expect((await readSavedLines(request, token, linkId!)).map((line) => [line.productId, overrideOf(line)])).toEqual([
        [secondProductId, [25.5, 'USD']],
        [firstProductId, [10, 'USD']],
      ])

      await openLinkEditor(page, linkId!, 2)
      await expect(cartLines(page).nth(0).getByRole('combobox').first()).toHaveValue(secondTitle)
      await expect(cartLines(page).nth(1).getByRole('combobox').first()).toHaveValue(firstTitle)
      await page.getByLabel('Remove line 2').click()
      await saveAndReturnToList(page)
      expect((await readSavedLines(request, token, linkId!)).map((line) => line.productId)).toEqual([secondProductId])

      await openLinkEditor(page, linkId!, 1)
      const addedLine = await addLineWithProduct(page, firstTitle)
      await pickComboboxOption(page, addedLine.getByRole('combobox').nth(2), 'EUR', /^EUR/)
      await saveButton(page).click()
      await expect(page.getByText('All cart lines must use the same currency.').first()).toBeVisible({ timeout: 20_000 })
      await expect(page).toHaveURL(new RegExp(`/backend/checkout/pay-links/${linkId}`))
      expect((await readSavedLines(request, token, linkId!)).map((line) => [line.productId, line.currencyCode])).toEqual([[secondProductId, 'USD']])

      await openLinkEditor(page, linkId!, 1)
      await bumpRecordViaApi(request, token, `/api/checkout/links/${encodeURIComponent(linkId!)}`, { name: `${linkName} bumped` })
      await page.getByLabel('Fixed gross price of line 1').fill('30.00')
      await saveButton(page).click()
      await expectConflictBanner(page)
      expect((await readSavedLines(request, token, linkId!)).map(overrideOf)).toEqual([[25.5, 'USD']])
    } finally {
      await deleteCheckoutEntityIfExists(request, token, 'links', linkId)
      await deleteCartTemplateRows(linkId)
      await deleteCatalogProductIfExists(request, token, firstProductId)
      await deleteCatalogProductIfExists(request, token, secondProductId)
    }
  })
})
