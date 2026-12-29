import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCurrencyFixture } from '@open-mercato/core/helpers/integration/currenciesFixtures'
import { deleteGeneralEntityIfExists } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CART_PROMOTIONS_PATH,
  cartStorefrontRequest,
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
  DELIVERY_OPTIONS_PATH,
  PAYMENT_METHODS_PATH,
  PAYMENT_PATH,
  addCartLine,
  createDeliveryPromotion,
  createStaticCode,
  deleteCodeIfExists,
  deletePromotionIfExists,
  deliveryShippingAddress,
  fillContactAndAddress,
  readCurrentSession,
  selectDelivery,
  setStoreShipping,
  type SelectionSessionView,
} from './helpers/deliverySelection'
import {
  SESSION_CURRENT_PATH,
  SESSION_STEP_PATH,
  createCheckoutSession,
  deleteSessionsForCarts,
  sessionRequest,
} from './helpers/sessions'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'cart', 'ecommerce', 'promotions', 'sales', 'catalog'],
}

const FLAT_RATE = { flatRate: { amount: '10.00', currencyCode: 'EUR' }, taxRate: '23' }

type DeliveryOption = Record<string, unknown> & { deliveryMethodCode: string; costGross: { amount: string }; deliveryDiscount: { amount: string } }

/**
 * TC-CHKT-058: `POST /api/checkout/sessions/current/delivery` (§5.3, §5.4, §9.3) and the §5.2
 * invalidation. A selected flat rate stores the method and quoted totals computed by `sales`
 * (gross shipping from the store tax rate); a delivery promotion on that method lowers the
 * payable, also when it is gated by a code applied to the cart; a new shipping address and a
 * cart change clear the quote; another tenant's token answers the uniform 404.
 */
