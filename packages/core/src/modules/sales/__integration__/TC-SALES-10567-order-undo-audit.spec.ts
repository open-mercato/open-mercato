import { randomUUID } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectConflictBody, putWithLock } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { expectOperation, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'
import { ordersPath, readOrder, readSalesRecords, test, undoPath, waitForWrite } from './helpers/orderUndoFixtures'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

const statusesPath = '/api/sales/order-statuses'
const addressesPath = '/api/sales/document-addresses'
const shipmentsPath = '/api/sales/shipments'
const paymentsPath = '/api/sales/payments'
const staleUndo = 'This change can no longer be undone because the order was changed afterwards.'

async function addPolishPayment(page: Page, orderId: string, marker: string, statusLabel: string) {
  const locale = await page.request.post('/api/auth/locale', { data: { locale: 'pl' } })
  expect(locale.status()).toBe(200)
  await page.goto('/backend/sales/orders/' + orderId)
  await expect(page.locator('html')).toHaveAttribute('lang', 'pl')
  await page.getByRole('button', { name: 'Płatności', exact: true }).click()
  await page.getByRole('button', { name: 'Dodaj płatność', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Dodaj płatność' })
  await dialog.getByRole('combobox', { name: 'Status', exact: true }).fill(statusLabel)
  await page.getByRole('option', { name: new RegExp(statusLabel) }).click()
  await expect(dialog.getByRole('group', { name: 'Status', exact: true })).toContainText(statusLabel)
  await dialog.getByRole('textbox', { name: 'Kwota *', exact: true }).fill('10,25')
  await dialog.getByRole('textbox', { name: 'Referencja', exact: true }).fill(marker)
  const [created] = await Promise.all([
    waitForWrite(page, paymentsPath, 'POST'),
    dialog.getByRole('button', { name: /^Zapisz\b/ }).click(),
  ])
  expect(created.status(), 'Save a captured payment using a decimal comma').toBe(201)
  const body = await created.json() as { id?: string }
  return expectId(body.id, 'Captured payment ID')
}

for (const laterRecord of ['shipment', 'payment'] as const) {
  test('TC-SALES-10567: Audit Logs refuses order undo and retry after a second user records a ' + laterRecord, async (
    { page, browser, baseURL, request, fixtures },
    testInfo,
  ) => {
    const marker = 'undo-' + randomUUID()
    const password = 'QaOrder1!' + marker
    const { organizationId, tenantId } = getTokenContext(fixtures.admin)
    const createActor = async (label: string, features: string[]) => {
      const email = marker + '-' + label + '@example.com'
      const roleId = await createRoleFixture(request, fixtures.admin, { name: marker + '-' + label, tenantId })
      fixtures.own('/api/auth/roles', roleId)
      await setRoleAclFeatures(request, fixtures.admin, { roleId, features, organizations: [organizationId] })
      const userId = await createUserFixture(request, fixtures.admin, { email, password, organizationId, roles: [roleId] })
      fixtures.own('/api/auth/users', userId)
      return email
    }

    const orderEditor = await createActor('editor', [
      'sales.orders.view', 'sales.orders.manage', 'sales.channels.view', 'audit_logs.view_self', 'audit_logs.undo_self',
    ])
    const recorder = await createActor('recorder', [
      'sales.orders.view', 'sales.channels.view', 'sales.settings.view', 'currencies.view', 'audit_logs.view_self',
      ...(laterRecord === 'shipment' ? ['sales.shipments.manage'] : ['sales.payments.manage', 'sales.settings.manage']),
    ])
    const editorToken = await getAuthToken(page.request, orderEditor, password)
    const statuses = await Promise.all([
      fixtures.status(statusesPath, 'canceled', 'Canceled'),
      fixtures.status(statusesPath, 'confirmed', 'Confirmed'),
    ])
    const [canceled, confirmed] = statuses
    const channelId = await fixtures.create('/api/sales/channels', { name: marker, code: marker })
    const orderId = await fixtures.create(ordersPath, {
      channelId, currencyCode: 'USD', statusEntryId: canceled.id, customerReference: marker,
      lines: [{ name: marker, currencyCode: 'USD', quantity: 1, unitPriceNet: 20, unitPriceGross: 20 }],
    }, editorToken)
    const linePath = '/api/sales/order-lines?orderId=' + orderId
    const [line] = await readSalesRecords(request, fixtures.admin, linePath)
    expect(line?.id, 'Order line ID').toBeTruthy()
    const address = { addressLine1: '42 Test Street', city: 'Test City', postalCode: '10001', country: 'US' }
    const addressScope = { documentId: orderId, documentKind: 'order' }
    const addressId = laterRecord === 'shipment' ? await fixtures.create(addressesPath, {
      ...address, ...addressScope, purpose: 'shipping',
    }, fixtures.admin, addressScope) : undefined

    const confirm = await apiRequest(request, 'PUT', ordersPath, {
      token: editorToken, data: { id: orderId, statusEntryId: confirmed.id },
    })
    expect(confirm.status(), 'Change the order from canceled to confirmed').toBe(200)
    const action = expectOperation(confirm, 'Confirm the order')
    const version = (await readOrder(request, fixtures.admin, orderId)).updatedAt
    expect(typeof version).toBe('string')

    const readState = async () => {
      const [order, lines, shipments, payments, addresses] = await Promise.all([
        readOrder(request, fixtures.admin, orderId),
        readSalesRecords(request, fixtures.admin, linePath),
        readSalesRecords(request, fixtures.admin, shipmentsPath + '?orderId=' + orderId),
        readSalesRecords(request, fixtures.admin, paymentsPath + '?orderId=' + orderId),
        readSalesRecords(request, fixtures.admin, addressesPath + '?documentKind=order&documentId=' + orderId),
      ])
      return { order, lines, shipments, payments, addresses }
    }

    let recorderToken: string
    let childId: string
    if (laterRecord === 'shipment') {
      recorderToken = await getAuthToken(request, recorder, password)
      childId = await fixtures.create(shipmentsPath, {
        orderId, shipmentAddressSnapshot: address, trackingNumbers: [marker],
        items: [{ orderLineId: line.id, quantity: 1 }],
      }, recorderToken, { orderId })
    } else {
      const captured = await fixtures.status('/api/sales/payment-statuses', 'captured', 'Captured')
      const paymentPage = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } })
      try {
        recorderToken = await getAuthToken(paymentPage.request, recorder, password)
        childId = await addPolishPayment(paymentPage, orderId, marker, captured.label)
        fixtures.own(paymentsPath, childId, { orderId })
        await paymentPage.reload()
        await paymentPage.getByRole('button', { name: 'Płatności', exact: true }).click()
        const row = paymentPage.getByRole('row').filter({ hasText: marker })
        await expect(row).toContainText(/10,25\s+USD/)
        await paymentPage.screenshot({ path: testInfo.outputPath('polish-payment-at-390px.png') })
      } finally {
        await paymentPage.close()
      }
    }
    expect(getTokenScope(recorderToken).userId).not.toBe(getTokenScope(editorToken).userId)
    const before = await readState()
    expect(before.order).toMatchObject({ status: 'confirmed', customerReference: marker, grandTotalGrossAmount: 20 })
    if (laterRecord === 'shipment') {
      expect(before.shipments).toEqual([expect.objectContaining({
        id: childId, tracking_numbers: [marker],
        items: [expect.objectContaining({ orderLineId: line.id, quantity: expect.anything() })],
      })])
      const items = before.shipments[0].items as Array<{ quantity: number | string }>
      expect(Number(items[0].quantity)).toBe(1)
      expect(before.addresses).toEqual([expect.objectContaining({ id: addressId })])
    } else {
      expect(before.payments).toEqual([expect.objectContaining({ id: childId, status: 'captured', payment_reference: marker })])
      expect(Number(before.payments[0].amount)).toBe(10.25)
      expect(before.order).toMatchObject({ paidTotalAmount: 10.25, outstandingAmount: 9.75 })
    }

    const forbidden = await undoByToken(request, recorderToken, action.undoToken)
    expect(forbidden.status(), 'A user without undo permission cannot replay the editor action').toBe(403)
    const denial = await readJsonSafe<{ requiredFeatures?: string[] }>(forbidden)
    expect(denial?.requiredFeatures).toContain('audit_logs.undo_self')
    if (laterRecord === 'payment') {
      expect(before.order.updatedAt).not.toBe(version)
      const stale = await putWithLock(request, editorToken, ordersPath, { id: orderId, customerReference: 'Stale write' }, String(version))
      expect(await expectConflictBody(stale)).toMatchObject({ expectedUpdatedAt: new Date(String(version)).toISOString() })
    }
    expect(await readState()).toEqual(before)

    await page.goto('/backend/audit-logs')
    const row = page.getByRole('row').filter({ hasText: 'sales.order · ' + orderId })
      .filter({ hasText: 'Status: canceled → confirmed' })
    const undo = row.getByRole('button', { name: /^Undo this action: / })
    await expect(undo).toBeEnabled()
    for (const submit of [() => undo.click(), () => undo.press('Enter')]) {
      const [response] = await Promise.all([waitForWrite(page, undoPath, 'POST'), submit()])
      expect(response.request().postDataJSON()).toEqual({ undoToken: action.undoToken })
      expect(response.status(), 'The stale audit action must return 409').toBe(409)
      await expect(page.getByText(staleUndo, { exact: true })).toBeVisible()
      expect(await readState()).toEqual(before)
    }
    await page.screenshot({ path: testInfo.outputPath(laterRecord + '-undo-conflict.png') })
  })
}
