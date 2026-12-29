import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCurrencyFixture } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  type CustomerUserFixture,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  createCustomerGroupFixture,
  createCustomerGroupMembershipFixture,
  deleteCustomerGroupIfExists,
  deleteCustomerGroupMembershipIfExists,
} from '@open-mercato/core/helpers/integration/customerGroupsFixtures'
import {
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  updateStoreLocaleAndCurrency,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import {
  SESSION_CURRENT_PATH,
  createCheckoutSession,
  deleteSessionsForCarts,
  sessionRequest,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'customer_accounts', 'customer_groups', 'customers', 'sales'],
}

const DELIVERY_OPTIONS_PATH = '/api/checkout/sessions/current/delivery-options'
const STORES_PATH = '/api/ecommerce/stores'
const WAREHOUSES_PATH = '/api/wms/warehouses'
const MOCK_SHIPPING_INTEGRATION_ID = 'example_mock_shipping'

const shippingAddress = {
  name: 'QA Delivery Buyer',
  addressLine1: 'ul. Marszałkowska 10',
  city: 'Warszawa',
  postalCode: '00-001',
  country: 'PL',
}

type Buyer = { user: CustomerUserFixture; session: PortalSession }

type DeliveryOptionsBody = {
  options: Array<Record<string, unknown>>
  evaluatedAt: string
}

async function setStoreShipping(request: APIRequestContext, token: string, storeId: string, shipping: unknown): Promise<void> {
  const response = await apiRequest(request, 'PUT', STORES_PATH, { token, data: { id: storeId, settings: { shipping } } })
  expect(response.status(), `store shipping update should be 200 (${await response.text()})`).toBe(200)
}

async function readStoreShipping(request: APIRequestContext, token: string, storeId: string): Promise<unknown> {
  const response = await apiRequest(request, 'GET', `${STORES_PATH}?id=${storeId}`, { token })
  expect(response.status(), await response.text()).toBe(200)
  const listed = await readJsonSafe<{ items?: Array<{ settings?: { shipping?: unknown } }> }>(response)
  return listed?.items?.[0]?.settings?.shipping
}

async function readPrimaryWarehouse(organizationId: string): Promise<Record<string, string | null> | null> {
  return withClient(async (client) => {
    const result = await client.query<Record<string, string | null>>(
      `select id, address_line1, city, postal_code, country from wms_warehouses
        where organization_id = $1 and is_primary = true and is_active = true and deleted_at is null`,
      [organizationId],
    )
    return (result as unknown as { rows: Array<Record<string, string | null>> }).rows[0] ?? null
  })
}

/**
 * TC-CHKT-057: `GET /api/checkout/sessions/current/delivery-options` (§5.3, §9.2, §9.3). A
 * storefront session gets its store's flat rate in the session currency; a flat rate in another
 * currency or no fallback answers `422 delivery_unavailable`; an unknown token and another buyer's
 * token answer one 404 body; a valid token of another tenant's storefront answers that same 404
 * without any rate; a principal without `ecommerce.stores.manage` cannot change `settings.shipping`;
 * with an enabled carrier integration and a primary warehouse with a full address, carrier rates
 * replace the flat rate.
 */
