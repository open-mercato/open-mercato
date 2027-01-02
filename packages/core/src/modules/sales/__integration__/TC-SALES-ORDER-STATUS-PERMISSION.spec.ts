import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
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
  selectedOrgId?: string,
): Promise<string> {
  const response = selectedOrgId
    ? await apiRequestWithSelectedOrg(request, 'POST', path, {
        token,
        selectedOrgId,
        data: { value, label },
      })
    : await apiRequest(request, 'POST', path, {
        token,
        data: { value, label },
      })
  const body = await readJson(response)
  expect(response.status(), `POST ${path}: ${JSON.stringify(body).slice(0, 300)}`).toBe(201)
  return expectId(body.id, `Created ${path} id`)
}

async function readOrder(
  request: APIRequestContext,
  token: string,
  orderId: string,
  selectedOrgId?: string,
): Promise<JsonRecord> {
  const path = `/api/sales/orders?id=${encodeURIComponent(orderId)}&page=1&pageSize=1`
  const response = selectedOrgId
    ? await apiRequestWithSelectedOrg(request, 'GET', path, { token, selectedOrgId })
    : await apiRequest(request, 'GET', path, { token })
  expect(response.status(), 'GET /api/sales/orders should return 200').toBe(200)
  const items = ((await readJson(response)).items ?? []) as JsonRecord[]
  const match = items.find((item) => item.id === orderId) ?? items[0]
  expect(match, `Order ${orderId} should exist`).toBeTruthy()
  return match!
}

async function readOrderLine(
  request: APIRequestContext,
  token: string,
  orderId: string,
  lineId: string,
  selectedOrgId?: string,
): Promise<JsonRecord> {
  const path = `/api/sales/order-lines?orderId=${encodeURIComponent(orderId)}&page=1&pageSize=20`
  const response = selectedOrgId
    ? await apiRequestWithSelectedOrg(request, 'GET', path, { token, selectedOrgId })
    : await apiRequest(request, 'GET', path, { token })
  expect(response.status(), 'GET /api/sales/order-lines should return 200').toBe(200)
  const items = ((await readJson(response)).items ?? []) as JsonRecord[]
  const match = items.find((item) => item.id === lineId)
  expect(match, `Order line ${lineId} should exist`).toBeTruthy()
  return match!
}

