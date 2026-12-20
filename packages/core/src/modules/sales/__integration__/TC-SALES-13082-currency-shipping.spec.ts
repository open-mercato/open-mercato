import { randomInt, randomUUID } from 'node:crypto'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { setRoleAclFeatures, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'currencies'] }

test('TC-SALES-13082: a foreign carrier requires explicit scoped charges before any writes', async ({ page, request }) => {
  const admin = await getAuthToken(request, 'superadmin')
  const marker = 'currency-' + randomUUID()
  let actor: ScopedActor | null = null
  let token: string | null = null
  let targetCurrencyId: string | null = null
  const features = ['sales.orders.view', 'sales.orders.manage', 'sales.shipments.manage', 'sales.channels.view', 'sales.settings.view', 'sales.settings.manage', 'currencies.view', 'currencies.manage']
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
    expect(actor.otherOrgId).not.toBe(actor.homeOrgId)
    await actor.openSession(page, { locale: 'en' })
    for (const code of ['PLN', 'USD']) {
      const currencyId = await create('/api/currencies/currencies', { code, name: marker + code, decimalPlaces: code === 'PLN' ? 4 : 2, isActive: true })
      if (code === 'PLN') targetCurrencyId = currencyId
    }
    const precision = await records('/api/currencies/currencies?code=PLN&pageSize=1')
    expect(precision).toHaveLength(1)
    expect(precision[0]).toMatchObject({ organizationId: actor.otherOrgId, tenantId: actor.tenantId, decimalPlaces: 4 })
    const methodName = marker + ' carrier'
    const methodId = await create('/api/sales/shipping-methods', {
      name: methodName, code: marker, providerKey: 'flat-rate', currencyCode: 'USD',
      baseRateNet: '10', baseRateGross: '12.30', isActive: true,
    })
    const otherMethodName = marker + ' non-provider'
    await create('/api/sales/shipping-methods', { name: otherMethodName, code: marker + '-manual', currencyCode: 'USD', baseRateNet: '10', baseRateGross: '12.30', isActive: true })
    const taxName = marker + ' VAT'
    await create('/api/sales/tax-rates', { name: taxName, code: marker, rate: 23, isActive: true })
    const nativeQuote = { id: methodId, providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '10', baseRateGross: '12.30' }
    const orderId = await create('/api/sales/orders', {
      currencyCode: 'PLN', shippingMethodId: methodId, shippingMethodSnapshot: nativeQuote,
      adjustments: [{ kind: 'shipping', scope: 'order', code: 'prior-explicit-waiver', calculatorKey: 'shipping-provider:flat-rate', currencyCode: 'PLN', amountNet: '0', amountGross: '0', metadata: { manualOverride: true } }],
      shippingAddressSnapshot: { addressLine1: '42 Test Street', city: 'Warsaw', country: 'PL' },
      lines: [{ name: marker, quantity: 1, currencyCode: 'PLN', unitPriceNet: '100', unitPriceGross: '123', taxRate: 23 }],
    })
    const readOrder = async () => (await records('/api/sales/orders?id=' + orderId))[0]
    const before = await readOrder()
    const existingAdjustments = await records('/api/sales/order-adjustments?orderId=' + orderId)
    expect(existingAdjustments).toHaveLength(1)
    expect(before.shippingMethodSnapshot).toMatchObject(nativeQuote)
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
    const selectShippingMethod = async (name: string) => {
      const group = dialog.getByRole('group', { name: /Shipping method/ })
      const picked = group.getByTestId('lookup-select-selected')
      await expect(async () => {
        if (await picked.isVisible()) await picked.getByRole('button', { name: /Change/ }).click()
        await group.getByRole('combobox', { name: /Shipping method/ }).fill(name)
        const option = page.getByRole('option', { name: new RegExp(name) })
        await expect(option).toBeVisible({ timeout: 3_000 })
        await option.click({ timeout: 3_000 })
        await expect(picked).toContainText(name, { timeout: 3_000 })
      }).toPass({ timeout: 15_000 })
    }
    await dialog.getByRole('textbox', { name: /Shipment number/ }).fill(marker)
    await selectShippingMethod(methodName)
    await dialog.getByRole('spinbutton').fill('1')
    const chargeSwitch = dialog.getByRole('switch', { name: /shipping cost adjustment/i })
    await chargeSwitch.check()
    const net = dialog.getByRole('textbox', { name: 'Shipping charge (net, document currency)' })
    const gross = dialog.getByRole('textbox', { name: 'Shipping charge (gross, document currency)' })
    await expect(net).toHaveValue('')
    await expect(gross).toHaveValue('')
    for (const amount of ['', '-1', '80.00001']) {
      await net.fill(amount)
      await gross.fill('98.40')
      await dialog.getByRole('button', { name: /^Save/ }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      expect(writes).toEqual([])
      expect(await records('/api/sales/shipments?orderId=' + orderId)).toHaveLength(0)
      expect(await records('/api/sales/order-adjustments?orderId=' + orderId)).toEqual(existingAdjustments)
      expect((await readOrder()).grandTotalGrossAmount).toEqual(before.grandTotalGrossAmount)
    }
    const rejectScopedReadWithoutWrites = async (expectedStatus: number) => {
      await net.fill('80')
      await gross.fill('80')
      const precisionRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/currencies/currencies' && response.request().method() === 'GET')
      await dialog.getByRole('button', { name: /^Save/ }).click()
      expect((await precisionRead).status()).toBe(expectedStatus)
      await expect(dialog.getByRole('button', { name: /^Save/ })).toBeEnabled()
      await expect(dialog.getByRole('alert')).toBeVisible()
      expect(writes).toEqual([])
      expect(await records('/api/sales/shipments?orderId=' + orderId)).toHaveLength(0)
      expect(await records('/api/sales/order-adjustments?orderId=' + orderId)).toEqual(existingAdjustments)
      expect((await readOrder()).grandTotalGrossAmount).toEqual(before.grandTotalGrossAmount)
    }
    const renamePrecisionFixture = async (code: string) => {
      const [currency] = await records('/api/currencies/currencies?id=' + targetCurrencyId)
      const response = await apiRequest(request, 'PUT', '/api/currencies/currencies', {
        token: token!, headers: { ...selectedHeaders, [OPTIMISTIC_LOCK_HEADER_NAME]: String(currency.updatedAt) },
        data: { id: targetCurrencyId, code }, retryTransport: false,
      })
      expect(response.ok(), await response.text()).toBe(true)
    }
    let missingAlias = ''
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = 'Q' + String.fromCharCode(65 + randomInt(26), 65 + randomInt(26))
      if ((await records('/api/currencies/currencies?code=' + candidate)).length === 0) { missingAlias = candidate; break }
    }
    expect(missingAlias).toMatch(/^Q[A-Z]{2}$/)
    await renamePrecisionFixture(missingAlias)
    await rejectScopedReadWithoutWrites(200)
    await renamePrecisionFixture('PLN')
    await setRoleAclFeatures(request, admin, { roleId: actor.roleId, organizations: [actor.homeOrgId, actor.otherOrgId!], features: features.filter((feature) => feature !== 'currencies.view') })
    await rejectScopedReadWithoutWrites(403)
    await setRoleAclFeatures(request, admin, { roleId: actor.roleId, organizations: [actor.homeOrgId, actor.otherOrgId!], features })
    await selectShippingMethod(otherMethodName)
    await net.fill('80')
    await gross.fill('80')
    const activeOrderRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sales/orders' && response.request().method() === 'GET')
    await dialog.getByRole('button', { name: /^Save/ }).click()
    expect((await activeOrderRead).status()).toBe(200)
    await expect(dialog.getByRole('button', { name: /^Save/ })).toBeEnabled()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await expect(dialog.getByText("Select a shipping method from the order's active provider")).toBeVisible()
    expect(writes).toEqual([])
    expect(await records('/api/sales/shipments?orderId=' + orderId)).toHaveLength(0)
    expect(await records('/api/sales/order-adjustments?orderId=' + orderId)).toEqual(existingAdjustments)
    expect((await readOrder()).shippingMethodSnapshot).toEqual(before.shippingMethodSnapshot)
    await selectShippingMethod(methodName)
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
    const addedAdjustments = adjustments.filter((item) => !existingAdjustments.some((before) => before.id === item.id))
    expect(adjustments).toHaveLength(existingAdjustments.length + 1)
    expect(addedAdjustments).toHaveLength(1)
    expect(writes).toEqual(['/api/sales/shipments', '/api/sales/order-adjustments'])
    expect(addedAdjustments[0].currency_code).toBe('PLN')
    expect(Number(addedAdjustments[0].amount_net)).toBe(80)
    expect(Number(addedAdjustments[0].amount_gross)).toBe(98.4)
    expect(addedAdjustments[0].calculator_key).toBe('shipping-provider:flat-rate')
    expect(addedAdjustments[0].metadata).toMatchObject({ manualOverride: true, taxRate: 23, shippingMethodId: methodId })
    const after = await readOrder()
    expect(after.shippingMethodSnapshot).toEqual(before.shippingMethodSnapshot)
    expect(after.currencyCode).toBe('PLN')
    expect(Number(after.taxTotalAmount)).toBe(41.4)
    expect(Number(after.grandTotalNetAmount)).toBe(180)
    expect(Number(after.grandTotalGrossAmount)).toBe(221.4)
    const nativeAfter = (await records('/api/sales/shipping-methods?id=' + methodId))[0]
    for (const field of ['currencyCode', 'baseRateNet', 'baseRateGross', 'providerSettings']) expect(nativeAfter[field]).toEqual(nativeBefore[field])
  } finally {
    const cleanup = async (label: string, action: () => Promise<unknown>) => {
      try { await action() } catch (error) { expect.soft(String(error), label).toBe('') }
    }
    for (const entry of owned.reverse()) {
      await cleanup('delete ' + entry.path, async () => {
        const headers = { ...selectedHeaders }
        if (entry.path === '/api/sales/orders') {
          const [currentOrder] = await records('/api/sales/orders?id=' + entry.id)
          headers[OPTIMISTIC_LOCK_HEADER_NAME] = String(currentOrder.updatedAt)
        }
        const response = await apiRequest(request, 'DELETE', entry.path + '?id=' + entry.id, { token: token!, headers, retryTransport: false })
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
