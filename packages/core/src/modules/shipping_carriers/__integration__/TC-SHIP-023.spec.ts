import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createShipment } from './helpers/fixtures'
import { deleteCarrierShipmentInDb, insertCarrierShipmentInDb } from './helpers/db'

test.describe('TC-SHIP-023: Order Shipments tab shows carrier shipments and wizard requires repeat acknowledgement', () => {
  test('renders carrier-only shipment in order Shipments tab and gates repeat dispatch in wizard', async ({ page, request }) => {
    test.slow()

    const token = await getAuthToken(request, 'admin')
    let orderId: string | null = null
    const createdShipmentIds: string[] = []

    try {
      orderId = await createSalesOrderFixture(request, token, 'USD')
      const firstShipment = await createShipment(request, token, {
        providerKey: 'mock_carrier',
        orderId,
      })
      createdShipmentIds.push(firstShipment.shipmentId)

      await login(page, 'admin')
      await page.goto(`/backend/sales/orders/${orderId}`)

      const shipmentsTab = page.getByRole('button', { name: /^Shipments$/i })
      await expect(shipmentsTab).toBeVisible({ timeout: 30_000 })
      await shipmentsTab.click()

      const carrierSection = page.getByTestId('carrier-shipments-section')
      await expect(carrierSection).toBeVisible({ timeout: 30_000 })
      await expect(carrierSection).toContainText(firstShipment.trackingNumber)
      await expect(carrierSection).toContainText(/Label created/i)

      // Open wizard for the same order -> must warn and block submission until acknowledged
      await page.goto(`/backend/shipping-carriers/create?orderId=${orderId}`)
      const mockCarrierButton = page.getByRole('button', { name: /mock carrier/i })
      await expect(mockCarrierButton).toBeVisible({ timeout: 30_000 })
      await mockCarrierButton.click()

      await page.locator('#origin-line1').fill('123 Sender St')
      await page.locator('#origin-city').fill('New York')
      await page.locator('#origin-postal').fill('10001')
      await page.locator('#origin-country').fill('US')

      await page.locator('#dest-line1').fill('456 Receiver Ave')
      await page.locator('#dest-city').fill('Beverly Hills')
      await page.locator('#dest-postal').fill('90210')
      await page.locator('#dest-country').fill('US')

      await page.getByRole('button', { name: /Get quotes/i }).click()

      const warning = page.getByTestId('repeat-shipment-warning')
      await expect(warning).toBeVisible({ timeout: 30_000 })
      await expect(warning).toContainText('1')

      const submitButton = page.getByRole('button', { name: /^Create shipment$/i })
      await expect(submitButton).toBeDisabled()

      const acknowledgeCheckbox = page.locator('#repeat-shipment-acknowledge')
      await acknowledgeCheckbox.click()
      await expect(submitButton).toBeEnabled()

      const createResponsePromise = page.waitForResponse(
        (res) => res.url().includes('/api/shipping-carriers/shipments') && res.request().method() === 'POST',
      )
      await submitButton.click()
      const createResponse = await createResponsePromise
      expect(createResponse.status()).toBe(201)
      const createdBody = (await createResponse.json().catch(() => null)) as { shipmentId?: string } | null
      if (createdBody?.shipmentId) {
        createdShipmentIds.push(createdBody.shipmentId)
      }

      // Returned to order page -> Shipments tab now lists both carrier shipments
      await expect(page).toHaveURL(new RegExp(`/backend/sales/orders/${orderId}`), { timeout: 30_000 })
      const shipmentsTabAfter = page.getByRole('button', { name: /^Shipments$/i })
      await expect(shipmentsTabAfter).toBeVisible({ timeout: 30_000 })
      await shipmentsTabAfter.click()

      const carrierSectionAfter = page.getByTestId('carrier-shipments-section')
      await expect(carrierSectionAfter).toBeVisible({ timeout: 30_000 })
      await expect(carrierSectionAfter).toContainText(firstShipment.trackingNumber)

      const listRes = await apiRequest(request, 'GET', `/api/shipping-carriers/shipments?orderId=${orderId}`, { token })
      expect(listRes.status()).toBe(200)
      const listBody = await readJsonSafe<{ total?: number; items?: Array<{ id: string }> }>(listRes)
      expect(listBody?.total).toBe(2)
      for (const item of listBody?.items ?? []) {
        if (!createdShipmentIds.includes(item.id)) createdShipmentIds.push(item.id)
      }
    } finally {
      for (const id of createdShipmentIds) {
        await deleteCarrierShipmentInDb(id).catch(() => undefined)
      }
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('shows dispatch history and repeat warning for a second-org order under All organizations as a non-superadmin', async ({ page, request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    if (!tenantId) throw new Error('[internal] Admin token missing tenant scope')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = Date.now()

    let secondOrgId: string | null = null
    let secondOrgOrderId: string | null = null
    let secondOrgShipmentId: string | null = null

    try {
      secondOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-SHIP-023 Second Org ${stamp}`,
        tenantId,
      })

      const createOrderRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
        token: adminToken,
        selectedOrgId: secondOrgId,
        data: {
          currencyCode: 'USD',
          lines: [
            {
              currencyCode: 'USD',
              quantity: 1,
              name: `Second-org UI item ${stamp}`,
              unitPriceNet: 10,
              unitPriceGross: 12,
            },
          ],
        },
      })
      expect(createOrderRes.status()).toBe(201)
      const createdOrder = await readJsonSafe<{ id?: string; orderId?: string }>(createOrderRes)
      secondOrgOrderId = createdOrder?.id ?? createdOrder?.orderId ?? null
      expect(secondOrgOrderId).toBeTruthy()

      secondOrgShipmentId = randomUUID()
      const trackingNumber = `TRK-ALLORG-${stamp}`
      await insertCarrierShipmentInDb({
        id: secondOrgShipmentId,
        orderId: secondOrgOrderId!,
        providerKey: 'mock_carrier',
        carrierShipmentId: `ship-allorg-${stamp}`,
        trackingNumber,
        unifiedStatus: 'label_created',
        organizationId: secondOrgId,
        tenantId,
      })

      await login(page, 'admin')
      const baseOrigin = new URL(page.url()).origin
      await page.context().addCookies([{ name: 'om_selected_org', value: '__all__', url: baseOrigin }])

      await page.goto(`/backend/sales/orders/${secondOrgOrderId}`)
      const shipmentsTab = page.getByRole('button', { name: /^Shipments$/i })
      await expect(shipmentsTab).toBeVisible({ timeout: 30_000 })
      await shipmentsTab.click()

      const carrierSection = page.getByTestId('carrier-shipments-section')
      await expect(carrierSection).toBeVisible({ timeout: 30_000 })
      await expect(carrierSection).toContainText(trackingNumber)

      await page.goto(`/backend/shipping-carriers/create?orderId=${secondOrgOrderId}`)
      const mockCarrierButton = page.getByRole('button', { name: /mock carrier/i })
      await expect(mockCarrierButton).toBeVisible({ timeout: 30_000 })
      await mockCarrierButton.click()

      await page.locator('#origin-line1').fill('123 Sender St')
      await page.locator('#origin-city').fill('New York')
      await page.locator('#origin-postal').fill('10001')
      await page.locator('#origin-country').fill('US')

      await page.locator('#dest-line1').fill('456 Receiver Ave')
      await page.locator('#dest-city').fill('Beverly Hills')
      await page.locator('#dest-postal').fill('90210')
      await page.locator('#dest-country').fill('US')

      await page.getByRole('button', { name: /Get quotes/i }).click()

      const warning = page.getByTestId('repeat-shipment-warning')
      await expect(warning).toBeVisible({ timeout: 30_000 })
      await expect(warning).toContainText('1')
      await expect(page.getByRole('button', { name: /^Create shipment$/i })).toBeDisabled()
    } finally {
      if (secondOrgShipmentId) await deleteCarrierShipmentInDb(secondOrgShipmentId).catch(() => undefined)
      if (secondOrgOrderId && secondOrgId) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(secondOrgOrderId)}`, {
          token: adminToken,
          selectedOrgId: secondOrgId,
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, superadminToken, secondOrgId)
    }
  })
})
