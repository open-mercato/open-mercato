import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createOrderLineFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  listClaimLines,
  readClaim,
  readWarrantyClaimSettings,
  restoreWarrantyClaimSettings,
  saveWarrantyClaimSettings,
  uniqueLabel,
} from './helpers'

const STATED_MONTHS = 600

async function createOrder(request: APIRequestContext, token: string, customerId: string, orderNumber: string, placedAt: Date) {
  const response = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    data: {
      currencyCode: 'USD',
      lines: [{ currencyCode: 'USD', quantity: 1, name: `${orderNumber} seed line`, unitPriceNet: 0, unitPriceGross: 0 }],
      customerEntityId: customerId,
      orderNumber,
      placedAt: placedAt.toISOString(),
    },
  })
  expect(response.status(), `order ${orderNumber} should be created`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'order id')
}

async function submitClaim(
  request: APIRequestContext,
  session: PortalSession,
  line: Record<string, unknown>,
  onCreated: (claimId: string) => void,
) {
  const response = await request.post('/api/warranty_claims/portal/claims', {
    headers: portalCookieHeaders(session, { 'Content-Type': 'application/json' }),
    data: {
      reasonCode: 'damaged',
      lines: [{
        faultDescription: 'Portal warranty basis check',
        qtyClaimed: 1,
        purchaseDate: new Date().toISOString(),
        warrantyMonths: STATED_MONTHS,
        ...line,
      }],
    },
  })
  expect(response.status(), 'stated warranty dates should still be accepted').toBe(201)
  const claimId = expectId((await readJsonSafe<{ claimId?: string }>(response))?.claimId, 'claim id')
  onCreated(claimId)
  return claimId
}

test.describe('TC-WC-044: the order decides the warranty of a portal claim', () => {
  test('stated dates never change coverage and reach staff as an unverified note', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(token)
    const stamp = uniqueLabel('tc-wc-044')
    const settingsBefore = await readWarrantyClaimSettings(request, token)
    const claimIds: string[] = []
    const orderIds: string[] = []
    const lineIds: string[] = []
    let roleId: string | null = null
    let companyId: string | null = null
    let userId: string | null = null

    try {
      await saveWarrantyClaimSettings(request, token, { defaultWarrantyMonths: 12 }, settingsBefore.updatedAt)
      roleId = (await createCustomerRoleFixture(request, token, {
        features: ['portal.account.manage', 'portal.warranty_claims.view', 'portal.warranty_claims.manage', 'portal.orders.view'],
      })).id
      companyId = await createCustomerCompanyFixture(request, token, `QA WC Warranty Basis ${stamp}`)
      const user = await createCustomerUserFixture(request, token, {
        roleIds: [roleId],
        customerEntityId: companyId,
        displayName: `QA WC Warranty Basis User ${stamp}`,
      })
      userId = user.id
      const session = await portalLogin(request, { email: user.email, password: user.password, tenantId })

      const expiredDate = new Date()
      expiredDate.setUTCFullYear(expiredDate.getUTCFullYear() - 5)
      const cases = [
        { label: 'EXPIRED', placedAt: expiredDate, expected: 'out_of_warranty' },
        { label: 'RECENT', placedAt: new Date(), expected: 'in_warranty' },
      ]
      for (const { label, placedAt, expected } of cases) {
        const orderId = await createOrder(request, token, companyId, `WC-044-${label}-${stamp}`, placedAt)
        orderIds.push(orderId)
        const orderLineId = await createOrderLineFixture(request, token, orderId, {
          kind: 'product', name: `${label} product ${stamp}`, quantity: 1, unitPriceNet: 10, unitPriceGross: 12, currencyCode: 'USD',
        })
        lineIds.push(orderLineId)
        const claimId = await submitClaim(request, session, { orderLineId }, (id) => claimIds.push(id))
        const [line] = await listClaimLines(request, token, claimId)
        expect(line.warrantyStatus, `${label} order decides the coverage`).toBe(expected)
        expect(line.warrantyMonths).toBe(12)
        expect(line.purchaseDate?.slice(0, 10)).toBe(placedAt.toISOString().slice(0, 10))
        expect((await readClaim(request, token, claimId)).notes).toContain(String(STATED_MONTHS))
      }

      const unlinkedClaimId = await submitClaim(request, session, { productName: `Unlisted product ${stamp}` }, (id) => claimIds.push(id))
      const [unlinkedLine] = await listClaimLines(request, token, unlinkedClaimId)
      expect(unlinkedLine.warrantyStatus, 'a line without an order has unknown coverage').toBe('unknown')
      expect(unlinkedLine.warrantyMonths ?? null).toBeNull()
      expect((await readClaim(request, token, unlinkedClaimId)).notes).toContain(String(STATED_MONTHS))
    } finally {
      await restoreWarrantyClaimSettings(request, token, settingsBefore)
      for (const claimId of claimIds) await cancelThenDeleteClaimIfPossible(request, token, claimId)
      for (const lineId of lineIds) await deleteSalesEntityIfExists(request, token, '/api/sales/order-lines', lineId)
      for (const orderId of orderIds) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteCustomerUserFixture(request, token, userId)
      await deleteCustomerRoleFixture(request, token, roleId)
      await deleteCustomerCompanyFixture(request, token, companyId)
    }
  })
})