test.describe('TC-CHKT-057: checkout delivery options', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let store: CartStorefrontFixture | null = null
  let usdStore: CartStorefrontFixture | null = null
  let ownerCompanyId: string | null = null
  let ownerGroupId: string | null = null
  let ownerMembershipId: string | null = null
  let owner: Buyer | null = null
  let otherBuyer: Buyer | null = null
  const cartIds: string[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(60_000)
    adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    store = await createCartStorefrontFixture(request, adminToken, {})
    const stamp = uniqueStamp()
    ownerCompanyId = await createCustomerCompanyFixture(request, adminToken, `QA Delivery Company ${stamp}`)
    ownerGroupId = await createCustomerGroupFixture(request, adminToken, { code: `qa-chkt-delivery-${stamp}`, name: `QA Delivery ${stamp}`, kind: 'b2b' })
    ownerMembershipId = await createCustomerGroupMembershipFixture(request, adminToken, { groupId: ownerGroupId, customerId: ownerCompanyId })
    const ownerUser = await createCustomerUserFixture(request, adminToken, {
      displayName: `QA Delivery Owner ${stamp}`,
      customerEntityId: ownerCompanyId,
    })
    owner = { user: ownerUser, session: await portalLogin(request, { email: ownerUser.email, password: ownerUser.password, tenantId }) }
    const otherUser = await createCustomerUserFixture(request, adminToken, { displayName: `QA Delivery Other ${stamp}` })
    otherBuyer = { user: otherUser, session: await portalLogin(request, { email: otherUser.email, password: otherUser.password, tenantId }) }
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, otherBuyer?.user.id ?? null)
      await deleteCustomerUserFixture(request, adminToken, owner?.user.id ?? null)
      await deleteCustomerGroupMembershipIfExists(request, adminToken, ownerMembershipId)
      await deleteCustomerGroupIfExists(request, adminToken, ownerGroupId)
      await deleteCustomerCompanyFixture(request, adminToken, ownerCompanyId)
      await cleanupCartStorefrontFixture(request, adminToken, usdStore)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  async function guestSession(hostname: string, headers: Record<string, string> = {}) {
    const cart = await createStorefrontCart(hostname, headers)
    cartIds.push(cart.cartId)
    return createCheckoutSession(hostname, cart.token, headers)
  }

  async function deliveryOptions(hostname: string, sessionToken: string, headers: Record<string, string> = {}) {
    return sessionRequest(hostname, DELIVERY_OPTIONS_PATH, { method: 'GET', sessionToken, headers })
  }

  test('a store flat rate is offered in the session currency', async ({ request }) => {
    await setStoreShipping(request, adminToken, store!.storeId, { flatRate: { amount: '9.90', currencyCode: 'EUR' }, taxRate: '23' })
    const created = await guestSession(store!.hostname)

    const response = await deliveryOptions(store!.hostname, created.token)

    expect(response.status, response.text).toBe(200)
    const body = response.body as DeliveryOptionsBody
    expect(typeof body.evaluatedAt).toBe('string')
    expect(body.options).toHaveLength(1)
    const [option] = body.options
    expect(option).toEqual(expect.objectContaining({
      deliveryMethodCode: 'flat_rate',
      providerKey: null,
      serviceCode: null,
      cost: { amount: '9.9', currencyCode: 'EUR' },
      currencyCode: 'EUR',
      estimatedDays: null,
      source: 'flat_rate',
    }))
    expect(typeof option.label).toBe('string')
    expect(option.label).not.toBe('checkout.delivery.flatRateLabel')
    expect(option.costGross).toEqual(expect.objectContaining({ currencyCode: 'EUR' }))
    expect(option.deliveryDiscount).toEqual({ amount: '0', currencyCode: 'EUR' })
    for (const hidden of ['taxRate', 'labelKey']) expect(option).not.toHaveProperty(hidden)
  })

  test('the store flat rate is stored as a MoneySnapshot and refused beyond its currency precision', async ({ request }) => {
    await setStoreShipping(request, adminToken, store!.storeId, { flatRate: { amount: '9.90', currencyCode: 'EUR' } })
    const read = await apiRequest(request, 'GET', `${STORES_PATH}?id=${store!.storeId}`, { token: adminToken })
    expect(read.status(), await read.text()).toBe(200)
    const listed = await readJsonSafe<{ items?: Array<{ settings?: { shipping?: unknown } }> }>(read)
    expect(listed?.items?.[0]?.settings?.shipping).toEqual({
      flatRate: { amount: '9.9', currencyCode: 'EUR', currencyDecimalPlaces: 2 },
    })

    const refused = await apiRequest(request, 'PUT', STORES_PATH, {
      token: adminToken,
      data: { id: store!.storeId, settings: { shipping: { flatRate: { amount: '9.999', currencyCode: 'EUR' } } } },
    })
    expect(refused.status(), await refused.text()).toBe(400)
  })

  test('a flat rate in another currency answers 422 delivery_unavailable', async ({ request }) => {
    await setStoreShipping(request, adminToken, store!.storeId, { flatRate: { amount: '9.90', currencyCode: 'USD' } })
    const created = await guestSession(store!.hostname)

    const response = await deliveryOptions(store!.hostname, created.token)

    expect(response.status, response.text).toBe(422)
    expect((response.body as { error: string }).error).toBe('delivery_unavailable')
    expect(typeof (response.body as { message: string }).message).toBe('string')
  })

  test('no flat rate and no carrier answers 422 delivery_unavailable', async ({ request }) => {
    await setStoreShipping(request, adminToken, store!.storeId, { flatRate: null })
    const created = await guestSession(store!.hostname)

    const response = await deliveryOptions(store!.hostname, created.token)

    expect(response.status, response.text).toBe(422)
    expect((response.body as { error: string }).error).toBe('delivery_unavailable')
  })

  test('an unknown token and another buyer\'s token answer the same 404 body', async ({ request }) => {
    await setStoreShipping(request, adminToken, store!.storeId, { flatRate: { amount: '9.90', currencyCode: 'EUR' } })
    const ownCookie = portalCookieHeaders(owner!.session)
    const identified = await guestSession(store!.hostname, ownCookie)

    const own = await deliveryOptions(store!.hostname, identified.token, ownCookie)
    expect(own.status, own.text).toBe(200)

    const unknown = await deliveryOptions(store!.hostname, 'unknown-session-token')
    const foreignBuyer = await deliveryOptions(store!.hostname, identified.token, portalCookieHeaders(otherBuyer!.session))
    const anonymous = await deliveryOptions(store!.hostname, identified.token)
    expect(unknown.status, unknown.text).toBe(404)
    for (const refusal of [foreignBuyer, anonymous]) {
      expect(refusal.status, refusal.text).toBe(404)
      expect(refusal.body).toEqual(unknown.body)
    }
  })

  test('a valid session token of another tenant\'s storefront answers the same 404 without any rate', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    let tenantB: SecondTenantCartActor | null = null
    let storeB: CartStorefrontFixture | null = null
    const tenantBCartIds: string[] = []
    let tenantBCurrencyId: string | null = null
    try {
      await setStoreShipping(request, adminToken, store!.storeId, { flatRate: { amount: '9.90', currencyCode: 'EUR' } })
      tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
      tenantBCurrencyId = await createCurrencyFixture(request, tenantB.token, { code: 'EUR', name: 'Euro', symbol: '€' })
      storeB = await createCartStorefrontFixture(request, tenantB.token, {})
      await setStoreShipping(request, tenantB.token, storeB.storeId, { flatRate: { amount: '7.77', currencyCode: 'EUR' } })
      const ownSession = await guestSession(store!.hostname)
      const foreignCart = await createStorefrontCart(storeB.hostname)
      tenantBCartIds.push(foreignCart.cartId)
      const foreignSession = await createCheckoutSession(storeB.hostname, foreignCart.token)

      const foreignAtHome = await deliveryOptions(storeB.hostname, foreignSession.token)
      expect(foreignAtHome.status, foreignAtHome.text).toBe(200)
      expect((foreignAtHome.body as DeliveryOptionsBody).options).toEqual([
        expect.objectContaining({ source: 'flat_rate', cost: { amount: '7.77', currencyCode: 'EUR' } }),
      ])
      const ownAtHome = await deliveryOptions(store!.hostname, ownSession.token)
      expect(ownAtHome.status, ownAtHome.text).toBe(200)

      const unknownAtStore = await deliveryOptions(store!.hostname, 'unknown-session-token')
      const unknownAtStoreB = await deliveryOptions(storeB.hostname, 'unknown-session-token')
      const foreignAtStore = await deliveryOptions(store!.hostname, foreignSession.token)
      const ownAtStoreB = await deliveryOptions(storeB.hostname, ownSession.token)
      expect(unknownAtStore.status, unknownAtStore.text).toBe(404)
      expect(unknownAtStoreB.status, unknownAtStoreB.text).toBe(404)
      for (const [refusal, unknown] of [[foreignAtStore, unknownAtStore], [ownAtStoreB, unknownAtStoreB]] as const) {
        expect(refusal.status, refusal.text).toBe(404)
        expect(refusal.text).toBe(unknown.text)
        for (const disclosed of ['7.77', '9.9', 'flat_rate']) expect(refusal.text).not.toContain(disclosed)
      }
    } finally {
      await deleteSessionsForCarts(tenantBCartIds)
      for (const cartId of tenantBCartIds) await deleteCartRowIfExists(cartId)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      await deleteGeneralEntityIfExists(request, tenantB?.token ?? null, '/api/currencies/currencies', tenantBCurrencyId)
      await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
    }
  })

  test('a principal without ecommerce.stores.manage cannot change the store shipping settings', async ({ request }) => {
    let viewer: ScopedActor | null = null
    try {
      await setStoreShipping(request, adminToken, store!.storeId, { flatRate: { amount: '9.90', currencyCode: 'EUR' }, taxRate: '23' })
      const before = await readStoreShipping(request, adminToken, store!.storeId)
      expect(before).toEqual(expect.objectContaining({ flatRate: { amount: '9.9', currencyCode: 'EUR', currencyDecimalPlaces: 2 } }))
      viewer = await createMinimalRoleUser(request, { features: ['ecommerce.stores.view'], label: 'chkt-057-store-viewer' })

      const visible = await apiRequest(request, 'GET', `${STORES_PATH}?id=${store!.storeId}`, { token: viewer.token })
      expect(visible.status(), await visible.text()).toBe(200)
      const refused = await apiRequest(request, 'PUT', STORES_PATH, {
        token: viewer.token,
        data: { id: store!.storeId, settings: { shipping: { flatRate: { amount: '0.01', currencyCode: 'EUR' }, taxRate: '0' } } },
      })
      expect(refused.status(), await refused.text()).toBe(403)

      expect(await readStoreShipping(request, adminToken, store!.storeId)).toEqual(before)
    } finally {
      await viewer?.cleanup()
    }
  })

  test('an enabled carrier integration with a primary warehouse address quotes carrier rates', async ({ request }) => {
    const integration = await apiRequest(request, 'GET', `/api/integrations/${MOCK_SHIPPING_INTEGRATION_ID}`, { token: adminToken })
    test.skip(integration.status() !== 200, 'the example module mock carrier is not installed in this app')
    const { organizationId, tenantId } = getTokenContext(adminToken)
    const existingPrimary = await readPrimaryWarehouse(organizationId)
    const hasFullAddress = (row: Record<string, string | null>) =>
      ['address_line1', 'city', 'postal_code', 'country'].every((key) => typeof row[key] === 'string' && row[key]!.trim().length > 0)
    test.skip(
      existingPrimary !== null && !hasFullAddress(existingPrimary),
      'the organization already has a primary warehouse without a full address; the test does not rewrite shared data',
    )

    const detail = await readJsonSafe<{ state?: { isEnabled?: boolean } }>(integration)
    const wasEnabled = detail?.state?.isEnabled === true
    let createdWarehouseId: string | null = null
    try {
      if (!existingPrimary) {
        const stamp = uniqueStamp()
        const created = await apiRequest(request, 'POST', WAREHOUSES_PATH, {
          token: adminToken,
          data: {
            organizationId,
            tenantId,
            name: `QA Delivery Origin ${stamp}`,
            code: `QA-DLV-${stamp}`,
            isActive: true,
            isPrimary: true,
            addressLine1: 'ul. Długa 1',
            city: 'Kraków',
            postalCode: '31-147',
            country: 'PL',
            timezone: 'UTC',
          },
        })
        expect(created.status(), `warehouse create should be 201 (${await created.text()})`).toBe(201)
        createdWarehouseId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      }
      if (!wasEnabled) {
        const enabled = await apiRequest(request, 'PUT', `/api/integrations/${MOCK_SHIPPING_INTEGRATION_ID}/state`, {
          token: adminToken,
          data: { isEnabled: true },
        })
        expect(enabled.status(), await enabled.text()).toBe(200)
      }

      usdStore = await createCartStorefrontFixture(request, adminToken, {})
      await updateStoreLocaleAndCurrency(request, adminToken, usdStore.storeId, { defaultCurrencyCode: 'USD' })
      await setStoreShipping(request, adminToken, usdStore.storeId, { flatRate: { amount: '4.99', currencyCode: 'USD' } })
      const created = await guestSession(usdStore.hostname)
      const patched = await sessionRequest(usdStore.hostname, SESSION_CURRENT_PATH, {
        method: 'PATCH',
        sessionToken: created.token,
        body: { shippingAddress },
      })
      expect(patched.status, patched.text).toBe(200)

      const response = await deliveryOptions(usdStore.hostname, created.token)

      expect(response.status, response.text).toBe(200)
      const options = (response.body as DeliveryOptionsBody).options
      expect(options.length).toBeGreaterThan(0)
      for (const option of options) {
        expect(option).toEqual(expect.objectContaining({ source: 'carrier', providerKey: 'mock_carrier', currencyCode: 'USD' }))
        expect(String(option.deliveryMethodCode)).toMatch(/^mock_carrier:/)
        expect(option.cost).toEqual({ amount: expect.stringMatching(/^\d+(\.\d{1,2})?$/), currencyCode: 'USD' })
      }
    } finally {
      if (!wasEnabled) {
        await apiRequest(request, 'PUT', `/api/integrations/${MOCK_SHIPPING_INTEGRATION_ID}/state`, {
          token: adminToken,
          data: { isEnabled: false },
        })
      }
      await deleteGeneralEntityIfExists(request, adminToken, WAREHOUSES_PATH, createdWarehouseId)
    }
  })
})