async function deleteScopedSalesEntityIfExists(
  request: APIRequestContext,
  token: string | null,
  path: string,
  id: string | null,
  selectedOrgId: string,
): Promise<void> {
  if (!token || !id) return
  try {
    await apiRequestWithSelectedOrg(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, {
      token,
      selectedOrgId,
    })
  } catch {
    return
  }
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

  test('enforces sales.orders.manage in selected non-home organization when home org grants order management', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: homeOrgId } = getTokenContext(adminToken)
    const suffix = randomUUID().slice(0, 8)
    let otherOrgId: string | null = null
    let narrowRoleId: string | null = null
    let homeManageRoleId: string | null = null
    let userId: string | null = null
    let homeOrderId: string | null = null
    let otherOrderId: string | null = null
    let homeInitialStatusId: string | null = null
    let homeTargetStatusId: string | null = null
    let otherInitialStatusId: string | null = null
    let otherTargetStatusId: string | null = null
    let otherInitialLineStatusId: string | null = null
    let otherTargetLineStatusId: string | null = null

    try {
      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Sales Status Scope ${suffix}`,
        tenantId,
      })
      narrowRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-multiorg-narrow-${suffix}`,
        tenantId,
      })
      homeManageRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sales-multiorg-home-mgr-${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: narrowRoleId,
        features: [
          'sales.orders.view',
          'sales.payments.manage',
          'sales.shipments.manage',
          'sales.settings.view',
          'currencies.view',
        ],
        organizations: [homeOrgId, otherOrgId],
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: homeManageRoleId,
        features: ['sales.orders.manage'],
        organizations: [homeOrgId],
      })

      const email = `qa-sales-multiorg-${suffix}@acme.com`
      const password = `QaPass!${suffix}`
      userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: [narrowRoleId, homeManageRoleId],
        name: `QA Sales MultiOrg ${suffix}`,
      })
      const actorToken = await getAuthToken(request, email, password)
      expect(getTokenContext(actorToken).organizationId).toBe(homeOrgId)

      homeInitialStatusId = await createStatusFixture(
        request,
        superadminToken,
        '/api/sales/order-statuses',
        `qa_mo_home_init_${suffix}`,
        `QA MO Home Init ${suffix}`,
        homeOrgId,
      )
      homeTargetStatusId = await createStatusFixture(
        request,
        superadminToken,
        '/api/sales/order-statuses',
        `qa_mo_home_target_${suffix}`,
        `QA MO Home Target ${suffix}`,
        homeOrgId,
      )
      otherInitialStatusId = await createStatusFixture(
        request,
        superadminToken,
        '/api/sales/order-statuses',
        `qa_mo_other_init_${suffix}`,
        `QA MO Other Init ${suffix}`,
        otherOrgId,
      )
      otherTargetStatusId = await createStatusFixture(
        request,
        superadminToken,
        '/api/sales/order-statuses',
        `qa_mo_other_target_${suffix}`,
        `QA MO Other Target ${suffix}`,
        otherOrgId,
      )
      otherInitialLineStatusId = await createStatusFixture(
        request,
        superadminToken,
        '/api/sales/order-line-statuses',
        `qa_mo_other_linit_${suffix}`,
        `QA MO Other Line Init ${suffix}`,
        otherOrgId,
      )
      otherTargetLineStatusId = await createStatusFixture(
        request,
        superadminToken,
        '/api/sales/order-line-statuses',
        `qa_mo_other_ltgt_${suffix}`,
        `QA MO Other Line Target ${suffix}`,
        otherOrgId,
      )

      const homeOrderRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: superadminToken,
        selectedOrgId: homeOrgId,
        data: {
          currencyCode: 'USD',
          statusEntryId: homeInitialStatusId,
          lines: [
            {
              currencyCode: 'USD',
              name: `QA Home Org line ${suffix}`,
              quantity: 1,
              unitPriceNet: 40,
              unitPriceGross: 40,
            },
          ],
        },
      })
      expect(homeOrderRes.status()).toBe(201)
      homeOrderId = expectId((await readJson(homeOrderRes)).id, 'Home org order id')

      const otherOrderRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: superadminToken,
        selectedOrgId: otherOrgId,
        data: {
          currencyCode: 'USD',
          statusEntryId: otherInitialStatusId,
          lines: [
            {
              currencyCode: 'USD',
              name: `QA Other Org line ${suffix}`,
              quantity: 2,
              unitPriceNet: 30,
              unitPriceGross: 30,
              statusEntryId: otherInitialLineStatusId,
            },
          ],
        },
      })
      expect(otherOrderRes.status()).toBe(201)
      otherOrderId = expectId((await readJson(otherOrderRes)).id, 'Other org order id')

      const otherLinesRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/order-lines?orderId=${encodeURIComponent(otherOrderId)}&page=1&pageSize=10`,
        { token: superadminToken, selectedOrgId: otherOrgId },
      )
      expect(otherLinesRes.status()).toBe(200)
      const otherLineId = expectId((((await readJson(otherLinesRes)).items ?? []) as JsonRecord[])[0]?.id, 'Other org line id')

      // Selected org != home org: home org grants sales.orders.manage, otherOrg does NOT.
      const otherPayCreateDenied = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/payments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { orderId: otherOrderId, amount: 10, currencyCode: 'USD', documentStatusEntryId: otherTargetStatusId },
      })
      expect(otherPayCreateDenied.status(), 'POST /api/sales/payments must enforce sales.orders.manage in selected non-home org').toBe(403)

      const otherPayCreateOk = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/payments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { orderId: otherOrderId, amount: 10, currencyCode: 'USD', paymentReference: `MO-PAY-${suffix}` },
      })
      expect(otherPayCreateOk.status(), 'POST /api/sales/payments without order status should succeed in selected non-home org').toBe(201)
      const otherPaymentId = expectId((await readJson(otherPayCreateOk)).id, 'Other org payment id')

      const otherPayUpdateDenied = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/payments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { id: otherPaymentId, documentStatusEntryId: otherTargetStatusId },
      })
      expect(otherPayUpdateDenied.status(), 'PUT /api/sales/payments must return 403 in selected non-home org').toBe(403)

      const otherShipCreateDenied = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/shipments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { orderId: otherOrderId, items: [{ orderLineId: otherLineId, quantity: 1 }], documentStatusEntryId: otherTargetStatusId },
      })
      expect(otherShipCreateDenied.status(), 'POST /api/sales/shipments must return 403 in selected non-home org').toBe(403)

      const otherShipCreateOk = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/shipments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { orderId: otherOrderId, items: [{ orderLineId: otherLineId, quantity: 1 }], shipmentNumber: `MO-SHP-${suffix}` },
      })
      expect(otherShipCreateOk.status(), 'POST /api/sales/shipments without order status should succeed in selected non-home org').toBe(201)
      const otherShipmentId = expectId((await readJson(otherShipCreateOk)).id, 'Other org shipment id')

      const otherShipUpdateDenied = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/shipments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { id: otherShipmentId, lineStatusEntryId: otherTargetLineStatusId },
      })
      expect(otherShipUpdateDenied.status(), 'PUT /api/sales/shipments with lineStatusEntryId must return 403 in selected non-home org').toBe(403)

      expect(readStatusEntryId(await readOrder(request, superadminToken, otherOrderId, otherOrgId))).toBe(otherInitialStatusId)
      expect(readStatusEntryId(await readOrderLine(request, superadminToken, otherOrderId, otherLineId, otherOrgId))).toBe(otherInitialLineStatusId)

      // Positive control: the same user in homeOrg (where sales.orders.manage IS granted) can update order status via payment.
      const homePayCreateAllowed = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/payments', {
        token: actorToken,
        selectedOrgId: homeOrgId,
        data: { orderId: homeOrderId, amount: 15, currencyCode: 'USD', documentStatusEntryId: homeTargetStatusId },
      })
      expect(homePayCreateAllowed.status(), 'POST /api/sales/payments with documentStatusEntryId should succeed in authorized home org').toBe(201)
      const homePaymentId = expectId((await readJson(homePayCreateAllowed)).id, 'Home org payment id')
      expect(readStatusEntryId(await readOrder(request, superadminToken, homeOrderId, homeOrgId))).toBe(homeTargetStatusId)

      // Oracle control: under otherOrg (without sales.orders.manage), targeting a real payment id from homeOrg must still fail 403 before prepare() snapshot lookup.
      const crossOrgOracleCheck = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/payments', {
        token: actorToken,
        selectedOrgId: otherOrgId,
        data: { id: homePaymentId, documentStatusEntryId: otherTargetStatusId },
      })
      expect(crossOrgOracleCheck.status(), 'PUT /api/sales/payments must fail 403 before prepare() lookup even for another org payment id').toBe(403)
    } finally {
      if (otherOrgId) {
        await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/orders', otherOrderId, otherOrgId)
        await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/order-statuses', otherInitialStatusId, otherOrgId)
        await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/order-statuses', otherTargetStatusId, otherOrgId)
        await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/order-line-statuses', otherInitialLineStatusId, otherOrgId)
        await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/order-line-statuses', otherTargetLineStatusId, otherOrgId)
      }
      await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/orders', homeOrderId, homeOrgId)
      await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/order-statuses', homeInitialStatusId, homeOrgId)
      await deleteScopedSalesEntityIfExists(request, superadminToken, '/api/sales/order-statuses', homeTargetStatusId, homeOrgId)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, narrowRoleId)
      await deleteRoleIfExists(request, superadminToken, homeManageRoleId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId)
    }
  })
})
