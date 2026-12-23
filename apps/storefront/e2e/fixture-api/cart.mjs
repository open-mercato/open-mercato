import { randomBytes, randomUUID } from 'node:crypto'
import { toListItem } from './data.mjs'
import { findProduct, variantsFor } from './detail.mjs'

const VAT_RATE = 0.23
const PROMOTION = { promotionId: '6f1b1f58-52a8-4b57-9d0e-00000000c0de', code: 'COFFEEWEEK', name: 'Coffee week', percent: 10 }
const carts = new Map()

const round = (value) => Math.round(value * 100) / 100

function emptyCart(buyer) {
  return { status: 'active', updatedAt: new Date().toISOString(), lines: [], promotionApplied: false, taxMode: buyer.b2b ? 'net' : 'gross', locale: buyer.locale }
}

function touch(cart) {
  cart.updatedAt = new Date(Math.max(Date.now(), Date.parse(cart.updatedAt) + 1)).toISOString()
}

function resolvePurchasable(productId, variantId, buyer) {
  const product = findProduct(productId)
  if (!product) return null
  const always = () => true
  const variants = variantsFor(product, buyer, always)
  const variant = variantId ? variants.find((entry) => entry.id === variantId) ?? null : null
  if (variants.length && !variant) return null
  const item = toListItem(product, buyer, always)
  return { product, variant, price: variant?.price ?? item.price, availability: variant?.availability ?? item.availability }
}

function viewLine(line, cart) {
  const net = cart.taxMode === 'net' ? line.unitPrice : round(line.unitPrice / (1 + VAT_RATE))
  const gross = cart.taxMode === 'net' ? round(line.unitPrice * (1 + VAT_RATE)) : line.unitPrice
  const quantity = Number(line.quantity)
  return {
    id: line.id,
    lineNumber: line.lineNumber,
    productId: line.productId,
    variantId: line.variantId,
    sku: line.sku,
    name: line.name,
    optionValues: line.optionValues,
    quantity: String(line.quantity),
    quantityUnit: null,
    unitPriceNet: net.toFixed(2),
    unitPriceGross: gross.toFixed(2),
    taxRate: String(VAT_RATE * 100),
    lineTotals: { netAmount: round(net * quantity), grossAmount: round(gross * quantity), taxAmount: round((gross - net) * quantity), discountAmount: 0 },
    discountTotalNet: null,
    promotionId: null,
    origin: 'customer',
    nextTier: null,
    availabilityState: line.availability,
  }
}

function envelope(cart, extra = {}) {
  const lines = cart.lines.map((line) => viewLine(line, cart))
  const subtotalNet = round(lines.reduce((sum, line) => sum + line.lineTotals.netAmount, 0))
  const subtotalGross = round(lines.reduce((sum, line) => sum + line.lineTotals.grossAmount, 0))
  const factor = cart.promotionApplied ? PROMOTION.percent / 100 : 0
  const discountNet = round(subtotalNet * factor)
  const discountGross = round(subtotalGross * factor)
  const grandNet = round(subtotalNet - discountNet)
  const grandGross = round(subtotalGross - discountGross)
  return {
    cart: {
      updatedAt: cart.updatedAt,
      status: cart.status,
      currencyCode: 'PLN',
      locale: cart.locale,
      taxMode: cart.taxMode,
      lines,
      totals: {
        subtotalNetAmount: subtotalNet,
        subtotalGrossAmount: subtotalGross,
        discountTotalAmount: cart.taxMode === 'net' ? discountNet : discountGross,
        taxTotalAmount: round(grandGross - grandNet),
        grandTotalNetAmount: grandNet,
        grandTotalGrossAmount: grandGross,
      },
      promotions: cart.promotionApplied
        ? [{ promotionId: PROMOTION.promotionId, promotionName: PROMOTION.name, code: PROMOTION.code, scope: 'order', cartLineId: null, amountNet: discountNet.toFixed(2), amountGross: discountGross.toFixed(2) }]
        : [],
      requiresApproval: false,
      approval: null,
      itemCount: cart.lines.reduce((sum, line) => sum + Number(line.quantity), 0),
      lineCount: cart.lines.length,
      expiresAt: null,
    },
    ...extra,
  }
}

