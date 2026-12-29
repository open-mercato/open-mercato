import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['sales'] }

type JsonRecord = Record<string, unknown>

function readStatusEntryId(record: JsonRecord | undefined): string | null {
  if (!record) return null
  const value = record.status_entry_id ?? record.statusEntryId
  return typeof value === 'string' && value.length > 0 ? value : null
}

async function readJson(response: APIResponse): Promise<JsonRecord> {
  const parsed = await readJsonSafe<JsonRecord>(response)
  return parsed ?? {}
}

async function createStatusFixture(
  request: APIRequestContext,
  token: string,
  path: '/api/sales/order-statuses' | '/api/sales/order-line-statuses',
  value: string,
  label: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, {
    token,
    data: { value, label },
  })
  const body = await readJson(response)
  expect(response.status(), `POST ${path}: ${JSON.stringify(body).slice(0, 300)}`).toBe(201)
  return expectId(body.id, `Created ${path} id`)
}

async function readOrder(request: APIRequestContext, token: string, orderId: string): Promise<JsonRecord> {
  const response = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`, { token })
  expect(response.status(), 'GET /api/sales/orders should return 200').toBe(200)
  const items = ((await readJson(response)).items ?? []) as JsonRecord[]
  const match = items.find((item) => item.id === orderId) ?? items[0]
  expect(match, `Order ${orderId} should exist`).toBeTruthy()
  return match!
}

async function readOrderLine(request: APIRequestContext, token: string, orderId: string, lineId: string): Promise<JsonRecord> {
  const response = await apiRequest(request, 'GET', `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=20`, { token })
  expect(response.status(), 'GET /api/sales/order-lines should return 200').toBe(200)
  const items = ((await readJson(response)).items ?? []) as JsonRecord[]
  const match = items.find((item) => item.id === lineId)
  expect(match, `Order line ${lineId} should exist`).toBeTruthy()
  return match!
}

async function countSubresources(
  request: APIRequestContext,
  token: string,
  path: '/api/sales/payments' | '/api/sales/shipments',
  orderId: string,
): Promise<number> {
  const response = await apiRequest(request, 'GET', `${path}?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=50`, { token })
  expect(response.status(), `GET ${path} should return 200`).toBe(200)
  const items = ((await readJson(response)).items ?? []) as JsonRecord[]
  return items.length
}

test.describe('TC-SALES-ORDER-STATUS-PERMISSION: payment and shipment status writes require sales.orders.manage (#14656)', () => {
  test('rejects documentStatusEntryId and lineStatusEntryId with 403 for narrow payment and shipment roles while preserving normal writes', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    let paymentActor: ScopedActor | null = null
    let shipmentActor: ScopedActor | null = null
    let orderId: string | null = null
    let initialOrderStatusId: string | null = null
    let targetOrderStatusId: string | null = null
    let initialLineStatusId: string | null = null
    let targetLineStatusId: string | null = null

    try {
      initialOrderStatusId = await createStatusFixture(
        request,
        adminToken,
        '/api/sales/order-statuses',
        `qa_init_order_${suffix}`,
        `QA Init Order ${suffix}`,
      )
      targetOrderStatusId = await createStatusFixture(
        request,
        adminToken,
        '/api/sales/order-statuses',
        `qa_target_order_${suffix}`,
        `QA Target Order ${suffix}`,
      )
      initialLineStatusId = await createStatusFixture(
        request,
        adminToken,
        '/api/sales/order-line-statuses',
        `qa_init_line_${suffix}`,
        `QA Init Line ${suffix}`,
      )
      targetLineStatusId = await createStatusFixture(
        request,
        adminToken,
        '/api/sales/order-line-statuses',
        `qa_target_line_${suffix}`,
        `QA Target Line ${suffix}`,
      )

      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: {
          currencyCode: 'USD',
          statusEntryId: initialOrderStatusId,
          lines: [
            {
              currencyCode: 'USD',
              name: `QA RBAC line ${suffix}`,
              quantity: 2,
              unitPriceNet: 50,
              unitPriceGross: 50,
              statusEntryId: initialLineStatusId,
            },
          ],
        },
      })
      const orderBody = await readJson(orderRes)
      expect(orderRes.status(), `POST /api/sales/orders: ${JSON.stringify(orderBody).slice(0, 300)}`).toBe(201)
      orderId = expectId(orderBody.id, 'Created order id')

      const linesRes = await apiRequest(request, 'GET', `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=10`, {
        token: adminToken,
      })
      expect(linesRes.status()).toBe(200)
      const orderLineId = expectId((((await readJson(linesRes)).items ?? []) as JsonRecord[])[0]?.id, 'Order line id')

      paymentActor = await createMinimalRoleUser(request, {
        label: 'sales-payment-only',
        features: ['sales.orders.view', 'sales.payments.manage', 'sales.settings.view', 'currencies.view'],
      })
      shipmentActor = await createMinimalRoleUser(request, {
        label: 'sales-shipment-only',
        features: ['sales.orders.view', 'sales.shipments.manage', 'sales.settings.view', 'currencies.view'],
      })

      // Control: direct order status change is 403 for both narrow roles.
      const paymentOrderPut = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { id: orderId, statusEntryId: targetOrderStatusId },
      })
      expect(paymentOrderPut.status(), 'Payment role must get 403 on PUT /api/sales/orders').toBe(403)

      const shipmentOrderPut = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { id: orderId, statusEntryId: targetOrderStatusId },
      })
      expect(shipmentOrderPut.status(), 'Shipment role must get 403 on PUT /api/sales/orders').toBe(403)

      // Payment create with documentStatusEntryId / lineStatusEntryId -> 403, no payment created, status unchanged.
      const paymentCreateDocStatus = await apiRequest(request, 'POST', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { orderId, amount: 10, currencyCode: 'USD', documentStatusEntryId: targetOrderStatusId },
      })
      expect(paymentCreateDocStatus.status(), 'POST /api/sales/payments with documentStatusEntryId must return 403').toBe(403)

      const paymentCreateLineStatus = await apiRequest(request, 'POST', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { orderId, amount: 10, currencyCode: 'USD', lineStatusEntryId: targetLineStatusId },
      })
      expect(paymentCreateLineStatus.status(), 'POST /api/sales/payments with lineStatusEntryId must return 403').toBe(403)

      expect(await countSubresources(request, adminToken, '/api/sales/payments', orderId)).toBe(0)
      expect(readStatusEntryId(await readOrder(request, adminToken, orderId))).toBe(initialOrderStatusId)
      expect(readStatusEntryId(await readOrderLine(request, adminToken, orderId, orderLineId))).toBe(initialLineStatusId)

      // Payment create WITHOUT those fields still succeeds.
      const paymentCreateOk = await apiRequest(request, 'POST', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { orderId, amount: 10, currencyCode: 'USD', paymentReference: `PAY-${suffix}` },
      })
      const paymentCreateOkBody = await readJson(paymentCreateOk)
      expect(paymentCreateOk.status(), `POST /api/sales/payments without order status: ${JSON.stringify(paymentCreateOkBody)}`).toBe(201)
      const paymentId = expectId(paymentCreateOkBody.id, 'Created payment id')

      // Payment update with documentStatusEntryId / lineStatusEntryId -> 403 (and 403 for random UUID too).
      const paymentUpdateDocStatus = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { id: paymentId, documentStatusEntryId: targetOrderStatusId },
      })
      expect(paymentUpdateDocStatus.status(), 'PUT /api/sales/payments with documentStatusEntryId must return 403').toBe(403)

      const paymentUpdateLineStatus = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { id: paymentId, lineStatusEntryId: targetLineStatusId },
      })
      expect(paymentUpdateLineStatus.status(), 'PUT /api/sales/payments with lineStatusEntryId must return 403').toBe(403)

      const paymentUpdateUnknownId = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { id: randomUUID(), documentStatusEntryId: targetOrderStatusId },
      })
      expect(paymentUpdateUnknownId.status(), 'PUT /api/sales/payments with unknown id + documentStatusEntryId must return 403 before lookup').toBe(403)

      expect(readStatusEntryId(await readOrder(request, adminToken, orderId))).toBe(initialOrderStatusId)
      expect(readStatusEntryId(await readOrderLine(request, adminToken, orderId, orderLineId))).toBe(initialLineStatusId)

      // Payment update WITHOUT those fields still succeeds.
      const paymentUpdateOk = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token: paymentActor.token,
        headers: paymentActor.selectedOrgHeaders,
        data: { id: paymentId, paymentReference: `PAY-UPD-${suffix}` },
      })
      expect(paymentUpdateOk.status(), 'PUT /api/sales/payments without status fields should return 200').toBe(200)

      // Shipment create with documentStatusEntryId / lineStatusEntryId -> 403, no shipment created, status unchanged.
      const shipmentCreateDocStatus = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { orderId, items: [{ orderLineId, quantity: 1 }], documentStatusEntryId: targetOrderStatusId },
      })
      expect(shipmentCreateDocStatus.status(), 'POST /api/sales/shipments with documentStatusEntryId must return 403').toBe(403)

      const shipmentCreateLineStatus = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { orderId, items: [{ orderLineId, quantity: 1 }], lineStatusEntryId: targetLineStatusId },
      })
      expect(shipmentCreateLineStatus.status(), 'POST /api/sales/shipments with lineStatusEntryId must return 403').toBe(403)

      expect(await countSubresources(request, adminToken, '/api/sales/shipments', orderId)).toBe(0)
      expect(readStatusEntryId(await readOrder(request, adminToken, orderId))).toBe(initialOrderStatusId)
      expect(readStatusEntryId(await readOrderLine(request, adminToken, orderId, orderLineId))).toBe(initialLineStatusId)

      // Shipment create WITHOUT those fields still succeeds.
      const shipmentCreateOk = await apiRequest(request, 'POST', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { orderId, items: [{ orderLineId, quantity: 1 }], shipmentNumber: `SHP-${suffix}` },
      })
      const shipmentCreateOkBody = await readJson(shipmentCreateOk)
      expect(shipmentCreateOk.status(), `POST /api/sales/shipments without order status: ${JSON.stringify(shipmentCreateOkBody)}`).toBe(201)
      const shipmentId = expectId(shipmentCreateOkBody.id, 'Created shipment id')

      // Shipment update with documentStatusEntryId / lineStatusEntryId -> 403 (and 403 for random UUID too).
      const shipmentUpdateDocStatus = await apiRequest(request, 'PUT', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { id: shipmentId, documentStatusEntryId: targetOrderStatusId },
      })
      expect(shipmentUpdateDocStatus.status(), 'PUT /api/sales/shipments with documentStatusEntryId must return 403').toBe(403)

      const shipmentUpdateLineStatus = await apiRequest(request, 'PUT', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { id: shipmentId, lineStatusEntryId: targetLineStatusId },
      })
      expect(shipmentUpdateLineStatus.status(), 'PUT /api/sales/shipments with lineStatusEntryId must return 403').toBe(403)

      const shipmentUpdateUnknownId = await apiRequest(request, 'PUT', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { id: randomUUID(), documentStatusEntryId: targetOrderStatusId },
      })
      expect(shipmentUpdateUnknownId.status(), 'PUT /api/sales/shipments with unknown id + documentStatusEntryId must return 403 before lookup').toBe(403)

      expect(readStatusEntryId(await readOrder(request, adminToken, orderId))).toBe(initialOrderStatusId)
      expect(readStatusEntryId(await readOrderLine(request, adminToken, orderId, orderLineId))).toBe(initialLineStatusId)

      // Shipment update WITHOUT those fields still succeeds.
      const shipmentUpdateOk = await apiRequest(request, 'PUT', '/api/sales/shipments', {
        token: shipmentActor.token,
        headers: shipmentActor.selectedOrgHeaders,
        data: { id: shipmentId, carrierName: `Carrier-${suffix}` },
      })
      expect(shipmentUpdateOk.status(), 'PUT /api/sales/shipments without status fields should return 200').toBe(200)

      // Positive control: admin with sales.orders.manage can still update order and line statuses.
      const adminPaymentStatusUpdate = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token: adminToken,
        data: { id: paymentId, documentStatusEntryId: targetOrderStatusId },
      })
      expect(adminPaymentStatusUpdate.status(), 'Admin PUT /api/sales/payments with documentStatusEntryId should succeed').toBe(200)
      expect(readStatusEntryId(await readOrder(request, adminToken, orderId))).toBe(targetOrderStatusId)

      const adminShipmentLineStatusUpdate = await apiRequest(request, 'PUT', '/api/sales/shipments', {
        token: adminToken,
        data: { id: shipmentId, lineStatusEntryId: targetLineStatusId },
      })
      expect(adminShipmentLineStatusUpdate.status(), 'Admin PUT /api/sales/shipments with lineStatusEntryId should succeed').toBe(200)
      expect(readStatusEntryId(await readOrderLine(request, adminToken, orderId, orderLineId))).toBe(targetLineStatusId)
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/order-statuses', initialOrderStatusId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/order-statuses', targetOrderStatusId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/order-line-statuses', initialLineStatusId)
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/order-line-statuses', targetLineStatusId)
      await paymentActor?.cleanup()
      await shipmentActor?.cleanup()
    }
  })

  test('hides order and line status fields in PaymentDialog and ShipmentDialog without sales.orders.manage and shows them with it', async ({ request, page }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    let narrowActor: ScopedActor | null = null
    let managerActor: ScopedActor | null = null
    let orderId: string | null = null

    try {
      const orderRes = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        data: {
          currencyCode: 'USD',
          lines: [
            {
              currencyCode: 'USD',
              name: `QA UI RBAC line ${suffix}`,
              quantity: 1,
              unitPriceNet: 25,
              unitPriceGross: 25,
            },
          ],
        },
      })
      const orderBody = await readJson(orderRes)
      expect(orderRes.status(), `POST /api/sales/orders: ${JSON.stringify(orderBody).slice(0, 300)}`).toBe(201)
      orderId = expectId(orderBody.id, 'Created UI test order id')

      const baseUiFeatures = [
        'sales.orders.view',
        'sales.quotes.view',
        'sales.payments.manage',
        'sales.shipments.manage',
        'sales.settings.view',
        'currencies.view',
      ]
      narrowActor = await createMinimalRoleUser(request, {
        label: 'sales-pay-ship-ui',
        features: baseUiFeatures,
      })
      managerActor = await createMinimalRoleUser(request, {
        label: 'sales-order-mgr-ui',
        features: [...baseUiFeatures, 'sales.orders.manage'],
      })

      const orderUrl = `/backend/sales/documents/${orderId}?kind=order`

      // Restricted role: status change fields are hidden in both dialogs.
      await narrowActor.openSession(page, { locale: 'en' })
      await page.goto(orderUrl, { waitUntil: 'domcontentloaded' })

      const paymentsTab = page.getByRole('tab', { name: /Payments/i }).or(page.getByRole('button', { name: /^Payments$/i })).first()
      await expect(paymentsTab).toBeVisible({ timeout: 20_000 })
      await paymentsTab.click()

      const addPaymentButton = page.getByRole('button', { name: /Add payment/i }).first()
      await expect(addPaymentButton).toBeVisible({ timeout: 15_000 })
      await addPaymentButton.click()

      const paymentDialog = page.getByRole('dialog')
      await expect(paymentDialog).toBeVisible({ timeout: 10_000 })
      await expect(paymentDialog.getByText('Payment details')).toBeVisible({ timeout: 10_000 })
      await expect(paymentDialog.getByText('Change order/quote status')).toHaveCount(0)
      await expect(paymentDialog.getByText('Status changes')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(paymentDialog).toBeHidden({ timeout: 10_000 })

      const shipmentsTab = page.getByRole('tab', { name: /Shipments/i }).or(page.getByRole('button', { name: /^Shipments$/i })).first()
      await expect(shipmentsTab).toBeVisible({ timeout: 15_000 })
      await shipmentsTab.click()

      const addShipmentButton = page.getByRole('button', { name: /Add shipment/i }).first()
      await expect(addShipmentButton).toBeVisible({ timeout: 15_000 })
      await addShipmentButton.click()

      const shipmentDialog = page.getByRole('dialog')
      await expect(shipmentDialog).toBeVisible({ timeout: 10_000 })
      await expect(shipmentDialog.getByText('Shipment number')).toBeVisible({ timeout: 10_000 })
      await expect(shipmentDialog.getByText('Change order/quote status')).toHaveCount(0)
      await expect(shipmentDialog.getByText('Change order/quote item status')).toHaveCount(0)
      await expect(shipmentDialog.getByText('Status changes')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(shipmentDialog).toBeHidden({ timeout: 10_000 })

      // Negative control: role with sales.orders.manage sees the fields in both dialogs.
      await managerActor.openSession(page, { locale: 'en' })
      await page.goto(orderUrl, { waitUntil: 'domcontentloaded' })

      const mgrPaymentsTab = page.getByRole('tab', { name: /Payments/i }).or(page.getByRole('button', { name: /^Payments$/i })).first()
      await expect(mgrPaymentsTab).toBeVisible({ timeout: 20_000 })
      await mgrPaymentsTab.click()

      const mgrAddPayment = page.getByRole('button', { name: /Add payment/i }).first()
      await expect(mgrAddPayment).toBeVisible({ timeout: 15_000 })
      await mgrAddPayment.click()

      const mgrPaymentDialog = page.getByRole('dialog')
      await expect(mgrPaymentDialog).toBeVisible({ timeout: 10_000 })
      await expect(mgrPaymentDialog.getByText('Change order/quote status')).toBeVisible({ timeout: 10_000 })
      await page.keyboard.press('Escape')
      await expect(mgrPaymentDialog).toBeHidden({ timeout: 10_000 })

      const mgrShipmentsTab = page.getByRole('tab', { name: /Shipments/i }).or(page.getByRole('button', { name: /^Shipments$/i })).first()
      await expect(mgrShipmentsTab).toBeVisible({ timeout: 15_000 })
      await mgrShipmentsTab.click()

      const mgrAddShipment = page.getByRole('button', { name: /Add shipment/i }).first()
      await expect(mgrAddShipment).toBeVisible({ timeout: 15_000 })
      await mgrAddShipment.click()

      const mgrShipmentDialog = page.getByRole('dialog')
      await expect(mgrShipmentDialog).toBeVisible({ timeout: 10_000 })
      await expect(mgrShipmentDialog.getByText('Change order/quote status')).toBeVisible({ timeout: 10_000 })
      await expect(mgrShipmentDialog.getByText('Change order/quote item status')).toBeVisible({ timeout: 10_000 })
    } finally {
      await deleteSalesEntityIfExists(request, adminToken, '/api/sales/orders', orderId)
      await narrowActor?.cleanup()
      await managerActor?.cleanup()
    }
  })
})
