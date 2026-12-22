import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * TC-SALES-14013: Regression coverage for issue #14013.
 *
 * Saving across sibling tabs on `/backend/sales/documents/<id>?kind=order` without
 * reloading the page must keep both the document guard session and the parent
 * order's `updatedAt` synchronized:
 *   1. Addresses -> Shipments (with shipping cost adjustment) must NOT trigger a
 *      false 409 "changed by another user" conflict.
 *   2. Adjustments -> Addresses -> Payments -> Addresses must NOT trigger a
 *      false 409 conflict.
 *   3. A genuine out-of-band concurrent edit MUST still surface a 409 conflict.
 *
 * Self-contained: creates its own fixtures via API and cleans them up in `finally`.
 */

async function getOrderUpdatedAt(
  request: APIRequestContext,
  token: string,
  orderId: string,
): Promise<string | null> {
  const res = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`, { token })
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(res)
  const row = body?.items?.find((item) => item.id === orderId) ?? body?.items?.[0] ?? null
  const raw = row?.updated_at ?? row?.updatedAt
  return typeof raw === 'string' && raw.length > 0 ? new Date(Date.parse(raw)).toISOString() : null
}

function buildScopeCookieFromToken(token: string): string | null {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      orgId?: string | null
      tenantId?: string | null
    }
    const cookies: string[] = []
    if (typeof payload.orgId === 'string' && payload.orgId.length > 0) {
      cookies.push(`om_selected_org=${encodeURIComponent(payload.orgId)}`)
    }
    if (typeof payload.tenantId === 'string' && payload.tenantId.length > 0) {
      cookies.push(`om_selected_tenant=${encodeURIComponent(payload.tenantId)}`)
    }
    return cookies.length > 0 ? cookies.join('; ') : null
  } catch {
    return null
  }
}

test.describe('TC-SALES-14013: sales document tabs keep lock state and updatedAt synchronized', () => {
  test.describe.configure({ timeout: 180_000 })

  test('Addresses -> Shipments (with shipping adjustment) succeeds without reload or false 409 conflict', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = Date.now()
    const methodName = `QA14013 Ship ${suffix}`
    let methodId: string | null = null
    let orderId: string | null = null

    try {
      const methodRes = await apiRequest(request, 'POST', '/api/sales/shipping-methods', {
        token: adminToken,
        data: {
          name: methodName,
          code: `qa14013-${suffix}`,
          baseRateNet: 50,
          baseRateGross: 50,
          currencyCode: 'PLN',
          isActive: true,
        },
      })
      expect(methodRes.status()).toBe(201)
      methodId = expectId((await methodRes.json() as { id?: unknown }).id, 'Expected shipping method id')

      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: {
          currencyCode: 'PLN',
          lines: [{ currencyCode: 'PLN', name: `Item ${suffix}`, quantity: 2, unitPriceNet: 100, unitPriceGross: 100 }],
        },
      })
      expect(orderRes.status()).toBe(201)
      orderId = expectId((await orderRes.json() as { id?: unknown }).id, 'Expected order id')

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`)
      await expect(page.getByRole('button', { name: 'Addresses', exact: true })).toBeVisible({ timeout: 30_000 })

      // Step 1: Save a new custom shipping address on the Addresses tab.
      await page.getByRole('button', { name: 'Addresses', exact: true }).click()
      await page.getByLabel('Define new address').first().click()
      await page.getByPlaceholder(/Address line 1|Street/i).first().fill(`Marszalkowska ${suffix}`)
      await page.getByPlaceholder('City').first().fill('Warszawa')

      const addressSaved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/orders' && response.request().method() === 'PUT',
        { timeout: 30_000 },
      )
      await page.getByRole('button', { name: 'Update addresses', exact: true }).click()
      expect((await addressSaved).status()).toBe(200)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(page.getByText(/changed by another user|został zmieniony przez innego użytkownika/i)).toBeHidden()
      await expect(page.getByRole('button', { name: 'Update addresses', exact: true })).toBeEnabled()

      // Step 2: Immediately switch to Shipments (without reload) and create a shipment with shipping cost adjustment.
      await page.getByRole('button', { name: 'Shipments', exact: true }).click()
      await page.getByRole('button', { name: 'Add shipment', exact: true }).first().click()
      const shipmentDialog = page.getByRole('dialog', { name: 'Add shipment' })
      await shipmentDialog.locator('[data-crud-field-id="shipmentNumber"] input').fill(`SHP-14013-${suffix}`)
      await shipmentDialog.getByRole('option', { name: new RegExp(methodName) }).click({ timeout: 20_000 })
      await shipmentDialog.locator('[data-crud-field-id="items"] input').first().fill('1')
      await expect(shipmentDialog.getByRole('switch', { name: /shipping cost adjustment/i })).toBeChecked()

      const shipmentSaved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/shipments' && response.request().method() === 'POST',
        { timeout: 30_000 },
      )
      const adjustmentSaved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/order-adjustments' && response.request().method() === 'POST',
        { timeout: 30_000 },
      )
      await shipmentDialog.getByRole('button', { name: /^Save/ }).click()
      expect((await shipmentSaved).status()).toBe(201)
      expect((await adjustmentSaved).status()).toBe(201)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(page.getByText(/changed by another user|został zmieniony przez innego użytkownika/i)).toBeHidden()
      await expect(shipmentDialog).toBeHidden()
      await expect(page.getByText(`SHP-14013-${suffix}`)).toBeVisible()
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/shipping-methods', methodId)
    }
  })

  test('Adjustments -> Addresses -> Payments -> Addresses succeeds without reload, while real concurrent edit still 409s', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = Date.now()
    let orderId: string | null = null

    try {
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: {
          currencyCode: 'PLN',
          shippingAddressSnapshot: {
            addressLine1: `Initial St ${suffix}`,
            city: 'Krakow',
            postalCode: '30-001',
            country: 'PL',
          },
          lines: [{ currencyCode: 'PLN', name: `Prod ${suffix}`, quantity: 1, unitPriceNet: 100, unitPriceGross: 100 }],
        },
      })
      expect(orderRes.status()).toBe(201)
      orderId = expectId((await orderRes.json() as { id?: unknown }).id, 'Expected order id')

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${orderId}?kind=order`)
      await expect(page.getByRole('button', { name: 'Adjustments', exact: true })).toBeVisible({ timeout: 30_000 })

      // Step 1: Add an adjustment on the Adjustments tab.
      await page.getByRole('button', { name: 'Adjustments', exact: true }).click()
      await page.getByRole('button', { name: 'Add adjustment', exact: true }).first().click()
      const adjDialog = page.getByRole('dialog', { name: 'Add adjustment' })
      await adjDialog.locator('[data-crud-field-id="label"] input').fill(`Fee ${suffix}`)
      await adjDialog.locator('[data-crud-field-id="amountNet"] input').fill('10')

      const adjSaved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/order-adjustments' && response.request().method() === 'POST',
        { timeout: 30_000 },
      )
      await adjDialog.getByRole('button', { name: 'Add adjustment', exact: true }).click()
      expect((await adjSaved).status()).toBe(201)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(adjDialog).toBeHidden()

      // Step 2: Immediately switch to Addresses (without reload) and edit address line 2 -> save.
      await page.getByRole('button', { name: 'Addresses', exact: true }).click()
      await page.getByPlaceholder(/Address line 2|Additional address details/i).first().fill(`Apt ${suffix}`)

      const addressAfterAdj = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/orders' && response.request().method() === 'PUT',
        { timeout: 30_000 },
      )
      await page.getByRole('button', { name: 'Update addresses', exact: true }).click()
      expect((await addressAfterAdj).status()).toBe(200)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(page.getByText(/changed by another user|został zmieniony przez innego użytkownika/i)).toBeHidden()
      await expect(page.getByRole('button', { name: 'Update addresses', exact: true })).toBeEnabled()

      // Step 3: Immediately switch to Payments (without reload) and add a payment -> save.
      await page.getByRole('button', { name: 'Payments', exact: true }).click()
      await page.getByRole('button', { name: 'Add payment', exact: true }).first().click()
      const paymentDialog = page.getByRole('dialog', { name: 'Add payment' })
      await paymentDialog.locator('[data-crud-field-id="amount"] input').fill('25')

      const paymentSaved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/payments' && response.request().method() === 'POST',
        { timeout: 30_000 },
      )
      await paymentDialog.getByRole('button', { name: /Save|Add/i }).last().click()
      expect((await paymentSaved).status()).toBe(201)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(paymentDialog).toBeHidden()

      // Step 4: Switch back to Addresses and verify another own save still succeeds cleanly.
      await page.getByRole('button', { name: 'Addresses', exact: true }).click()
      await page.getByPlaceholder(/Address line 2|Additional address details/i).first().fill(`Apt-2-${suffix}`)
      const addressAfterPayment = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/orders' && response.request().method() === 'PUT',
        { timeout: 30_000 },
      )
      await page.getByRole('button', { name: 'Update addresses', exact: true }).click()
      expect((await addressAfterPayment).status()).toBe(200)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(page.getByRole('button', { name: 'Update addresses', exact: true })).toBeEnabled()

      // Step 5 (negative control): An out-of-band concurrent edit by another user MUST still conflict.
      const currentVersion = await getOrderUpdatedAt(request, adminToken, orderId)
      const scopeCookie = buildScopeCookieFromToken(adminToken)
      expect(currentVersion).toBeTruthy()
      const concurrentEdit = await apiRequest(request, 'POST', '/api/sales/order-adjustments', {
        token: superadminToken,
        headers: {
          ...(scopeCookie ? { cookie: scopeCookie } : {}),
          [OPTIMISTIC_LOCK_HEADER_NAME]: currentVersion ?? '',
        },
        data: {
          orderId,
          scope: 'order',
          kind: 'custom',
          label: `Concurrent ${suffix}`,
          amountNet: 5,
          amountGross: 5,
          currencyCode: 'PLN',
        },
      })
      expect(concurrentEdit.status()).toBe(201)

      await page.getByPlaceholder(/Address line 2|Additional address details/i).first().fill(`Stale-${suffix}`)
      await page.getByRole('button', { name: 'Update addresses', exact: true }).click()
      const conflictDialog = page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })
      await expect(
        conflictDialog
          .or(page.getByText(/changed by another user|modified by another user|updated by another user|został zmieniony/i))
          .first(),
      ).toBeVisible({ timeout: 20_000 })

      // Step 6: When Enterprise conflict resolution is active, clicking "Keep my changes"
      // must refresh parent `updatedAt` via `onSuccess` so a subsequent save across tabs succeeds cleanly.
      const keepMineButton = conflictDialog.getByRole('button', { name: /Keep my changes|Zachowaj moje zmiany/i })
      if (await keepMineButton.isVisible().catch(() => false)) {
        const retriedSave = page.waitForResponse(
          (response) => new URL(response.url()).pathname === '/api/sales/orders' && response.request().method() === 'PUT',
          { timeout: 30_000 },
        )
        await keepMineButton.click()
        expect((await retriedSave).status()).toBe(200)
        await expect(conflictDialog).toBeHidden({ timeout: 20_000 })

        await page.getByRole('button', { name: 'Adjustments', exact: true }).click()
        await page.getByRole('button', { name: 'Add adjustment', exact: true }).first().click()
        const postRetryAdjDialog = page.getByRole('dialog', { name: 'Add adjustment' })
        await postRetryAdjDialog.locator('[data-crud-field-id="label"] input').fill(`PostRetry-${suffix}`)
        await postRetryAdjDialog.locator('[data-crud-field-id="amountNet"] input').fill('7')
        const postRetryAdjSaved = page.waitForResponse(
          (response) => new URL(response.url()).pathname === '/api/sales/order-adjustments' && response.request().method() === 'POST',
          { timeout: 30_000 },
        )
        await postRetryAdjDialog.getByRole('button', { name: 'Add adjustment', exact: true }).click()
        expect((await postRetryAdjSaved).status()).toBe(201)
        await expect(conflictDialog).toBeHidden()
        await expect(postRetryAdjDialog).toBeHidden()
      }
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
    }
  })

  test('Quote parity: Addresses -> Adjustments -> Addresses succeeds without reload or false 409 conflict', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = Date.now()
    let quoteId: string | null = null

    try {
      const quoteRes = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token: adminToken,
        data: {
          currencyCode: 'PLN',
          shippingAddressSnapshot: {
            addressLine1: `Quote St ${suffix}`,
            city: 'Warszawa',
            postalCode: '00-001',
            country: 'PL',
          },
          lines: [{ currencyCode: 'PLN', name: `Quote Item ${suffix}`, quantity: 1, unitPriceNet: 100, unitPriceGross: 100 }],
        },
      })
      expect(quoteRes.status()).toBe(201)
      quoteId = expectId((await quoteRes.json() as { id?: unknown }).id, 'Expected quote id')

      await login(page, 'admin')
      await page.goto(`/backend/sales/documents/${quoteId}?kind=quote`)
      await expect(page.getByRole('button', { name: 'Addresses', exact: true })).toBeVisible({ timeout: 30_000 })

      // Step 1: Save Addresses on the quote.
      await page.getByRole('button', { name: 'Addresses', exact: true }).click()
      await page.getByPlaceholder(/Address line 2|Additional address details/i).first().fill(`QuoteSuite1-${suffix}`)
      const quoteAddr1 = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/quotes' && response.request().method() === 'PUT',
        { timeout: 30_000 },
      )
      await page.getByRole('button', { name: 'Update addresses', exact: true }).click()
      expect((await quoteAddr1).status()).toBe(200)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(page.getByRole('button', { name: 'Update addresses', exact: true })).toBeEnabled()

      // Step 2: Immediately switch to Adjustments (no reload) and add a quote adjustment.
      await page.getByRole('button', { name: 'Adjustments', exact: true }).click()
      await page.getByRole('button', { name: 'Add adjustment', exact: true }).first().click()
      const adjDialog = page.getByRole('dialog', { name: 'Add adjustment' })
      await adjDialog.locator('[data-crud-field-id="label"] input').fill(`QuoteFee ${suffix}`)
      await adjDialog.locator('[data-crud-field-id="amountNet"] input').fill('15')
      const quoteAdjSaved = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/quote-adjustments' && response.request().method() === 'POST',
        { timeout: 30_000 },
      )
      await adjDialog.getByRole('button', { name: 'Add adjustment', exact: true }).click()
      expect((await quoteAdjSaved).status()).toBe(201)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
      await expect(adjDialog).toBeHidden()

      // Step 3: Immediately switch back to Addresses (no reload) and save again.
      await page.getByRole('button', { name: 'Addresses', exact: true }).click()
      await page.getByPlaceholder(/Address line 2|Additional address details/i).first().fill(`QuoteSuite2-${suffix}`)
      const quoteAddr2 = page.waitForResponse(
        (response) => new URL(response.url()).pathname === '/api/sales/quotes' && response.request().method() === 'PUT',
        { timeout: 30_000 },
      )
      await page.getByRole('button', { name: 'Update addresses', exact: true }).click()
      expect((await quoteAddr2).status()).toBe(200)
      await expect(page.getByRole('dialog', { name: /Conflict detected|Wykryto konflikt/i })).toBeHidden()
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/quotes', quoteId)
    }
  })
})