function quantityProblem(quantity, buyer) {
  if (!Number.isFinite(quantity) || quantity <= 0) return { reason: 'quantity_below_minimum', nearestValid: '1' }
  if (!buyer.b2b) return null
  if (quantity < 6) return { reason: 'quantity_below_minimum', nearestValid: '6' }
  if (quantity % 6 !== 0) return { reason: 'quantity_invalid_increment', nearestValid: String(Math.ceil(quantity / 6) * 6) }
  return null
}

function lockConflict(cart, request) {
  const expected = request.headers['x-om-ext-optimistic-lock-expected-updated-at']
  if (!expected || expected === cart.updatedAt) return null
  return { error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt: cart.updatedAt, expectedUpdatedAt: expected }
}

/** Mirrors `/api/cart/current/*`: the cart is addressed only by the `X-Cart-Token` header. */
export function handleCartRequest(request, route, body, buyer) {
  if (route === '' && request.method === 'POST') {
    const token = randomBytes(32).toString('base64url')
    const cart = emptyCart(buyer)
    carts.set(token, cart)
    const created = envelope(cart)
    return [201, { ...created, cart: { token, ...created.cart } }]
  }
  const cart = carts.get(request.headers['x-cart-token'] ?? '')
  if (!cart) return [404, { error: '[internal] cart not found' }]
  if (route === '' && request.method === 'GET') return [200, envelope(cart)]

  const conflict = request.method === 'GET' ? null : lockConflict(cart, request)
  if (conflict) return [409, conflict]

  if (route === '/lines' && request.method === 'POST') {
    const quantity = Number(body?.quantity)
    const purchasable = typeof body?.productId === 'string' ? resolvePurchasable(body.productId, body.variantId ?? null, buyer) : null
    if (!purchasable || !purchasable.price) return [422, { outcome: { status: 'rejected', reason: 'product_not_priceable' } }]
    const problem = quantityProblem(quantity, buyer)
    if (problem) return [422, { outcome: { status: 'rejected', ...problem } }]
    if (!purchasable.availability.canFulfil) {
      return [200, envelope(cart, { warnings: [{ code: 'product_unavailable', message: 'This product is not available.' }] })]
    }
    const existing = cart.lines.find((line) => line.productId === body.productId && line.variantId === (body.variantId ?? null))
    if (existing) existing.quantity += quantity
    else {
      cart.lines.push({
        id: randomUUID(),
        lineNumber: cart.lines.length + 1,
        productId: purchasable.product.id,
        variantId: purchasable.variant?.id ?? null,
        sku: purchasable.variant?.sku ?? null,
        name: purchasable.product.title,
        optionValues: purchasable.variant?.optionValues ?? null,
        quantity,
        unitPrice: purchasable.price.amount,
        availability: purchasable.availability,
      })
    }
    touch(cart)
    return [existing ? 200 : 201, envelope(cart, { versionBumpReason: 'mutation' })]
  }

  const lineMatch = /^\/lines\/([^/]+)$/.exec(route)
  if (lineMatch) {
    const line = cart.lines.find((entry) => entry.id === lineMatch[1])
    if (!line) return [404, { error: '[internal] cart line not found' }]
    if (request.method === 'DELETE') {
      cart.lines = cart.lines.filter((entry) => entry !== line)
      touch(cart)
      return [200, envelope(cart, { versionBumpReason: 'mutation' })]
    }
    if (request.method === 'PATCH') {
      const quantity = Number(body?.quantity)
      const problem = quantityProblem(quantity, buyer)
      if (problem) return [422, { outcome: { status: 'rejected', ...problem } }]
      line.quantity = quantity
      touch(cart)
      return [200, envelope(cart, { versionBumpReason: 'mutation' })]
    }
  }

  if (route === '/promotions' && request.method === 'POST') {
    if (String(body?.codeString ?? '').trim().toUpperCase() !== PROMOTION.code) return [409, { error: '[internal] code unavailable', code: 'code_reservation_unavailable' }]
    cart.promotionApplied = true
    touch(cart)
    return [200, envelope(cart, { versionBumpReason: 'repricing' })]
  }
  if (route === `/promotions/${PROMOTION.promotionId}` && request.method === 'DELETE') {
    if (!cart.promotionApplied) return [404, { error: '[internal] promotion not applied' }]
    cart.promotionApplied = false
    touch(cart)
    return [200, envelope(cart, { versionBumpReason: 'repricing' })]
  }
  return [404, { error: 'not_found' }]
}
