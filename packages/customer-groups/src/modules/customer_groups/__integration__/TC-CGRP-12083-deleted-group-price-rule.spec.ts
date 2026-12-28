import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures'
import {
  createCustomerGroupFixture,
  deleteCustomerGroupIfExists,
  uniqueCustomerGroupPriority,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['catalog', 'customer_groups', 'currencies'] }

const PRICES_PATH = '/api/catalog/prices'
const PRICE_KINDS_PATH = '/api/catalog/price-kinds'

function uniqueStamp(): string {
  return `${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`
}

async function createPriceKindFixture(
  request: APIRequestContext,
  token: string,
  stamp: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', PRICE_KINDS_PATH, {
    token,
    data: { code: `qa_12083_${stamp}`, title: `QA 12083 Kind ${stamp}` },
  })
  expect(response.status(), 'price-kind fixture create should return 201').toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'price-kind fixture id')
}

async function fetchPriceById(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<Record<string, unknown>> {
  const response = await apiRequest(request, 'GET', `${PRICES_PATH}?ids=${encodeURIComponent(id)}&pageSize=1`, {
    token,
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  const item = (body?.items ?? [])[0]
  expect(item, `price ${id} should exist`).toBeTruthy()
  return item as Record<string, unknown>
}

test.describe('TC-CGRP-12083: catalog price rule editor with soft-deleted customer group (#12083)', () => {
  test('displays translated deleted-group label instead of raw UUID and allows clearing and persisting null', async ({
    page,
    request,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = uniqueStamp()

    let productId: string | null = null
    let priceKindId: string | null = null
    let currencyId: string | null = null
    let customerGroupId: string | null = null
    let priceId: string | null = null

    try {
      productId = await createProductFixture(request, token, {
        title: `QA 12083 Product ${stamp}`,
        sku: `QA-12083-${stamp}`,
      })
      priceKindId = await createPriceKindFixture(request, token, stamp)
      const currency = await createRandomCurrencyFixture(request, token, { name: `QA 12083 Currency ${stamp}` })
      currencyId = currency.id

      customerGroupId = await createCustomerGroupFixture(request, token, {
        code: `qa_12083_grp_${stamp}`,
        name: `QA 12083 Group ${stamp}`,
        priority: uniqueCustomerGroupPriority(),
      })

      const createPriceResponse = await apiRequest(request, 'POST', PRICES_PATH, {
        token,
        data: {
          productId,
          priceKindId,
          currencyCode: currency.code,
          minQuantity: 1,
          unitPriceNet: 42,
          customerGroupId,
        },
      })
      expect(createPriceResponse.status(), 'price create should return 201').toBe(201)
      priceId = expectId((await readJsonSafe<{ id?: string }>(createPriceResponse))?.id, 'price id')

      // Soft-delete the customer group so the price rule now references a deleted group
      await deleteCustomerGroupIfExists(request, token, customerGroupId)

      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'en', url: new URL(page.url()).origin }])
      await page.goto(`/backend/catalog/prices/${priceId}/edit`, { waitUntil: 'domcontentloaded' })

      const groupField = page.locator('[data-crud-field-id="customerGroupId"]')
      const combobox = groupField.getByRole('combobox')
      await expect(combobox).toBeVisible({ timeout: 30_000 })

      // Must show the translated deleted/unknown label instead of the raw UUID
      await expect(combobox).toHaveValue('Deleted or unknown group', { timeout: 15_000 })
      await expect(combobox).not.toHaveValue(customerGroupId!)
      await expect(groupField.getByText(`Unknown group (${customerGroupId})`)).toBeVisible()

      // Clear the deleted group using the combobox clear button and save
      const clearButton = groupField.getByRole('button', { name: /clear/i })
      await expect(clearButton).toBeVisible()
      await clearButton.click()
      await expect(combobox).toHaveValue('')
      await expect(groupField.getByText(`Unknown group (${customerGroupId})`)).toHaveCount(0)

      const updateResponsePromise = page.waitForResponse(
        (response) => new URL(response.url()).pathname === PRICES_PATH && response.request().method() === 'PUT',
      )
      await page.getByRole('button', { name: 'Save' }).last().click()
      const updateResponse = await updateResponsePromise
      expect(updateResponse.status(), 'saving price with cleared customer group should return 200').toBe(200)

      // Verify customerGroupId persisted as null in the API
      const persisted = await fetchPriceById(request, token, priceId)
      expect(persisted.customerGroupId ?? persisted.customer_group_id ?? null).toBeNull()

      // Re-open the edit page and verify the deleted group warning does not return
      await page.goto(`/backend/catalog/prices/${priceId}/edit`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-crud-field-id="customerGroupId"]').getByRole('combobox')).toHaveValue('', {
        timeout: 15_000,
      })
      await expect(page.getByText(`Unknown group (${customerGroupId})`)).toHaveCount(0)
    } finally {
      await deleteGeneralEntityIfExists(request, token, PRICES_PATH, priceId)
      await deleteGeneralEntityIfExists(request, token, PRICE_KINDS_PATH, priceKindId)
      await deleteCatalogProductIfExists(request, token, productId)
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId)
      await deleteCustomerGroupIfExists(request, token, customerGroupId)
    }
  })
})
