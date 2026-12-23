import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CART_LINES_PATH,
  cartStorefrontRequest,
  uniqueStamp,
} from '@open-mercato/cart/modules/cart/__integration__/helpers'
import { SESSION_CURRENT_PATH, sessionRequest, type SessionView } from './sessions'

export const DELIVERY_OPTIONS_PATH = '/api/checkout/sessions/current/delivery-options'
export const DELIVERY_PATH = '/api/checkout/sessions/current/delivery'
export const PAYMENT_METHODS_PATH = '/api/checkout/sessions/current/payment-methods'
export const PAYMENT_PATH = '/api/checkout/sessions/current/payment'
export const STORES_PATH = '/api/ecommerce/stores'

const PROMOTIONS_PATH = '/api/promotions'
const CODES_PATH = '/api/promotions/codes'

export const deliveryShippingAddress = {
  name: 'QA Selection Buyer',
  addressLine1: 'ul. Marszałkowska 10',
  city: 'Warszawa',
  postalCode: '00-001',
  country: 'PL',
}

export type MoneyBody = { amount: string; currencyCode: string }

export type QuotedTotalsBody = {
  goodsGross: string
  goodsGrossMoney: MoneyBody
  deliveryCost: string
  deliveryCostMoney: MoneyBody
  deliveryDiscount: string
  deliveryDiscountMoney: MoneyBody
  payableGross: string
  payableGrossMoney: MoneyBody
  currencyCode: string
  appliedPromotionIds: string[]
  cartUpdatedAt: string
  evaluatedAt: string
}

export type SelectionSessionView = SessionView & {
  shippingMethod: (Record<string, unknown> & { deliveryMethodCode: string; cost: string; costMoney: MoneyBody }) | null
  quotedTotals: QuotedTotalsBody | null
  invalidation: { reason: string } | null
  paymentMethodCode: string | null
}

export async function setStoreShipping(request: APIRequestContext, token: string, storeId: string, shipping: unknown): Promise<void> {
  const response = await apiRequest(request, 'PUT', STORES_PATH, { token, data: { id: storeId, settings: { shipping } } })
  expect(response.status(), `store shipping update should be 200 (${await response.text()})`).toBe(200)
}

/**
 * Adds a product line and answers the cart's own gross grand total after the write. The cart
 * answers 201 for a new line and 200 when the product merges into a line it already holds.
 */
export async function addCartLine(
  hostname: string,
  cartToken: string,
  productId: string,
  options: { quantity?: string; mergesIntoExistingLine?: boolean } = {},
): Promise<number> {
  const response = await cartStorefrontRequest(hostname, CART_LINES_PATH, {
    method: 'POST',
    cartToken,
    body: { productId, quantity: options.quantity ?? '1' },
  })
  expect(response.status, response.text).toBe(options.mergesIntoExistingLine ? 200 : 201)
  return (response.body as { cart: { totals: { grandTotalGrossAmount: number } } }).cart.totals.grandTotalGrossAmount
}

/** Fills contact and addresses so the session can select a delivery method and move on. */
export async function fillContactAndAddress(hostname: string, sessionToken: string): Promise<SelectionSessionView> {
  const response = await sessionRequest(hostname, SESSION_CURRENT_PATH, {
    method: 'PATCH',
    sessionToken,
    body: { email: `qa-selection-${uniqueStamp()}@test.invalid`, shippingAddress: deliveryShippingAddress, billingSameAsShipping: true },
  })
  expect(response.status, response.text).toBe(200)
  return (response.body as { session: SelectionSessionView }).session
}

export async function selectDelivery(hostname: string, sessionToken: string, deliveryMethodCode: string) {
  return sessionRequest(hostname, DELIVERY_PATH, { method: 'POST', sessionToken, body: { deliveryMethodCode } })
}