test.describe('TC-CHKT-058: checkout delivery selection', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let store: CartStorefrontFixture | null = null
  const products: CartProductFixture[] = []
  const promotionIds: string[] = []
  const codeIds: string[] = []
  const cartIds: string[] = []

  test.beforeAll(async ({ request }) => {
    test.setTimeout(90_000)
    adminToken = await getAuthToken(request, 'admin')
    store = await createCartStorefrontFixture(request, adminToken, {})
    await setStoreShipping(request, adminToken, store.storeId, FLAT_RATE)
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteSessionsForCarts(cartIds)
      for (const cartId of cartIds) await deleteCartRowIfExists(cartId)
    } finally {
      for (const id of promotionIds) await deletePromotionIfExists(request, adminToken, id)
      for (const id of codeIds) await deleteCodeIfExists(request, adminToken, id)
      for (const product of products) await cleanupCartProductFixture(request, adminToken, product)
      await cleanupCartStorefrontFixture(request, adminToken, store)
    }
  })

  async function product(request: APIRequestContext, label: string): Promise<CartProductFixture> {
    const created = await createCartProductFixture(request, adminToken, {
      stamp: uniqueStamp(),
      label,
      salesChannelId: store!.salesChannelId,
      unitPriceNet: '100',
      unitPriceGross: '123',
      taxRate: 23,
    })
    products.push(created)
    return created
  }

  async function sessionWithLine(productId: string) {
    const cart = await createStorefrontCart(store!.hostname)
    cartIds.push(cart.cartId)
    const cartTotal = await addCartLine(store!.hostname, cart.token, productId)
    const created = await createCheckoutSession(store!.hostname, cart.token)
    await fillContactAndAddress(store!.hostname, created.token)
    return { cart, cartTotal, sessionToken: created.token }
  }

  test('a selected flat rate stores the method and the full quoted totals; an unknown code answers 422', async ({ request }) => {
    const plain = await product(request, 'plain')
    const { cartTotal, sessionToken } = await sessionWithLine(plain.productId)

    const options = await sessionRequest(store!.hostname, DELIVERY_OPTIONS_PATH, { method: 'GET', sessionToken })
    expect(options.status, options.text).toBe(200)
    const flat = (options.body as { options: DeliveryOption[] }).options.find((option) => option.deliveryMethodCode === 'flat_rate')
    expect(flat).toEqual(expect.objectContaining({
      cost: { amount: '10', currencyCode: 'EUR' },
      costGross: { amount: '12.3', currencyCode: 'EUR' },
      deliveryDiscount: { amount: '0', currencyCode: 'EUR' },
    }))

    const unknown = await selectDelivery(store!.hostname, sessionToken, 'qa_unknown_method')
    expect(unknown.status, unknown.text).toBe(422)
    expect((unknown.body as { error: string }).error).toBe('delivery_unavailable')

    const priced = await selectDelivery(store!.hostname, sessionToken, 'flat_rate')
    expect(priced.status, priced.text).toBe(200)
    const session = (priced.body as { session: SelectionSessionView }).session
    expect(session.shippingMethod).toEqual(expect.objectContaining({
      deliveryMethodCode: 'flat_rate',
      cost: '10',
      costMoney: { amount: '10', currencyCode: 'EUR' },
      source: 'flat_rate',
    }))
    expect(session.shippingMethod).not.toHaveProperty('taxRate')
    expect(Number(session.quotedTotals?.goodsGrossMoney.amount)).toBe(cartTotal)
    expect(session.quotedTotals?.deliveryCostMoney).toEqual({ amount: '12.3', currencyCode: 'EUR' })
    expect(session.quotedTotals?.deliveryDiscountMoney).toEqual({ amount: '0', currencyCode: 'EUR' })
    expect(Number(session.quotedTotals?.payableGrossMoney.amount)).toBeCloseTo(cartTotal + 12.3, 2)
    expect(session.quotedTotals?.goodsGross).toBe(session.quotedTotals?.goodsGrossMoney.amount)
    expect(session.quotedTotals?.deliveryCost).toBe('12.3')
    expect(session.quotedTotals?.deliveryDiscount).toBe('0')
    expect(session.quotedTotals?.payableGross).toBe(session.quotedTotals?.payableGrossMoney.amount)
    expect(session.invalidation).toBeNull()
  })

  test('a delivery promotion on the flat rate gives the discount and lowers the payable', async ({ request }) => {
    const promoted = await product(request, 'promoted')
    promotionIds.push(await createDeliveryPromotion(request, adminToken, {
      productId: promoted.productId,
      deliveryMethodCode: 'flat_rate',
      discountType: 'fixed',
      value: '5',
    }))
    const { cartTotal, sessionToken } = await sessionWithLine(promoted.productId)

    const options = await sessionRequest(store!.hostname, DELIVERY_OPTIONS_PATH, { method: 'GET', sessionToken })
    const flat = (options.body as { options: DeliveryOption[] }).options.find((option) => option.deliveryMethodCode === 'flat_rate')
    expect(flat?.deliveryDiscount).toEqual({ amount: '5', currencyCode: 'EUR' })

    const priced = await selectDelivery(store!.hostname, sessionToken, 'flat_rate')
    expect(priced.status, priced.text).toBe(200)
    const totals = (priced.body as { session: SelectionSessionView }).session.quotedTotals
    expect(totals?.deliveryDiscountMoney).toEqual({ amount: '5', currencyCode: 'EUR' })
    expect(totals?.appliedPromotionIds).toEqual(promotionIds.slice(-1))
    expect(Number(totals?.payableGrossMoney.amount)).toBeCloseTo(cartTotal + 12.3 - 5, 2)
  })

  test('a free-shipping promotion gated by a code applied to the cart applies at selection', async ({ request }) => {
    const coded = await product(request, 'coded')
    const code = await createStaticCode(request, adminToken)
    codeIds.push(code.id)
    promotionIds.push(await createDeliveryPromotion(request, adminToken, {
      productId: coded.productId,
      deliveryMethodCode: 'flat_rate',
      discountType: 'percentage',
      value: '100',
      codeId: code.id,
    }))
    const cart = await createStorefrontCart(store!.hostname)
    cartIds.push(cart.cartId)
    const cartTotal = await addCartLine(store!.hostname, cart.token, coded.productId)
    const applied = await cartStorefrontRequest(store!.hostname, CART_PROMOTIONS_PATH, {
      method: 'POST',
      cartToken: cart.token,
      body: { codeString: code.code },
    })
    expect(applied.status, applied.text).toBe(200)
    const created = await createCheckoutSession(store!.hostname, cart.token)
    await fillContactAndAddress(store!.hostname, created.token)

    const priced = await selectDelivery(store!.hostname, created.token, 'flat_rate')

    expect(priced.status, priced.text).toBe(200)
    const totals = (priced.body as { session: SelectionSessionView }).session.quotedTotals
    expect(totals?.deliveryDiscountMoney).toEqual({ amount: '12.3', currencyCode: 'EUR' })
    expect(Number(totals?.payableGrossMoney.amount)).toBeCloseTo(cartTotal, 2)
  })

  test('a new shipping address clears the method and moves the session back to delivery', async ({ request }) => {
    const plain = await product(request, 'address')
    const { sessionToken } = await sessionWithLine(plain.productId)
    expect((await selectDelivery(store!.hostname, sessionToken, 'flat_rate')).status).toBe(200)
    const moved = await sessionRequest(store!.hostname, SESSION_STEP_PATH, { method: 'POST', sessionToken, body: { to: 'payment' } })
    expect(moved.status, moved.text).toBe(200)

    const patched = await sessionRequest(store!.hostname, SESSION_CURRENT_PATH, {
      method: 'PATCH',
      sessionToken,
      body: { shippingAddress: { ...deliveryShippingAddress, postalCode: '00-950' } },
    })

    expect(patched.status, patched.text).toBe(200)
    const session = (patched.body as { session: SelectionSessionView }).session
    expect(session.shippingMethod).toBeNull()
    expect(session.quotedTotals).toBeNull()
    expect(session.invalidation).toEqual({ reason: 'address_changed' })
    expect(session.step).toBe('delivery')
  })

  test('a cart change clears the quoted totals on read and review entry re-prices them', async ({ request }) => {
    const plain = await product(request, 'cart-change')
    const { cart, sessionToken } = await sessionWithLine(plain.productId)
    const selected = await selectDelivery(store!.hostname, sessionToken, 'flat_rate')
    expect(selected.status, selected.text).toBe(200)
    const before = (selected.body as { session: SelectionSessionView }).session

    const newTotal = await addCartLine(store!.hostname, cart.token, plain.productId, { mergesIntoExistingLine: true })
    const read = await readCurrentSession(store!.hostname, sessionToken)

    expect(read.quotedTotals).toBeNull()
    expect(read.invalidation).toEqual({ reason: 'cart_changed' })
    expect(read.shippingMethod).toEqual(expect.objectContaining({ deliveryMethodCode: 'flat_rate' }))
    expect(read.updatedAt).toBe(before.updatedAt)

    const listed = await sessionRequest(store!.hostname, PAYMENT_METHODS_PATH, { method: 'GET', sessionToken })
    const gateway = (listed.body as { methods?: Array<{ providerKey: string }> }).methods?.[0]
    test.skip(!gateway, 'no payment gateway is configured in this app; the review entry needs a payment method')
    const paid = await sessionRequest(store!.hostname, PAYMENT_PATH, { method: 'POST', sessionToken, body: { paymentMethodCode: gateway!.providerKey } })
    expect(paid.status, paid.text).toBe(200)

    const review = await sessionRequest(store!.hostname, SESSION_STEP_PATH, { method: 'POST', sessionToken, body: { to: 'review' } })

    expect(review.status, review.text).toBe(200)
    const session = (review.body as { session: SelectionSessionView }).session
    expect(session.step).toBe('review')
    expect(session.invalidation).toBeNull()
    expect(Number(session.quotedTotals?.goodsGrossMoney.amount)).toBe(newTotal)
  })

  test('an unknown token and another tenant\'s session token answer the same 404 without a price', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    let tenantB: SecondTenantCartActor | null = null
    let storeB: CartStorefrontFixture | null = null
    let tenantBCurrencyId: string | null = null
    const tenantBCartIds: string[] = []
    try {
      tenantB = await createSecondTenantCartActor(request, superadminToken, uniqueStamp())
      tenantBCurrencyId = await createCurrencyFixture(request, tenantB.token, { code: 'EUR', name: 'Euro', symbol: '€' })
      storeB = await createCartStorefrontFixture(request, tenantB.token, {})
      await setStoreShipping(request, tenantB.token, storeB.storeId, { flatRate: { amount: '7.77', currencyCode: 'EUR' } })
      const foreignCart = await createStorefrontCart(storeB.hostname)
      tenantBCartIds.push(foreignCart.cartId)
      const foreignSession = await createCheckoutSession(storeB.hostname, foreignCart.token)
      await fillContactAndAddress(storeB.hostname, foreignSession.token)
      const atHome = await selectDelivery(storeB.hostname, foreignSession.token, 'flat_rate')
      expect(atHome.status, atHome.text).toBe(200)

      const unknown = await selectDelivery(store!.hostname, 'unknown-session-token', 'flat_rate')
      const foreign = await selectDelivery(store!.hostname, foreignSession.token, 'flat_rate')

      expect(unknown.status, unknown.text).toBe(404)
      expect(foreign.status, foreign.text).toBe(404)
      expect(foreign.text).toBe(unknown.text)
      for (const disclosed of ['7.77', 'flat_rate']) expect(foreign.text).not.toContain(disclosed)
    } finally {
      await deleteSessionsForCarts(tenantBCartIds)
      for (const cartId of tenantBCartIds) await deleteCartRowIfExists(cartId)
      await cleanupCartStorefrontFixture(request, tenantB?.token ?? null, storeB)
      await deleteGeneralEntityIfExists(request, tenantB?.token ?? null, '/api/currencies/currencies', tenantBCurrencyId)
      await cleanupSecondTenantCartActor(request, superadminToken, tenantB)
    }
  })
})
