import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createOrganizationFixture, createRoleFixture, createUserFixture, setRoleAclFeatures, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'currencies'] }

test('TC-SALES-13082: a foreign carrier requires explicit scoped charges before any writes', async ({ page, request, baseURL }) => {
  const admin = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(admin)
  const marker = 'currency-' + randomUUID()
  const email = marker + '@example.com'
  const password = 'QaCurrency1!' + marker
  let organizationId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  let token: string | null = null
  let createdOrderId: string | null = null
  const owned: Array<{ path: string; id: string }> = []
  const records = async (path: string): Promise<Array<Record<string, unknown>>> => {
    const response = await apiRequest(request, 'GET', path, { token: token! })
    expect(response.status(), await response.text()).toBe(200)
    const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
    expect(Array.isArray(body?.items)).toBe(true)
    return body!.items!
  }
  const create = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token: token!, data, retryTransport: false })
    expect(response.status(), await response.text()).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
    owned.push({ path, id })
    return id
  }
  try {
    organizationId = await createOrganizationFixture(request, admin, { name: marker, tenantId })
    roleId = await createRoleFixture(request, admin, { name: marker, tenantId })
    await setRoleAclFeatures(request, admin, { roleId, organizations: [organizationId], features: [
      'sales.orders.view', 'sales.orders.manage', 'sales.shipments.manage', 'sales.channels.view',
      'sales.settings.view', 'sales.settings.manage', 'currencies.view', 'currencies.manage',
    ] })
    userId = await createUserFixture(request, admin, { email, password, organizationId, roles: [roleId] })
    token = await getAuthToken(request, email, password)
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
    for (const code of ['PLN', 'USD']) {
      await create('/api/currencies/currencies', { code, name: marker + code, decimalPlaces: 2, isActive: true })
    }
    const methodName = marker + ' carrier'
    const methodId = await create('/api/sales/shipping-methods', {
      name: methodName, code: marker, providerKey: 'flat-rate', currencyCode: 'USD',
      baseRateNet: '10', baseRateGross: '12.30', isActive: true,
    })
    const taxName = marker + ' VAT'
    await create('/api/sales/tax-rates', { name: taxName, code: marker, rate: 23, isActive: true })
    const orderId = await create('/api/sales/orders', {
      currencyCode: 'PLN', shippingAddressSnapshot: { addressLine1: '42 Test Street', city: 'Warsaw', country: 'PL' },
      lines: [{ name: marker, quantity: 1, currencyCode: 'PLN', unitPriceNet: '100', unitPriceGross: '123', taxRate: 23 }],
    })
    createdOrderId = orderId
    const readOrder = async () => (await records('/api/sales/orders?id=' + orderId))[0]
    const before = await readOrder()
    const nativeBefore = (await records('/api/sales/shipping-methods?id=' + methodId))[0]
    const writes: string[] = []
    page.on('request', (outgoing) => {
      const path = new URL(outgoing.url()).pathname
      if (outgoing.method() === 'POST' && ['/api/sales/shipments', '/api/sales/order-adjustments'].includes(path)) writes.push(path)
    })
    await page.goto('/backend/sales/orders/' + orderId)
    await page.getByRole('button', { name: 'Shipments', exact: true }).click()
    await page.getByRole('button', { name: 'Add shipment', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add shipment' })
    await dialog.getByRole('textbox', { name: /Shipment number/ }).fill(marker)
    await dialog.getByRole('combobox', { name: /Shipping method/ }).fill(methodName)
    await page.getByRole('option', { name: new RegExp(methodName) }).click()
    await dialog.getByRole('spinbutton').fill('1')
    const chargeSwitch = dialog.getByRole('switch', { name: /shipping cost adjustment/i })
    await chargeSwitch.check()
    const net = dialog.getByRole('textbox', { name: 'Shipping charge (net, document currency)' })
    const gross = dialog.getByRole('textbox', { name: 'Shipping charge (gross, document currency)' })
    await expect(net).toHaveValue('')
    await expect(gross).toHaveValue('')
    for (const amount of ['', '-1', '80.001']) {
      await net.fill(amount)
      await gross.fill('98.40')
      await dialog.getByRole('button', { name: /^Save/ }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      expect(writes).toEqual([])
      expect(await records('/api/sales/shipments?orderId=' + orderId)).toHaveLength(0)
      expect(await records('/api/sales/order-adjustments?orderId=' + orderId)).toHaveLength(0)
      expect((await readOrder()).grandTotalGrossAmount).toEqual(before.grandTotalGrossAmount)
    }
    await net.fill('80')
    await gross.fill('98.40')
    await dialog.getByRole('combobox', { name: 'Tax class' }).fill(taxName)
    await page.getByRole('option', { name: taxName }).click()
    const adjustmentSaved = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sales/order-adjustments' && response.request().method() === 'POST')
    await dialog.getByRole('button', { name: /^Save/ }).click()
    expect((await adjustmentSaved).status()).toBe(201)
    await expect(dialog).toBeHidden()
    const shipments = await records('/api/sales/shipments?orderId=' + orderId)
    const adjustments = await records('/api/sales/order-adjustments?orderId=' + orderId)
    expect(shipments).toHaveLength(1)
    expect(adjustments).toHaveLength(1)
    expect(writes).toEqual(['/api/sales/shipments', '/api/sales/order-adjustments'])
    expect(adjustments[0].currencyCode).toBe('PLN')
    expect(Number(adjustments[0].amountNet)).toBe(80)
    expect(Number(adjustments[0].amountGross)).toBe(98.4)
    const after = await readOrder()
    expect(after.currencyCode).toBe('PLN')
    expect(Number(after.taxTotalAmount)).toBe(41.4)
    expect(Number(after.grandTotalNetAmount)).toBe(180)
    expect(Number(after.grandTotalGrossAmount)).toBe(221.4)
    const nativeAfter = (await records('/api/sales/shipping-methods?id=' + methodId))[0]
    for (const field of ['currencyCode', 'baseRateNet', 'baseRateGross', 'providerSettings']) expect(nativeAfter[field]).toEqual(nativeBefore[field])
  } finally {
    if (createdOrderId && token) {
      for (const path of ['/api/sales/order-adjustments', '/api/sales/shipments']) {
        const remaining = await records(path + '?orderId=' + createdOrderId)
        for (const row of remaining) {
          const response = await apiRequest(request, 'DELETE', path, { token, data: { id: row.id, orderId: createdOrderId }, retryTransport: false })
          expect.soft(response.ok(), 'cleanup ' + path + ': ' + await response.text()).toBe(true)
        }
      }
    }
    for (const entry of owned.reverse()) {
      const response = await apiRequest(request, 'DELETE', entry.path + '?id=' + entry.id, { token: token!, retryTransport: false })
      expect.soft(response.ok(), 'cleanup ' + entry.path + ': ' + await response.text()).toBe(true)
    }
    await deleteUserIfExists(request, admin, userId)
    await deleteRoleIfExists(request, admin, roleId)
    await deleteOrganizationIfExists(request, admin, organizationId)
  }
})