export async function readCurrentSession(hostname: string, sessionToken: string): Promise<SelectionSessionView> {
  const response = await sessionRequest(hostname, SESSION_CURRENT_PATH, { method: 'GET', sessionToken })
  expect(response.status, response.text).toBe(200)
  return (response.body as { session: SelectionSessionView }).session
}

type PromotionFixture = { id: string; updatedAt: string; rootGroupId: string }

async function createActivePromotion(request: APIRequestContext, token: string, name: string): Promise<PromotionFixture> {
  const created = await apiRequest(request, 'POST', PROMOTIONS_PATH, {
    token,
    data: { name, order: 0, active: true, eligibleCurrencies: ['EUR'] },
  })
  expect(created.status(), `promotion create should be 201 (${await created.text()})`).toBe(201)
  const id = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'promotion create should return an id')
  const detail = await apiRequest(request, 'GET', `${PROMOTIONS_PATH}/${id}`, { token })
  expect(detail.status()).toBe(200)
  const body = await readJsonSafe<{ updatedAt: string; ruleGroupTree: { id: string } | null }>(detail)
  const rootGroupId = body?.ruleGroupTree?.id
  expect(typeof rootGroupId === 'string' && rootGroupId.length > 0, 'promotion must have a root rule group').toBe(true)
  return { id, updatedAt: body!.updatedAt, rootGroupId: rootGroupId as string }
}

/**
 * A `delivery_method` + `delivery_discount` promotion on one method, limited to carts holding
 * `productId` (so it never reaches another spec's cart) and optionally gated by a code.
 */
export async function createDeliveryPromotion(
  request: APIRequestContext,
  token: string,
  input: { productId: string; deliveryMethodCode: string; discountType: 'fixed' | 'percentage'; value: string; codeId?: string },
): Promise<string> {
  const promotion = await createActivePromotion(request, token, `QA CHKT Delivery ${uniqueStamp()}`)
  const rules: Array<Record<string, unknown>> = [
    { ruleType: 'product', config: { productId: input.productId, variantId: null, quantity: 1, operator: 'gte' } },
    { ruleType: 'delivery_method', config: { deliveryMethodCode: input.deliveryMethodCode } },
  ]
  if (input.codeId) rules.push({ ruleType: 'code', config: { codeId: input.codeId } })
  const response = await apiRequest(request, 'PUT', `${PROMOTIONS_PATH}/${promotion.id}/tree`, {
    token,
    data: {
      updatedAt: promotion.updatedAt,
      root: {
        id: promotion.rootGroupId,
        operator: 'and',
        sortOrder: 0,
        rules,
        benefits: [{
          benefitType: 'delivery_discount',
          appliesTo: 'order',
          config: {
            deliveryMethodCode: input.deliveryMethodCode,
            discountType: input.discountType,
            value: input.value,
            labels: { en: 'Delivery discount' },
          },
        }],
        children: [],
      },
    },
  })
  expect(response.status(), `promotion tree PUT should be 200 (${await response.text()})`).toBe(200)
  return promotion.id
}

export async function createStaticCode(request: APIRequestContext, token: string): Promise<{ id: string; code: string }> {
  const stamp = uniqueStamp()
  const code = `QA-CHKT-${stamp}`.toUpperCase()
  const response = await apiRequest(request, 'POST', CODES_PATH, {
    token,
    data: { name: `QA CHKT Code ${stamp}`, type: 'static', code, usage: 'unlimited', active: true },
  })
  expect(response.status(), `code create should be 201 (${await response.text()})`).toBe(201)
  return { id: expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'code create should return an id'), code }
}

export async function deletePromotionIfExists(request: APIRequestContext, token: string | null, id: string | null): Promise<void> {
  if (!token || !id) return
  await apiRequest(request, 'DELETE', `${PROMOTIONS_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
}

export async function deleteCodeIfExists(request: APIRequestContext, token: string | null, id: string | null): Promise<void> {
  if (!token || !id) return
  await apiRequest(request, 'DELETE', `${CODES_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
}
