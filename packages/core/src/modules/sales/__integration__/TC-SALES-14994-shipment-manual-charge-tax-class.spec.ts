import { randomUUID } from 'node:crypto'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'currencies'] }

test('TC-SALES-14994: Add shipment marks Tax class when net and gross manual charges differ without a tax class', async ({ page, request }) => {
  const admin = await getAuthToken(request, 'superadmin')
  const marker = 'tc14994-' + randomUUID().slice(0, 8)
  let actor: ScopedActor | null = null
  let token: string | null = null
  const features = [
    'sales.orders.view',
    'sales.orders.manage',
    'sales.shipments.manage',
    'sales.channels.view',
    'sales.settings.view',
    'sales.settings.manage',
    'currencies.view',
    'currencies.manage',
  ]
  let selectedHeaders: Record<string, string> = {}
  const owned: Array<{ path: string; id: string }> = []

  const records = async (path: string): Promise<Array<Record<string, unknown>>> => {
    const response = await apiRequest(request, 'GET', path, { token: token!, headers: selectedHeaders })
    expect(response.status(), await response.text()).toBe(200)
    const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
    expect(Array.isArray(body?.items)).toBe(true)
    return body!.items!
  }

  const create = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token: token!, headers: selectedHeaders, data, retryTransport: false })
    expect(response.status(), await response.text()).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
    owned.push({ path, id })
    return id
  }

  try {
    actor = await createMultiOrgAdmin(request, { label: marker, features })
    token = actor.token
    selectedHeaders = actor.selectedOrgHeaders
    await actor.openSession(page, { locale: 'en' })

    await create('/api/currencies/currencies', { code: 'PLN', name: `${marker} PLN`, decimalPlaces: 2, isActive: true })
    await create('/api/currencies/currencies', { code: 'USD', name: `${marker} USD`, decimalPlaces: 2, isActive: true })

    const methodName = `${marker} Standard Ground`
    const methodId = await create('/api/sales/shipping-methods', {
      name: methodName,
      code: `${marker}-ground`,
      currencyCode: 'USD',
      baseRateNet: '10',
      baseRateGross: '12.30',
      isActive: true,
    })

    const taxName = `${marker} 23% VAT`
    await create('/api/sales/tax-rates', {
      name: taxName,
      code: `${marker}-vat23`,
      rate: 23,
      isActive: true,
    })

    const orderId = await create('/api/sales/orders', {
      currencyCode: 'PLN',
      shippingAddressSnapshot: { addressLine1: '14994 Test Lane', city: 'Warsaw', country: 'PL' },
      lines: [{ name: `${marker} Item`, quantity: 2, currencyCode: 'PLN', unitPriceNet: '100', unitPriceGross: '123', taxRate: 23 }],
    })

    await page.goto(`/backend/sales/orders/${encodeURIComponent(orderId)}`)
    await page.getByRole('button', { name: 'Shipments', exact: true }).click()
    await page.getByRole('button', { name: 'Add shipment', exact: true }).click()

    const dialog = page.getByRole('dialog', { name: 'Add shipment' })
    await expect(dialog).toBeVisible()

    await dialog.getByRole('textbox', { name: /Shipment number/ }).fill(`SHP-${marker}`)
    const methodGroup = dialog.getByRole('group', { name: /Shipping method/ })
    const pickedMethod = methodGroup.getByTestId('lookup-select-selected')
    await expect(async () => {
      await methodGroup.getByRole('combobox', { name: /Shipping method/ }).fill(methodName)
      const option = page.getByRole('option', { name: new RegExp(methodName) })
      await expect(option).toBeVisible({ timeout: 3_000 })
      await option.click({ timeout: 3_000 })
      await expect(pickedMethod).toContainText(methodName, { timeout: 3_000 })
    }).toPass({ timeout: 15_000 })

    await dialog.getByRole('spinbutton').fill('1')
    const chargeSwitch = dialog.getByRole('switch', { name: /shipping cost adjustment/i })
    await expect(chargeSwitch).toBeChecked()

    const netField = dialog.locator('[data-crud-field-id="shippingChargeNet"]')
    const grossField = dialog.locator('[data-crud-field-id="shippingChargeGross"]')
    const taxField = dialog.locator('[data-crud-field-id="shippingChargeTaxRateId"]')
    const netError = netField.locator('[aria-live="polite"]')
    const grossError = grossField.locator('[aria-live="polite"]')
    const taxError = taxField.locator('[aria-live="polite"]')

    const netInput = dialog.getByRole('textbox', { name: 'Shipping charge (net, document currency)' })
    const grossInput = dialog.getByRole('textbox', { name: 'Shipping charge (gross, document currency)' })

    // 1. Primary issue #14994: net != gross and Tax class missing -> only Tax class shows error.
    await netInput.fill('10')
    await grossInput.fill('12.30')
    await dialog.getByRole('button', { name: /^Save/ }).click()

    await expect(taxError).toHaveText('Select a tax class when net and gross shipping charges differ.')
    await expect(netError).toHaveText('')
    await expect(grossError).toHaveText('')
    expect(await records(`/api/sales/shipments?orderId=${encodeURIComponent(orderId)}`)).toHaveLength(0)

    // 2. Negative net -> only net field shows negative error; gross and tax stay clean.
    await netInput.fill('-5')
    await dialog.getByRole('button', { name: /^Save/ }).click()

    await expect(netError).toHaveText('Shipping charge cannot be negative.')
    await expect(grossError).toHaveText('')
    await expect(taxError).toHaveText('')

    // 3. Too many decimals on net -> only net field shows precision error.
    await netInput.fill('10.001')
    await dialog.getByRole('button', { name: /^Save/ }).click()

    await expect(netError).toHaveText('Too many decimal places for PLN (max 2).')
    await expect(grossError).toHaveText('')
    await expect(taxError).toHaveText('')

    // 4. Missing gross only -> only gross field shows required error.
    await netInput.fill('10')
    await grossInput.fill('')
    await dialog.getByRole('button', { name: /^Save/ }).click()

    await expect(grossError).toHaveText('Enter the gross shipping charge in PLN.')
    await expect(netError).toHaveText('')
    await expect(taxError).toHaveText('')

    // 5. Restore net=10, gross=12.30, pick 23% VAT -> saves cleanly with shipment + adjustment.
    await grossInput.fill('12.30')
    await dialog.getByRole('combobox', { name: 'Tax class' }).fill(taxName)
    await page.getByRole('option', { name: taxName }).click()

    const adjustmentSaved = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/sales/order-adjustments' && response.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: /^Save/ }).click()
    expect((await adjustmentSaved).status()).toBe(201)
    await expect(dialog).toBeHidden()

    const shipments = await records(`/api/sales/shipments?orderId=${encodeURIComponent(orderId)}`)
    expect(shipments).toHaveLength(1)
    const adjustments = await records(`/api/sales/order-adjustments?orderId=${encodeURIComponent(orderId)}`)
    expect(adjustments).toHaveLength(1)
    expect(adjustments[0]).toMatchObject({
      currency_code: 'PLN',
      metadata: expect.objectContaining({
        calculation: 'manual_document_currency',
        shippingMethodId: methodId,
        taxRate: 23,
      }),
    })
    expect(Number(adjustments[0].amount_net)).toBe(10)
    expect(Number(adjustments[0].amount_gross)).toBe(12.3)
  } finally {
    const cleanup = async (label: string, action: () => Promise<unknown>) => {
      try { await action() } catch (error) { expect.soft(String(error), label).toBe('') }
    }
    for (const entry of owned.reverse()) {
      await cleanup('delete ' + entry.path, async () => {
        const headers = { ...selectedHeaders }
        if (entry.path === '/api/sales/orders') {
          const [currentOrder] = await records('/api/sales/orders?id=' + entry.id)
          if (currentOrder?.updatedAt) {
            headers[OPTIMISTIC_LOCK_HEADER_NAME] = String(currentOrder.updatedAt)
          }
        }
        const response = await apiRequest(request, 'DELETE', `${entry.path}?id=${entry.id}`, { token: token!, headers, retryTransport: false })
        expect.soft(response.ok(), await response.text()).toBe(true)
      })
    }
    if (actor) {
      const ownedActor = actor
      await cleanup('delete actor', () => deleteUserIfExists(request, admin, ownedActor.userId))
      await cleanup('delete role', () => deleteRoleIfExists(request, admin, ownedActor.roleId))
      await cleanup('delete selected organization', () => deleteOrganizationIfExists(request, admin, ownedActor.otherOrgId))
    }
  }
})
