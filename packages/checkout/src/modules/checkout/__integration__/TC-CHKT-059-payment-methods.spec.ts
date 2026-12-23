import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCurrencyFixture } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { deleteGeneralEntityIfExists } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupCartProductFixture,
  cleanupCartStorefrontFixture,
  cleanupSecondTenantCartActor,
  createCartProductFixture,
  createCartStorefrontFixture,
  createSecondTenantCartActor,
  createStorefrontCart,
  deleteCartRowIfExists,
  uniqueStamp,
  type CartProductFixture,
  type CartStorefrontFixture,
  type SecondTenantCartActor,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import {
  PAYMENT_METHODS_PATH,
  PAYMENT_PATH,
  addCartLine,
  fillContactAndAddress,
  selectDelivery,
  setStoreShipping,
  type SelectionSessionView,
} from './helpers/deliverySelection'
import { createCheckoutSession, deleteSessionsForCarts, sessionRequest } from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'payment_gateways', 'sales', 'catalog'],
}

type PaymentMethod = { kind: string; providerKey: string; label: string }

/**
 * TC-CHKT-059: `GET …/payment-methods` and `POST …/payment` (§5.5, §9.3). An EUR session lists
 * only configured gateways that take EUR (the example module's USD-only mock is left out); a
 * listed code is stored and a change clears the quoted totals; `on_account`, `request_quote` and
 * an unlisted code answer `422 payment_method_unavailable`; another tenant's token answers 404.
 */
test.describe('TC-CHKT-059: checkout payment methods', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let store: CartStorefrontFixture | null = null
  let product: CartProductFixture | null = null
  const cartIds: string[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(90_000)
    adminToken = await getAuthToken(request, 'admin')
    store = await createCartStorefrontFixture(request, adminToken, {})
    await setStoreShipping(request, adminToken, store.storeId, { flatRate: { amount: '10.00', currencyCode: 'EUR' }, taxRate: '23' })
    product = await createCartProductFixture(request, adminToken, {
      stamp: uniqueStamp(),
      label: 'payment',
      salesChannelId: store.salesChannelId,
      unitPriceNet: '100',
      unitPriceGross: '123',
      taxRate: 23,
    })
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      await cleanupCartProductFixture(request, adminToken, product)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  async function session() {
    const cart = await createStorefrontCart(store!.hostname)
    cartIds.push(cart.cartId)
    await addCartLine(store!.hostname, cart.token, product!.productId)
    const created = await createCheckoutSession(store!.hostname, cart.token)
    await fillContactAndAddress(store!.hostname, created.token)
    return created.token
  }

  async function listMethods(sessionToken: string, hostname = store!.hostname) {
    return sessionRequest(hostname, PAYMENT_METHODS_PATH, { method: 'GET', sessionToken })
  }

  async function pay(sessionToken: string, paymentMethodCode: string) {
    return sessionRequest(store!.hostname, PAYMENT_PATH, { method: 'POST', sessionToken, body: { paymentMethodCode } })
  }

  test('lists only gateways for the session currency', async () => {
    const sessionToken = await session()

    const response = await listMethods(sessionToken)

    expect(response.status, response.text).toBe(200)
    const methods = (response.body as { methods: PaymentMethod[] }).methods
    for (const method of methods) {
      expect(method.kind).toBe('gateway')
      expect(Object.keys(method).sort()).toEqual(['kind', 'label', 'providerKey'])
    }
    expect(methods.map((method) => method.providerKey)).not.toContain('mock_usd')
  })

  test('stores a listed gateway, clears the quoted totals on a change and refuses unlisted codes', async () => {
    const sessionToken = await session()
    const methods = ((await listMethods(sessionToken)).body as { methods: PaymentMethod[] }).methods
    test.skip(methods.length < 2, 'fewer than two payment gateways are configured in this app')
    const [first, second] = methods

    for (const code of ['on_account', 'request_quote', 'mock_usd', 'qa_unknown_gateway']) {
      const refused = await pay(sessionToken, code)
      expect(refused.status, refused.text).toBe(422)
      expect((refused.body as { error: string }).error).toBe('payment_method_unavailable')
    }

    expect((await pay(sessionToken, first.providerKey)).status).toBe(200)
    const priced = await selectDelivery(store!.hostname, sessionToken, 'flat_rate')
    expect(priced.status, priced.text).toBe(200)
    expect((priced.body as { session: SelectionSessionView }).session.quotedTotals).not.toBeNull()

    const changed = await pay(sessionToken, second.providerKey)

    expect(changed.status, changed.text).toBe(200)
    const view = (changed.body as { session: SelectionSessionView }).session
    expect(view.paymentMethodCode).toBe(second.providerKey)
    expect(view.quotedTotals).toBeNull()
    expect(view.shippingMethod).toEqual(expect.objectContaining({ deliveryMethodCode: 'flat_rate' }))
  })

  test('an unknown token and another tenant\'s session token answer the same 404', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    let tenantB: SecondTenantCartActor | null = null
    let storeB: CartStorefrontFixture | null = null
    let tenantBCurrencyId: string | null = null
    const tenantBCartIds: string[] = []
    try {
      tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
      tenantBCurrencyId = await createCurrencyFixture(request, tenantB.token, { code: 'EUR', name: 'Euro', symbol: '€' })
      storeB = await createCartStorefrontFixture(request, tenantB.token, {})
      const foreignCart = await createStorefrontCart(storeB.hostname)
      tenantBCartIds.push(foreignCart.cartId)
      const foreignSession = await createCheckoutSession(storeB.hostname, foreignCart.token)
      expect((await listMethods(foreignSession.token, storeB.hostname)).status).toBe(200)

      const unknownList = await listMethods('unknown-session-token')
      const foreignList = await listMethods(foreignSession.token)
      const unknownPay = await pay('unknown-session-token', 'mock')
      const foreignPay = await pay(foreignSession.token, 'mock')

      for (const [refusal, unknown] of [[foreignList, unknownList], [foreignPay, unknownPay]] as const) {
        expect(unknown.status, unknown.text).toBe(404)
        expect(refusal.status, refusal.text).toBe(404)
        expect(refusal.text).toBe(unknown.text)
      }
    } finally {
      await deleteSessionsForCarts(tenantBCartIds)
      for (const cartId of tenantBCartIds) await deleteCartRowIfExists(cartId)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      await deleteGeneralEntityIfExists(request, tenantB?.token ?? null, '/api/currencies/currencies', tenantBCurrencyId)
      await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
    }
  })
})
