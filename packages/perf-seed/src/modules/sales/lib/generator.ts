import { E as CoreEntities } from '@open-mercato/core/generated/entities.ids.generated'
import {
  addMoney,
  createMoney,
  isNegativeMoney,
  maxMoney,
  multiplyMoney,
  rescaleMoney,
  restoreMoney,
  roundMoney,
  subtractMoney,
  zeroMoney,
  type Currency,
  type Money,
} from '@open-mercato/shared/lib/money'
import {
  createRng,
  formatAnchorDate,
  parseAnchorDate as parseSharedAnchorDate,
  uuidV5,
  type Rng,
} from '@open-mercato/shared/lib/perfSeed'
import type { ShipmentItemSnapshot } from '@open-mercato/core/modules/sales/lib/shipments/types'
import {
  CARRIER_NAMES,
  CITIES,
  COMPANY_PREFIXES,
  COMPANY_SUFFIXES,
  FIRST_NAMES,
  LAST_NAMES,
  NOTE_TEMPLATES,
  ORDER_STATUS_WEIGHTS,
  PRODUCT_ADJECTIVES,
  PRODUCT_NOUNS,
  QUOTE_STATUS_WEIGHTS,
  RETURN_REASONS,
  STREET_NAMES,
  type BucketSpec,
  type CurrencySpec,
  type DocumentBucket,
  type PerfProfile,
  type PerfTier,
} from './profile'
import type {
  ChannelRef,
  DeliveryWindowRef,
  GeneratorContext,
  LinkedCustomerRef,
  LinkedProductRef,
  OrderBatchTable,
  PaymentMethodRef,
  QuoteBatchTable,
  SalesSeedTable,
  SeedScope,
  ShippingMethodRef,
  SqlRow,
  StatusEntryRef,
  TaxRateRef,
} from './types'

const DAY_MS = 86_400_000
const ROUND_TWO = { decimalPlaces: 2, mode: 'halfUp' as const }

export const ENCRYPTION_ENTITY_BY_TABLE: Record<SalesSeedTable, string> = {
  sales_channels: CoreEntities.sales.sales_channel,
  sales_shipping_methods: CoreEntities.sales.sales_shipping_method,
  sales_delivery_windows: CoreEntities.sales.sales_delivery_window,
  sales_payment_methods: CoreEntities.sales.sales_payment_method,
  sales_tax_rates: CoreEntities.sales.sales_tax_rate,
  sales_document_tags: CoreEntities.sales.sales_document_tag,
  sales_orders: CoreEntities.sales.sales_order,
  sales_order_lines: CoreEntities.sales.sales_order_line,
  sales_order_adjustments: CoreEntities.sales.sales_order_adjustment,
  sales_quotes: CoreEntities.sales.sales_quote,
  sales_quote_lines: CoreEntities.sales.sales_quote_line,
  sales_quote_adjustments: CoreEntities.sales.sales_quote_adjustment,
  sales_shipments: CoreEntities.sales.sales_shipment,
  sales_shipment_items: CoreEntities.sales.sales_shipment_item,
  sales_invoices: CoreEntities.sales.sales_invoice,
  sales_invoice_lines: CoreEntities.sales.sales_invoice_line,
  sales_returns: CoreEntities.sales.sales_return,
  sales_return_lines: CoreEntities.sales.sales_return_line,
  sales_credit_memos: CoreEntities.sales.sales_credit_memo,
  sales_credit_memo_lines: CoreEntities.sales.sales_credit_memo_line,
  sales_payments: CoreEntities.sales.sales_payment,
  sales_payment_allocations: CoreEntities.sales.sales_payment_allocation,
  sales_notes: CoreEntities.sales.sales_note,
  sales_document_addresses: CoreEntities.sales.sales_document_address,
  sales_document_tag_assignments: CoreEntities.sales.sales_document_tag_assignment,
}

export type GeneratedOrderBatch = {
  rows: Record<OrderBatchTable, SqlRow[]>
}

export type GeneratedQuoteBatch = {
  rows: Record<QuoteBatchTable, SqlRow[]>
}

export type SyntheticCustomer = LinkedCustomerRef

export type SyntheticProduct = Omit<LinkedProductRef, 'pricesByCurrency'>

export type OrderPlan = {
  index: number
  id: string
  orderNumber: string
  bucket: DocumentBucket
  status: string
  channelId: string
  customerIndex: number
  customerId: string
  customerName: string
  isHot: boolean
  isRecent: boolean
  createdAt: Date
  placedAt: Date
}

export type QuotePlan = {
  index: number
  id: string
  quoteNumber: string
  bucket: DocumentBucket
  status: string
  channelId: string
  customerIndex: number
  customerId: string
  customerName: string
  acceptanceToken: string | null
  convertedOrderId: string | null
  isHot: boolean
  isRecent: boolean
  createdAt: Date
}

export function resolveOrderCount(profile: PerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(1, Math.round(profile.tiers[tier] * scale))
}

export function resolveQuoteCount(profile: PerfProfile, orderCount: number): number {
  return Math.max(1, Math.round(orderCount * profile.quoteRatio))
}

export { formatAnchorDate }

export function parseAnchorDate(anchor: string): Date {
  return parseSharedAnchorDate(anchor, { utcHour: 12 })
}

export function idNamespace(ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>): string {
  return `sales|${ctx.profile.id}|${ctx.seed}|${ctx.scope.tenantId}|${ctx.scope.organizationId}`
}

export function seedRecordId(
  ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>,
  kind: string,
  ...parts: Array<string | number>
): string {
  return uuidV5(idNamespace(ctx), `${kind}:${parts.join(':')}`)
}

export function orderIdForIndex(ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>, index: number): string {
  return seedRecordId(ctx, 'order', index)
}

export function quoteIdForIndex(ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>, index: number): string {
  return seedRecordId(ctx, 'quote', index)
}

export function orderNumberForIndex(index: number): string {
  return `SO-PERF-${String(index + 1).padStart(7, '0')}`
}

export function quoteNumberForIndex(index: number): string {
  return `SQ-PERF-${String(index + 1).padStart(7, '0')}`
}

export function invoiceNumberForIndex(orderIndex: number): string {
  return `INV-PERF-${String(orderIndex + 1).padStart(7, '0')}`
}

export function creditMemoNumberForIndex(orderIndex: number): string {
  return `CM-PERF-${String(orderIndex + 1).padStart(7, '0')}`
}

export function returnNumberForIndex(orderIndex: number): string {
  return `RET-PERF-${String(orderIndex + 1).padStart(7, '0')}`
}

export function shipmentNumberForIndex(orderIndex: number, shipmentIndex: number): string {
  return `SHP-PERF-${String(orderIndex + 1).padStart(7, '0')}-${shipmentIndex + 1}`
}

export function paymentReferenceForIndex(orderIndex: number, paymentIndex: number): string {
  return `PAY-PERF-${String(orderIndex + 1).padStart(7, '0')}-${paymentIndex + 1}`
}

export function acceptanceTokenForQuoteId(quoteId: string): string {
  return `perf-qt-${quoteId.replace(/-/g, '')}`
}

function currencyForSpec(spec: CurrencySpec): Currency {
  return restoreMoney({
    amount: '0',
    currencyCode: spec.code,
    currencyDecimalPlaces: spec.decimalPlaces,
  }).currency
}

function moneyFromMinor(minor: number, currency: Currency): Money {
  const safe = Math.max(0, Math.round(minor))
  const whole = Math.floor(safe / 100)
  const fraction = String(safe % 100).padStart(2, '0')
  return createMoney(`${whole}.${fraction}`, currency)
}

function moneyToFixed(money: Money): string {
  return roundMoney(money, ROUND_TWO).amount.toFixed(2)
}

function moneyToNumber(money: Money): number {
  return Number(moneyToFixed(money))
}

function percentMoney(base: Money, percent: number): Money {
  if (percent <= 0) return zeroMoney(base.currency)
  const fraction = (percent / 100).toFixed(6)
  return roundMoney(multiplyMoney(base, fraction), ROUND_TWO)
}

function pickBucket(rng: Rng, buckets: readonly BucketSpec[]): BucketSpec {
  const idx = rng.weighted(buckets.map((bucket) => bucket.share))
  return buckets[idx]
}

function findStatusEntry(entries: readonly StatusEntryRef[], value: string): StatusEntryRef | null {
  return entries.find((entry) => entry.value === value) ?? null
}

function daysBefore(anchor: Date, days: number): Date {
  return new Date(anchor.getTime() - Math.max(0, days) * DAY_MS)
}

function daysAfter(base: Date, days: number): Date {
  return new Date(base.getTime() + Math.max(0, days) * DAY_MS)
}

function clampToAnchor(date: Date, anchor: Date): Date {
  return date.getTime() > anchor.getTime() ? new Date(anchor.getTime()) : date
}

export function syntheticCustomerForIndex(
  ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>,
  customerIndex: number,
): SyntheticCustomer {
  const rng = createRng(`${idNamespace(ctx)}|customer|${customerIndex}`)
  const isCompany = rng.chance(0.65)
  const firstName = rng.pick(FIRST_NAMES)
  const lastName = rng.pick(LAST_NAMES)
  const companyName = isCompany
    ? `${rng.pick(COMPANY_PREFIXES)} ${rng.pick(COMPANY_SUFFIXES)} ${customerIndex + 1}`
    : null
  const displayName = companyName ?? `${firstName} ${lastName}`
  const emailLocal = `${firstName}.${lastName}.${customerIndex + 1}`.toLowerCase()
  const billingCity = rng.pick(CITIES)
  const shippingCity = rng.chance(0.7) ? billingCity : rng.pick(CITIES)
  const billingStreetNum = rng.int(10, 9980)
  const shippingStreetNum = rng.int(10, 9980)
  return {
    id: seedRecordId(ctx, 'synthetic-customer', customerIndex),
    contactId: seedRecordId(ctx, 'synthetic-contact', customerIndex),
    kind: isCompany ? 'company' : 'person',
    displayName,
    companyName,
    firstName,
    lastName,
    primaryEmail: `${emailLocal}@buyers.perf.local`,
    primaryPhone: `+1-555-${String(1000 + (customerIndex % 9000)).padStart(4, '0')}`,
    billingAddress: {
      name: `${firstName} ${lastName}`,
      companyName,
      addressLine1: `${billingStreetNum} ${rng.pick(STREET_NAMES)}`,
      addressLine2: rng.chance(0.3) ? `Suite ${rng.int(100, 900)}` : null,
      city: billingCity.city,
      region: billingCity.region,
      postalCode: billingCity.postalCode,
      country: billingCity.country,
      latitude: billingCity.lat,
      longitude: billingCity.lng,
    },
    shippingAddress: {
      name: isCompany ? 'Receiving Dock' : `${firstName} ${lastName}`,
      companyName,
      addressLine1: `${shippingStreetNum} ${rng.pick(STREET_NAMES)}`,
      addressLine2: rng.chance(0.2) ? `Dock ${rng.int(1, 12)}` : null,
      city: shippingCity.city,
      region: shippingCity.region,
      postalCode: shippingCity.postalCode,
      country: shippingCity.country,
      latitude: shippingCity.lat,
      longitude: shippingCity.lng,
    },
  }
}

export function syntheticProductForIndex(
  ctx: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>,
  productIndex: number,
): SyntheticProduct {
  const rng = createRng(`${idNamespace(ctx)}|product|${productIndex}`)
  const adj = PRODUCT_ADJECTIVES[productIndex % PRODUCT_ADJECTIVES.length]
  const noun = PRODUCT_NOUNS[Math.floor(productIndex / PRODUCT_ADJECTIVES.length) % PRODUCT_NOUNS.length]
  const series = String(productIndex + 1).padStart(4, '0')
  return {
    productId: seedRecordId(ctx, 'synthetic-product', productIndex),
    variantId: seedRecordId(ctx, 'synthetic-variant', productIndex),
    sku: `SKU-SALES-${series}`,
    name: `${adj} ${noun} ${series}`,
    description: `${adj} ${noun.toLowerCase()} series ${series} configured for commercial fulfillment.`,
    unitPriceMinor: rng.int(800, 95_000),
    quantityUnit: rng.chance(0.85) ? 'pcs' : 'box',
  }
}

function buildCustomerSnapshot(customer: SyntheticCustomer): Record<string, unknown> {
  return {
    displayName: customer.displayName,
    customer: {
      id: customer.id,
      kind: customer.kind,
      displayName: customer.displayName,
      primaryEmail: customer.primaryEmail,
      primaryPhone: customer.primaryPhone,
    },
    contact: customer.contactId
      ? {
          id: customer.contactId,
          firstName: customer.firstName,
          lastName: customer.lastName,
          primaryEmail: customer.primaryEmail,
        }
      : null,
  }
}

function buildShippingMethodSnapshot(method: ShippingMethodRef): Record<string, unknown> {
  return {
    id: method.id,
    code: method.code,
    name: method.name,
    carrierCode: method.carrierCode,
    serviceLevel: method.serviceLevel,
    baseRateNet: method.baseRateNet,
    baseRateGross: method.baseRateGross,
    currencyCode: method.currencyCode,
  }
}

function buildDeliveryWindowSnapshot(windowRef: DeliveryWindowRef): Record<string, unknown> {
  return {
    id: windowRef.id,
    code: windowRef.code,
    name: windowRef.name,
    leadTimeDays: windowRef.leadTimeDays,
    cutoffTime: windowRef.cutoffTime,
    timezone: windowRef.timezone,
  }
}

function buildPaymentMethodSnapshot(method: PaymentMethodRef): Record<string, unknown> {
  return {
    id: method.id,
    code: method.code,
    name: method.name,
    providerKey: method.providerKey,
    terms: method.terms,
  }
}

function pickCurrency(rng: Rng, profile: PerfProfile): CurrencySpec {
  const index = rng.weighted(profile.currencies.map((entry) => entry.weight))
  return profile.currencies[index]
}

function resolveTaxRateForCurrency(
  rng: Rng,
  taxRates: readonly TaxRateRef[],
  currency: CurrencySpec,
): TaxRateRef {
  if (rng.chance(0.15)) {
    const exempt = taxRates.find((entry) => entry.code === 'perf-tax-exempt-0')
    if (exempt) return exempt
  }
  const preferred = taxRates.find((entry) => entry.code === currency.defaultTaxCode)
  return preferred ?? taxRates[0]
}

function resolveShippingMethodForCurrency(
  rng: Rng,
  methods: readonly ShippingMethodRef[],
  currency: CurrencySpec,
): ShippingMethodRef {
  const matching = methods.filter((entry) => entry.currencyCode === currency.code)
  if (matching.length) return rng.pick(matching)
  const fallback = methods.find((entry) => entry.code === currency.defaultShippingCode)
  return fallback ?? methods[0]
}

function scopeColumns(scope: SeedScope): { tenant_id: string; organization_id: string } {
  return { tenant_id: scope.tenantId, organization_id: scope.organizationId }
}

function resolveFulfillmentStatusForOrder(orderStatus: string): string {
  switch (orderStatus) {
    case 'fulfilled':
      return 'fulfilled'
    case 'in_fulfillment':
      return 'in_fulfillment'
    case 'canceled':
      return 'canceled'
    default:
      return 'confirmed'
  }
}

function resolveLineStatusForOrder(orderStatus: string, isFulfilled: boolean, hasReturn: boolean): string {
  if (hasReturn) return 'returned'
  if (orderStatus === 'canceled') return 'canceled'
  if (orderStatus === 'fulfilled' || isFulfilled) return 'delivered'
  if (orderStatus === 'in_fulfillment') return 'shipped'
  if (orderStatus === 'confirmed') return 'allocated'
  return 'pending'
}

function customerCount(ctx: GeneratorContext): number {
  return ctx.linkedCustomers && ctx.linkedCustomers.length > 0
    ? ctx.linkedCustomers.length
    : ctx.profile.syntheticCustomerCount
}

function customerForIndex(ctx: GeneratorContext, customerIndex: number): SyntheticCustomer {
  if (ctx.linkedCustomers && ctx.linkedCustomers.length > 0) {
    return ctx.linkedCustomers[customerIndex % ctx.linkedCustomers.length]
  }
  return syntheticCustomerForIndex(ctx, customerIndex)
}

function productCount(ctx: GeneratorContext): number {
  return ctx.linkedProducts && ctx.linkedProducts.length > 0
    ? ctx.linkedProducts.length
    : ctx.profile.syntheticProductCount
}

function resolveProductForLine(
  ctx: GeneratorContext,
  productIndex: number,
  currency: Currency,
): { product: SyntheticProduct; unitPriceNet?: Money } {
  if (ctx.linkedProducts && ctx.linkedProducts.length > 0) {
    const linked = ctx.linkedProducts[productIndex % ctx.linkedProducts.length]
    const currencyPrice = linked.pricesByCurrency?.[currency.code]
    const unitPriceNet =
      currencyPrice && !isNegativeMoney(currencyPrice)
        ? rescaleMoney(currencyPrice, currency, ROUND_TWO)
        : undefined
    return {
      product: {
        productId: linked.productId,
        variantId: linked.variantId,
        sku: linked.sku,
        name: linked.name,
        description: linked.description,
        unitPriceMinor: linked.unitPriceMinor,
        quantityUnit: linked.quantityUnit,
      },
      unitPriceNet,
    }
  }
  return { product: syntheticProductForIndex(ctx, productIndex) }
}

export function planOrder(ctx: GeneratorContext, orderIndex: number): OrderPlan {
  const rng = createRng(`${idNamespace(ctx)}|order-plan|${orderIndex}`)
  const bucket = pickBucket(rng, ctx.profile.orderBuckets).name
  const statusIdx = rng.weighted(ORDER_STATUS_WEIGHTS.map((entry) => entry.weight))
  const status = ORDER_STATUS_WEIGHTS[statusIdx].status
  const channel: ChannelRef = ctx.refs.channels[orderIndex % ctx.refs.channels.length]
  const customerIndex = rng.zipf(customerCount(ctx), 1.15)
  const customer = customerForIndex(ctx, customerIndex)
  const isHot = orderIndex < Math.min(ctx.profile.hotOrderCount, ctx.orderCount)
  const isRecent = isHot || rng.chance(0.12)
  const ageDays = isRecent
    ? rng.between(0.05, ctx.profile.recentWindowDays)
    : rng.between(ctx.profile.recentWindowDays, ctx.profile.historyDays)
  const createdAt = daysBefore(ctx.anchor, ageDays)
  const placedAt = clampToAnchor(daysAfter(createdAt, rng.between(0, 0.25)), ctx.anchor)
  return {
    index: orderIndex,
    id: orderIdForIndex(ctx, orderIndex),
    orderNumber: orderNumberForIndex(orderIndex),
    bucket,
    status,
    channelId: channel.id,
    customerIndex,
    customerId: customer.id,
    customerName: customer.displayName,
    isHot,
    isRecent,
    createdAt,
    placedAt,
  }
}

export function planQuote(ctx: GeneratorContext, quoteIndex: number): QuotePlan {
  const rng = createRng(`${idNamespace(ctx)}|quote-plan|${quoteIndex}`)
  const bucket = pickBucket(rng, ctx.profile.quoteBuckets).name
  const statusIdx = rng.weighted(QUOTE_STATUS_WEIGHTS.map((entry) => entry.weight))
  const status = QUOTE_STATUS_WEIGHTS[statusIdx].status
  const channel: ChannelRef = ctx.refs.channels[quoteIndex % ctx.refs.channels.length]
  const customerIndex = rng.zipf(customerCount(ctx), 1.15)
  const customer = customerForIndex(ctx, customerIndex)
  const id = quoteIdForIndex(ctx, quoteIndex)
  const isHot = quoteIndex < Math.min(ctx.profile.hotQuoteCount, ctx.quoteCount)
  const isRecent = isHot || rng.chance(0.15)
  const ageDays = isRecent
    ? rng.between(0.05, ctx.profile.recentWindowDays)
    : rng.between(ctx.profile.recentWindowDays, ctx.profile.historyDays)
  const createdAt = daysBefore(ctx.anchor, ageDays)
  const acceptanceToken = status === 'sent' || status === 'approved' ? acceptanceTokenForQuoteId(id) : null
  const convertedOrderId =
    status === 'confirmed' && ctx.orderCount > 0 ? orderIdForIndex(ctx, quoteIndex % ctx.orderCount) : null
  return {
    index: quoteIndex,
    id,
    quoteNumber: quoteNumberForIndex(quoteIndex),
    bucket,
    status,
    channelId: channel.id,
    customerIndex,
    customerId: customer.id,
    customerName: customer.displayName,
    acceptanceToken,
    convertedOrderId,
    isHot,
    isRecent,
    createdAt,
  }
}

type ComputedLine = {
  id: string
  lineNumber: number
  product: SyntheticProduct
  quantity: number
  discountPercent: number
  taxRatePercent: number
  unitPriceNet: Money
  unitPriceGross: Money
  discountAmount: Money
  taxAmount: Money
  totalNet: Money
  totalGross: Money
}

function computeLine(
  currency: Currency,
  id: string,
  lineNumber: number,
  product: SyntheticProduct,
  quantity: number,
  discountPercent: number,
  taxRatePercent: number,
  unitPriceOverride?: Money,
): ComputedLine {
  const zero = zeroMoney(currency)
  const unitPriceNet = unitPriceOverride ?? moneyFromMinor(product.unitPriceMinor, currency)
  const unitTax = percentMoney(unitPriceNet, taxRatePercent)
  const unitPriceGross = addMoney(unitPriceNet, unitTax)
  const netBeforeDiscount = multiplyMoney(unitPriceNet, quantity)
  const rawDiscount =
    discountPercent > 0 ? multiplyMoney(netBeforeDiscount, (discountPercent / 100).toFixed(6)) : zero
  const rawNetSubtotal = maxMoney(subtractMoney(netBeforeDiscount, rawDiscount), zero)
  const discountAmount = roundMoney(rawDiscount, ROUND_TWO)
  const totalNet = roundMoney(rawNetSubtotal, ROUND_TWO)
  const taxAmount =
    taxRatePercent > 0
      ? roundMoney(multiplyMoney(rawNetSubtotal, (taxRatePercent / 100).toFixed(6)), ROUND_TWO)
      : zero
  const totalGross = roundMoney(addMoney(rawNetSubtotal, taxAmount), ROUND_TWO)
  return {
    id,
    lineNumber,
    product,
    quantity,
    discountPercent,
    taxRatePercent,
    unitPriceNet,
    unitPriceGross,
    discountAmount,
    taxAmount,
    totalNet,
    totalGross,
  }
}

function emptyOrderBatch(): GeneratedOrderBatch {
  return {
    rows: {
      sales_orders: [],
      sales_order_lines: [],
      sales_order_adjustments: [],
      sales_shipments: [],
      sales_shipment_items: [],
      sales_invoices: [],
      sales_invoice_lines: [],
      sales_returns: [],
      sales_return_lines: [],
      sales_credit_memos: [],
      sales_credit_memo_lines: [],
      sales_payments: [],
      sales_payment_allocations: [],
      sales_notes: [],
      sales_document_addresses: [],
      sales_document_tag_assignments: [],
    },
  }
}

function emptyQuoteBatch(): GeneratedQuoteBatch {
  return {
    rows: {
      sales_quotes: [],
      sales_quote_lines: [],
      sales_quote_adjustments: [],
      sales_notes: [],
      sales_document_addresses: [],
      sales_document_tag_assignments: [],
    },
  }
}

export function buildOrderBatch(ctx: GeneratorContext, start: number, end: number): GeneratedOrderBatch {
  const batch = emptyOrderBatch()
  const scoped = scopeColumns(ctx.scope)
  const upper = Math.min(end, ctx.orderCount)

  for (let orderIndex = start; orderIndex < upper; orderIndex += 1) {
    const plan = planOrder(ctx, orderIndex)
    const rng = createRng(`${idNamespace(ctx)}|order-detail|${orderIndex}`)
    const bucketSpec = ctx.profile.orderBuckets.find((entry) => entry.name === plan.bucket) ?? ctx.profile.orderBuckets[0]
    const currencySpec = pickCurrency(rng, ctx.profile)
    const currency = currencyForSpec(currencySpec)
    const taxRateRef = resolveTaxRateForCurrency(rng, ctx.refs.taxRates, currencySpec)
    const taxRatePercent = Number(taxRateRef.rate)
    const shippingMethod = resolveShippingMethodForCurrency(rng, ctx.refs.shippingMethods, currencySpec)
    const deliveryWindow = rng.pick(ctx.refs.deliveryWindows)
    const paymentMethod = rng.pick(ctx.refs.paymentMethods)
    const customer = customerForIndex(ctx, plan.customerIndex)

    const lineCount = rng.int(bucketSpec.minLines, bucketSpec.maxLines)
    const availableProducts = productCount(ctx)
    const productIndices = rng.distinctIndices(availableProducts, lineCount, () =>
      rng.zipf(availableProducts, 1.05),
    )

    const computedLines: ComputedLine[] = []
    for (let idx = 0; idx < lineCount; idx += 1) {
      const { product, unitPriceNet } = resolveProductForLine(ctx, productIndices[idx % productIndices.length], currency)
      const quantity = rng.int(1, 12)
      const discountPercent = rng.chance(0.25) ? rng.pick([5, 10, 15] as const) : 0
      const lineId = seedRecordId(ctx, 'order-line', orderIndex, idx)
      computedLines.push(
        computeLine(currency, lineId, idx + 1, product, quantity, discountPercent, taxRatePercent, unitPriceNet),
      )
    }

    const zero = zeroMoney(currency)
    let subtotalNet = zero
    let subtotalGross = zero
    let discountTotal = zero
    let taxTotal = zero
    for (const line of computedLines) {
      subtotalNet = addMoney(subtotalNet, line.totalNet)
      subtotalGross = addMoney(subtotalGross, line.totalGross)
      discountTotal = addMoney(discountTotal, line.discountAmount)
      taxTotal = addMoney(taxTotal, line.taxAmount)
    }

    let runningNet = subtotalNet
    let runningGross = subtotalGross
    let shippingNet = zero
    let shippingGross = zero
    let surchargeTotal = zero
    let adjustmentPosition = 0

    // Optional shipping adjustment
    if (rng.chance(ctx.profile.shippingAdjustmentShare)) {
      const shipNet = createMoney(shippingMethod.baseRateNet, currency)
      const shipTax = percentMoney(shipNet, taxRatePercent)
      const shipGross = addMoney(shipNet, shipTax)
      shippingNet = addMoney(shippingNet, shipNet)
      shippingGross = addMoney(shippingGross, shipGross)
      runningNet = addMoney(runningNet, shipNet)
      runningGross = addMoney(runningGross, shipGross)
      taxTotal = addMoney(taxTotal, shipTax)
      batch.rows.sales_order_adjustments.push({
        id: seedRecordId(ctx, 'order-adj', orderIndex, adjustmentPosition),
        order_id: plan.id,
        order_line_id: null,
        ...scoped,
        scope: 'order',
        kind: 'shipping',
        code: shippingMethod.code,
        label: shippingMethod.name,
        calculator_key: null,
        promotion_id: null,
        rate: '0',
        amount_net: moneyToFixed(shipNet),
        amount_gross: moneyToFixed(shipGross),
        currency_code: currency.code,
        metadata: JSON.stringify({ taxRate: taxRatePercent }),
        position: adjustmentPosition,
        created_at: plan.createdAt,
        updated_at: plan.placedAt,
        deleted_at: null,
      })
      adjustmentPosition += 1
    }

    // Optional order-level discount adjustment (capped at <= 15% of line subtotal)
    if (rng.chance(ctx.profile.discountAdjustmentShare) && Number(moneyToFixed(subtotalNet)) > 20) {
      const ratePct = rng.pick([5, 10] as const)
      const discNet = percentMoney(subtotalNet, ratePct)
      const discTax = percentMoney(discNet, taxRatePercent)
      const discGross = addMoney(discNet, discTax)
      discountTotal = addMoney(discountTotal, discNet)
      runningNet = maxMoney(subtractMoney(runningNet, discNet), zero)
      runningGross = maxMoney(subtractMoney(runningGross, discGross), zero)
      taxTotal = maxMoney(subtractMoney(taxTotal, discTax), zero)
      batch.rows.sales_order_adjustments.push({
        id: seedRecordId(ctx, 'order-adj', orderIndex, adjustmentPosition),
        order_id: plan.id,
        order_line_id: null,
        ...scoped,
        scope: 'order',
        kind: 'discount',
        code: `PERF-DISC-${ratePct}`,
        label: `Volume Discount ${ratePct}%`,
        calculator_key: null,
        promotion_id: null,
        rate: String(ratePct),
        amount_net: moneyToFixed(discNet),
        amount_gross: moneyToFixed(discGross),
        currency_code: currency.code,
        metadata: JSON.stringify({ taxRate: taxRatePercent }),
        position: adjustmentPosition,
        created_at: plan.createdAt,
        updated_at: plan.placedAt,
        deleted_at: null,
      })
      adjustmentPosition += 1
    }

    // Optional surcharge adjustment
    if (rng.chance(ctx.profile.surchargeAdjustmentShare)) {
      const surNet = moneyFromMinor(rng.int(250, 1500), currency)
      const surTax = percentMoney(surNet, taxRatePercent)
      const surGross = addMoney(surNet, surTax)
      surchargeTotal = addMoney(surchargeTotal, surNet)
      runningNet = addMoney(runningNet, surNet)
      runningGross = addMoney(runningGross, surGross)
      taxTotal = addMoney(taxTotal, surTax)
      batch.rows.sales_order_adjustments.push({
        id: seedRecordId(ctx, 'order-adj', orderIndex, adjustmentPosition),
        order_id: plan.id,
        order_line_id: null,
        ...scoped,
        scope: 'order',
        kind: 'surcharge',
        code: 'HANDLING',
        label: 'Special Handling Fee',
        calculator_key: null,
        promotion_id: null,
        rate: '0',
        amount_net: moneyToFixed(surNet),
        amount_gross: moneyToFixed(surGross),
        currency_code: currency.code,
        metadata: JSON.stringify({ taxRate: taxRatePercent }),
        position: adjustmentPosition,
        created_at: plan.createdAt,
        updated_at: plan.placedAt,
        deleted_at: null,
      })
      adjustmentPosition += 1
    }

    // Fulfillment & Shipments
    const fulfilledByLine = new Map<string, number>()
    const shouldShip = plan.status === 'fulfilled' || plan.status === 'in_fulfillment'
    if (shouldShip) {
      const shipmentCount = plan.status === 'fulfilled' && computedLines.length >= 4 && rng.chance(0.3) ? 2 : 1
      for (let shipIdx = 0; shipIdx < shipmentCount; shipIdx += 1) {
        const shipmentId = seedRecordId(ctx, 'shipment', orderIndex, shipIdx)
        const shipmentStatusValue =
          plan.status === 'fulfilled' ? 'delivered' : rng.pick(['packed', 'shipped', 'in_transit'] as const)
        const shipmentStatusEntry = findStatusEntry(ctx.refs.statuses.shipment, shipmentStatusValue)
        const shippedAt = clampToAnchor(daysAfter(plan.placedAt, rng.between(0.5, 2.5) + shipIdx), ctx.anchor)
        const deliveredAt =
          shipmentStatusValue === 'delivered'
            ? clampToAnchor(daysAfter(shippedAt, rng.between(1, 4)), ctx.anchor)
            : null
        const trackingNumber = `TRK-${String(orderIndex + 1).padStart(7, '0')}-${shipIdx + 1}`

        const linesForShipment = computedLines.filter((_, idx) => {
          if (shipmentCount === 1) {
            return plan.status === 'fulfilled' ? true : idx < Math.max(1, Math.ceil(computedLines.length / 2))
          }
          return idx % shipmentCount === shipIdx
        })

        const itemsSnapshot: ShipmentItemSnapshot[] = []
        let declaredNet = zero
        let declaredGross = zero
        for (const line of linesForShipment) {
          const qtyToShip =
            plan.status === 'fulfilled' ? line.quantity : Math.max(1, Math.floor(line.quantity / 2))
          fulfilledByLine.set(line.id, (fulfilledByLine.get(line.id) ?? 0) + qtyToShip)
          const itemId = seedRecordId(ctx, 'shipment-item', orderIndex, shipIdx, line.lineNumber)
          batch.rows.sales_shipment_items.push({
            id: itemId,
            shipment_id: shipmentId,
            order_line_id: line.id,
            ...scoped,
            quantity: qtyToShip.toFixed(4),
            metadata: null,
          })
          itemsSnapshot.push({
            id: itemId,
            orderLineId: line.id,
            orderLineName: line.product.name,
            orderLineNumber: line.lineNumber,
            quantity: qtyToShip,
            metadata: null,
          })
          declaredNet = addMoney(declaredNet, roundMoney(multiplyMoney(line.unitPriceNet, qtyToShip), ROUND_TWO))
          declaredGross = addMoney(declaredGross, roundMoney(multiplyMoney(line.unitPriceGross, qtyToShip), ROUND_TWO))
        }

        batch.rows.sales_shipments.push({
          id: shipmentId,
          order_id: plan.id,
          ...scoped,
          shipment_number: shipmentNumberForIndex(orderIndex, shipIdx),
          shipping_method_id: shippingMethod.id,
          status_entry_id: shipmentStatusEntry?.id ?? null,
          status: shipmentStatusValue,
          carrier_name: rng.pick(CARRIER_NAMES),
          tracking_numbers: JSON.stringify([trackingNumber]),
          shipped_at: shippedAt,
          delivered_at: deliveredAt,
          weight_value: rng.between(0.8, 28.5).toFixed(4),
          weight_unit: 'kg',
          declared_value_net: moneyToFixed(declaredNet),
          declared_value_gross: moneyToFixed(declaredGross),
          currency_code: currency.code,
          notes: null,
          metadata: JSON.stringify({ seed: 'sales.perf' }),
          items_snapshot: JSON.stringify(itemsSnapshot),
          created_at: shippedAt,
          updated_at: deliveredAt ?? shippedAt,
          deleted_at: null,
        })
      }
    }

    const preReturnGrandTotalNet = runningNet
    const preReturnGrandTotalGross = runningGross
    // Optional Return (subset of fulfilled orders)
    const returnedByLine = new Map<string, number>()
    let hasReturn = false
    let returnLineTotalNet = zero
    let returnLineTotalGross = zero
    if (plan.status === 'fulfilled' && rng.chance(ctx.profile.returnEligibleShare)) {
      hasReturn = true
      const returnId = seedRecordId(ctx, 'return', orderIndex)
      const returnedAt = clampToAnchor(daysAfter(plan.placedAt, rng.between(5, 18)), ctx.anchor)
      const returnTargetLine = computedLines[0]
      const qtyReturned = Math.max(1, Math.min(returnTargetLine.quantity, Math.ceil(returnTargetLine.quantity / 2)))
      returnedByLine.set(returnTargetLine.id, qtyReturned)
      returnLineTotalNet = roundMoney(multiplyMoney(returnTargetLine.unitPriceNet, qtyReturned), ROUND_TWO)
      returnLineTotalGross = roundMoney(multiplyMoney(returnTargetLine.unitPriceGross, qtyReturned), ROUND_TWO)

      batch.rows.sales_returns.push({
        id: returnId,
        order_id: plan.id,
        ...scoped,
        return_number: returnNumberForIndex(orderIndex),
        status_entry_id: null,
        status: 'received',
        reason: rng.pick(RETURN_REASONS),
        notes: 'Verified returned parcel at warehouse inspection bench.',
        returned_at: returnedAt,
        created_at: returnedAt,
        updated_at: returnedAt,
        deleted_at: null,
      })
      batch.rows.sales_return_lines.push({
        id: seedRecordId(ctx, 'return-line', orderIndex, 0),
        return_id: returnId,
        order_line_id: returnTargetLine.id,
        ...scoped,
        quantity_returned: qtyReturned.toFixed(4),
        unit_price_net: moneyToFixed(returnTargetLine.unitPriceNet),
        unit_price_gross: moneyToFixed(returnTargetLine.unitPriceGross),
        total_net_amount: moneyToFixed(returnLineTotalNet),
        total_gross_amount: moneyToFixed(returnLineTotalGross),
        created_at: returnedAt,
        updated_at: returnedAt,
        deleted_at: null,
      })

      // Mirror return adjustment on order (negative credit, reducing grand total)
      runningNet = maxMoney(subtractMoney(runningNet, returnLineTotalNet), zero)
      runningGross = maxMoney(subtractMoney(runningGross, returnLineTotalGross), zero)
      batch.rows.sales_order_adjustments.push({
        id: seedRecordId(ctx, 'order-adj', orderIndex, adjustmentPosition),
        order_id: plan.id,
        order_line_id: returnTargetLine.id,
        ...scoped,
        scope: 'line',
        kind: 'return',
        code: returnNumberForIndex(orderIndex),
        label: `Return ${returnNumberForIndex(orderIndex)}`,
        calculator_key: null,
        promotion_id: null,
        rate: '0',
        amount_net: `-${moneyToFixed(returnLineTotalNet)}`,
        amount_gross: `-${moneyToFixed(returnLineTotalGross)}`,
        currency_code: currency.code,
        metadata: JSON.stringify({ returnId }),
        position: adjustmentPosition,
        created_at: returnedAt,
        updated_at: returnedAt,
        deleted_at: null,
      })
      adjustmentPosition += 1
    }

    const grandTotalNet = runningNet
    const grandTotalGross = runningGross
    const paymentTargetGross = hasReturn ? preReturnGrandTotalGross : grandTotalGross

    // Optional Invoice (eligible non-draft, non-canceled orders)
    const invoicedByLine = new Map<string, number>()
    const invoiceEligible =
      plan.status === 'confirmed' || plan.status === 'in_fulfillment' || plan.status === 'fulfilled'
    const hasInvoice = invoiceEligible && rng.chance(ctx.profile.invoiceEligibleShare)
    const invoiceId: string | null = hasInvoice ? seedRecordId(ctx, 'invoice', orderIndex) : null
    const invoiceIssueDate = hasInvoice ? clampToAnchor(daysAfter(plan.placedAt, rng.between(0.1, 2)), ctx.anchor) : null

    // Payments & Allocations (computed before invoice header so invoice paid/outstanding stays exact)
    let paidTotal = zero
    let refundedTotal = zero
    let orderPaymentStatus = 'pending'
    const shouldHavePayment =
      plan.status === 'fulfilled'
      || plan.status === 'in_fulfillment'
      || (plan.status === 'confirmed' && rng.chance(0.75))

    if (shouldHavePayment && Number(moneyToFixed(paymentTargetGross)) > 0) {
      const fullyPaid = plan.status === 'fulfilled' || rng.chance(0.7)
      const splitIntoTwo = fullyPaid && !hasReturn && rng.chance(0.2) && Number(moneyToFixed(paymentTargetGross)) >= 20
      const paymentParts: Money[] = splitIntoTwo
        ? (() => {
            const first = roundMoney(multiplyMoney(paymentTargetGross, '0.5'), ROUND_TWO)
            const second = subtractMoney(paymentTargetGross, first)
            return [first, second]
          })()
        : fullyPaid
          ? [paymentTargetGross]
          : [roundMoney(multiplyMoney(paymentTargetGross, '0.4'), ROUND_TWO)]

      for (let payIdx = 0; payIdx < paymentParts.length; payIdx += 1) {
        const payAmount = paymentParts[payIdx]
        const paymentId = seedRecordId(ctx, 'payment', orderIndex, payIdx)
        const receivedAt = clampToAnchor(daysAfter(plan.placedAt, rng.between(0.05, 1.5) + payIdx), ctx.anchor)
        const isRefunded = hasReturn && payIdx === 0 && Number(moneyToFixed(returnLineTotalGross)) <= Number(moneyToFixed(payAmount))
        const payRefund = isRefunded ? returnLineTotalGross : zero
        const paymentStatusValue = isRefunded ? 'refunded' : fullyPaid ? 'received' : 'captured'
        const paymentStatusEntry = findStatusEntry(ctx.refs.statuses.payment, paymentStatusValue)
        paidTotal = addMoney(paidTotal, payAmount)
        refundedTotal = addMoney(refundedTotal, payRefund)

        batch.rows.sales_payments.push({
          id: paymentId,
          order_id: plan.id,
          payment_method_id: paymentMethod.id,
          ...scoped,
          payment_reference: paymentReferenceForIndex(orderIndex, payIdx),
          operation_key: null,
          status_entry_id: paymentStatusEntry?.id ?? null,
          status: paymentStatusValue,
          amount: moneyToFixed(payAmount),
          currency_code: currency.code,
          captured_amount: moneyToFixed(payAmount),
          refunded_amount: moneyToFixed(payRefund),
          received_at: receivedAt,
          captured_at: receivedAt,
          metadata: JSON.stringify({ seed: 'sales.perf' }),
          custom_field_set_id: null,
          created_at: receivedAt,
          updated_at: receivedAt,
          deleted_at: null,
        })
        batch.rows.sales_payment_allocations.push({
          id: seedRecordId(ctx, 'payment-allocation', orderIndex, payIdx),
          payment_id: paymentId,
          order_id: plan.id,
          invoice_id: invoiceId,
          ...scoped,
          amount: moneyToFixed(payAmount),
          currency_code: currency.code,
          metadata: null,
        })
      }

      orderPaymentStatus =
        Number(moneyToFixed(refundedTotal)) > 0
          ? 'refunded'
          : Number(moneyToFixed(paidTotal)) >= Number(moneyToFixed(grandTotalGross))
            ? 'received'
            : 'authorized'
    } else if (plan.status === 'canceled') {
      orderPaymentStatus = 'canceled'
    }

    const outstanding = maxMoney(addMoney(subtractMoney(grandTotalGross, paidTotal), refundedTotal), zero)

    if (invoiceId && invoiceIssueDate) {
      const dueDate = daysAfter(invoiceIssueDate, 14)
      for (const line of computedLines) {
        invoicedByLine.set(line.id, line.quantity)
        batch.rows.sales_invoice_lines.push({
          id: seedRecordId(ctx, 'invoice-line', orderIndex, line.lineNumber),
          invoice_id: invoiceId,
          order_line_id: line.id,
          ...scoped,
          line_number: line.lineNumber,
          kind: 'product',
          service_id: null,
          name: line.product.name,
          sku: line.product.sku,
          description: line.product.description,
          quantity: line.quantity.toFixed(4),
          quantity_unit: line.product.quantityUnit,
          normalized_quantity: line.quantity.toFixed(6),
          normalized_unit: line.product.quantityUnit,
          uom_snapshot: null,
          currency_code: currency.code,
          unit_price_net: moneyToFixed(line.unitPriceNet),
          unit_price_gross: moneyToFixed(line.unitPriceGross),
          discount_amount: moneyToFixed(line.discountAmount),
          discount_percent: line.discountPercent.toFixed(4),
          tax_rate: line.taxRatePercent.toFixed(4),
          tax_amount: moneyToFixed(line.taxAmount),
          total_net_amount: moneyToFixed(line.totalNet),
          total_gross_amount: moneyToFixed(line.totalGross),
          metadata: null,
        })
      }

      const invoiceGrandTotalNet = hasReturn ? preReturnGrandTotalNet : grandTotalNet
      const invoiceGrandTotalGross = hasReturn ? preReturnGrandTotalGross : grandTotalGross
      const invoiceOutstanding = maxMoney(subtractMoney(invoiceGrandTotalGross, paidTotal), zero)
      const invoiceStatus =
        Number(moneyToFixed(invoiceOutstanding)) === 0
          ? 'paid'
          : Number(moneyToFixed(paidTotal)) > 0
            ? 'partially_paid'
            : 'issued'
      batch.rows.sales_invoices.push({
        id: invoiceId,
        order_id: plan.id,
        ...scoped,
        invoice_number: invoiceNumberForIndex(orderIndex),
        status_entry_id: null,
        status: invoiceStatus,
        issue_date: invoiceIssueDate,
        due_date: dueDate,
        currency_code: currency.code,
        subtotal_net_amount: moneyToFixed(invoiceGrandTotalNet),
        subtotal_gross_amount: moneyToFixed(invoiceGrandTotalGross),
        discount_total_amount: moneyToFixed(discountTotal),
        tax_total_amount: moneyToFixed(taxTotal),
        grand_total_net_amount: moneyToFixed(invoiceGrandTotalNet),
        grand_total_gross_amount: moneyToFixed(invoiceGrandTotalGross),
        paid_total_amount: moneyToFixed(paidTotal),
        outstanding_amount: moneyToFixed(invoiceOutstanding),
        metadata: JSON.stringify({ seed: 'sales.perf' }),
        custom_field_set_id: null,
        created_at: invoiceIssueDate,
        updated_at: invoiceIssueDate,
        deleted_at: null,
      })

      // Optional Credit Memo (for invoiced orders with returns or creditMemoEligibleShare)
      if (hasReturn || rng.chance(ctx.profile.creditMemoEligibleShare)) {
        const creditMemoId = seedRecordId(ctx, 'credit-memo', orderIndex)
        const cmIssueDate = clampToAnchor(daysAfter(invoiceIssueDate, rng.between(2, 10)), ctx.anchor)
        const cmLine = computedLines[0]
        const cmQty = Math.max(1, Math.min(cmLine.quantity, returnedByLine.get(cmLine.id) ?? 1))
        const cmNet = roundMoney(multiplyMoney(cmLine.unitPriceNet, cmQty), ROUND_TWO)
        const cmTax = percentMoney(cmNet, cmLine.taxRatePercent)
        const cmGross = addMoney(cmNet, cmTax)
        batch.rows.sales_credit_memos.push({
          id: creditMemoId,
          order_id: plan.id,
          invoice_id: invoiceId,
          ...scoped,
          credit_memo_number: creditMemoNumberForIndex(orderIndex),
          status_entry_id: null,
          status: 'issued',
          reason: hasReturn ? 'Returned items credit' : 'Price adjustment credit',
          issue_date: cmIssueDate,
          currency_code: currency.code,
          subtotal_net_amount: moneyToFixed(cmNet),
          subtotal_gross_amount: moneyToFixed(cmGross),
          tax_total_amount: moneyToFixed(cmTax),
          grand_total_net_amount: moneyToFixed(cmNet),
          grand_total_gross_amount: moneyToFixed(cmGross),
          metadata: JSON.stringify({ seed: 'sales.perf' }),
          custom_field_set_id: null,
          created_at: cmIssueDate,
          updated_at: cmIssueDate,
          deleted_at: null,
        })
        batch.rows.sales_credit_memo_lines.push({
          id: seedRecordId(ctx, 'credit-memo-line', orderIndex, 0),
          credit_memo_id: creditMemoId,
          order_line_id: cmLine.id,
          ...scoped,
          line_number: 1,
          kind: 'product',
          service_id: null,
          name: cmLine.product.name,
          sku: cmLine.product.sku,
          description: cmLine.product.description,
          quantity: cmQty.toFixed(4),
          quantity_unit: cmLine.product.quantityUnit,
          normalized_quantity: cmQty.toFixed(6),
          normalized_unit: cmLine.product.quantityUnit,
          uom_snapshot: null,
          currency_code: currency.code,
          unit_price_net: moneyToFixed(cmLine.unitPriceNet),
          unit_price_gross: moneyToFixed(cmLine.unitPriceGross),
          tax_rate: cmLine.taxRatePercent.toFixed(4),
          tax_amount: moneyToFixed(cmTax),
          total_net_amount: moneyToFixed(cmNet),
          total_gross_amount: moneyToFixed(cmGross),
          metadata: null,
        })
      }
    }

    // Order Lines
    for (const line of computedLines) {
      const fulfilledQty = fulfilledByLine.get(line.id) ?? 0
      const invoicedQty = invoicedByLine.get(line.id) ?? 0
      const returnedQty = returnedByLine.get(line.id) ?? 0
      const lineStatusValue = resolveLineStatusForOrder(plan.status, fulfilledQty >= line.quantity, returnedQty > 0)
      const lineStatusEntry = findStatusEntry(ctx.refs.statuses.orderLine, lineStatusValue)
      batch.rows.sales_order_lines.push({
        id: line.id,
        order_id: plan.id,
        ...scoped,
        line_number: line.lineNumber,
        kind: 'product',
        status_entry_id: lineStatusEntry?.id ?? null,
        status: lineStatusValue,
        product_id: line.product.productId,
        product_variant_id: line.product.variantId,
        service_id: null,
        catalog_snapshot: JSON.stringify({
          product: { id: line.product.productId, title: line.product.name, sku: line.product.sku },
          variant: { id: line.product.variantId, sku: line.product.sku, name: line.product.name },
        }),
        name: line.product.name,
        description: line.product.description,
        comment: null,
        quantity: line.quantity.toFixed(4),
        quantity_unit: line.product.quantityUnit,
        normalized_quantity: line.quantity.toFixed(6),
        normalized_unit: line.product.quantityUnit,
        uom_snapshot: null,
        reserved_quantity: plan.status === 'confirmed' ? line.quantity.toFixed(4) : '0.0000',
        fulfilled_quantity: fulfilledQty.toFixed(4),
        invoiced_quantity: invoicedQty.toFixed(4),
        returned_quantity: returnedQty.toFixed(4),
        currency_code: currency.code,
        unit_price_net: moneyToFixed(line.unitPriceNet),
        unit_price_gross: moneyToFixed(line.unitPriceGross),
        discount_amount: moneyToFixed(line.discountAmount),
        discount_percent: line.discountPercent.toFixed(4),
        tax_rate: line.taxRatePercent.toFixed(4),
        tax_amount: moneyToFixed(line.taxAmount),
        total_net_amount: moneyToFixed(line.totalNet),
        total_gross_amount: moneyToFixed(line.totalGross),
        amounts_mode: 'computed',
        configuration: null,
        promotion_code: null,
        promotion_snapshot: null,
        metadata: JSON.stringify({ seed: 'sales.perf' }),
        custom_field_set_id: null,
        created_at: plan.createdAt,
        updated_at: plan.placedAt,
        deleted_at: null,
      })
    }

    // Addresses (billing + shipping)
    const billingAddressId = seedRecordId(ctx, 'order-addr-billing', orderIndex)
    const shippingAddressId = seedRecordId(ctx, 'order-addr-shipping', orderIndex)
    batch.rows.sales_document_addresses.push(
      {
        id: billingAddressId,
        ...scoped,
        document_id: plan.id,
        document_kind: 'order',
        customer_address_id: null,
        name: customer.billingAddress.name,
        purpose: 'billing',
        company_name: customer.billingAddress.companyName,
        address_line1: customer.billingAddress.addressLine1,
        address_line2: customer.billingAddress.addressLine2,
        city: customer.billingAddress.city,
        region: customer.billingAddress.region,
        postal_code: customer.billingAddress.postalCode,
        country: customer.billingAddress.country,
        building_number: null,
        flat_number: null,
        latitude: customer.billingAddress.latitude,
        longitude: customer.billingAddress.longitude,
        custom_values: null,
        order_id: plan.id,
        quote_id: null,
        created_at: plan.createdAt,
        updated_at: plan.placedAt,
        deleted_at: null,
      },
      {
        id: shippingAddressId,
        ...scoped,
        document_id: plan.id,
        document_kind: 'order',
        customer_address_id: null,
        name: customer.shippingAddress.name,
        purpose: 'shipping',
        company_name: customer.shippingAddress.companyName,
        address_line1: customer.shippingAddress.addressLine1,
        address_line2: customer.shippingAddress.addressLine2,
        city: customer.shippingAddress.city,
        region: customer.shippingAddress.region,
        postal_code: customer.shippingAddress.postalCode,
        country: customer.shippingAddress.country,
        building_number: null,
        flat_number: null,
        latitude: customer.shippingAddress.latitude,
        longitude: customer.shippingAddress.longitude,
        custom_values: null,
        order_id: plan.id,
        quote_id: null,
        created_at: plan.createdAt,
        updated_at: plan.placedAt,
        deleted_at: null,
      },
    )

    // Notes
    const noteCount = rng.int(bucketSpec.minNotes, bucketSpec.maxNotes)
    for (let noteIdx = 0; noteIdx < noteCount; noteIdx += 1) {
      const noteCreatedAt = clampToAnchor(daysAfter(plan.createdAt, rng.between(0.05, 5)), ctx.anchor)
      const ownerRoll = rng.next()
      const authorUserId = ctx.refs.owners.length
        ? ctx.refs.owners[Math.floor(ownerRoll * ctx.refs.owners.length)]
        : null
      batch.rows.sales_notes.push({
        id: seedRecordId(ctx, 'order-note', orderIndex, noteIdx),
        ...scoped,
        context_type: 'order',
        context_id: plan.id,
        order_id: plan.id,
        quote_id: null,
        author_user_id: authorUserId,
        appearance_icon: 'lucide:sticky-note',
        appearance_color: '#0ea5e9',
        body: `${rng.pick(NOTE_TEMPLATES)} (${plan.orderNumber})`,
        created_at: noteCreatedAt,
        updated_at: noteCreatedAt,
        deleted_at: null,
      })
    }

    // Tag Assignments (Zipf-distributed)
    const tagCount = rng.int(ctx.profile.minTagsPerDocument, ctx.profile.maxTagsPerDocument)
    if (tagCount > 0 && ctx.refs.tags.length > 0) {
      const tagIndices = rng.distinctIndices(ctx.refs.tags.length, tagCount, () => rng.zipf(ctx.refs.tags.length, 1.15))
      for (const tagIdx of tagIndices) {
        const tag = ctx.refs.tags[tagIdx]
        batch.rows.sales_document_tag_assignments.push({
          id: seedRecordId(ctx, 'order-tag', orderIndex, tagIdx),
          ...scoped,
          tag_id: tag.id,
          document_id: plan.id,
          document_kind: 'order',
          order_id: plan.id,
          quote_id: null,
          created_at: plan.createdAt,
          updated_at: plan.createdAt,
        })
      }
    }

    // Order header
    const orderStatusEntry = findStatusEntry(ctx.refs.statuses.order, plan.status)
    const fulfillmentStatusValue = resolveFulfillmentStatusForOrder(plan.status)
    const fulfillmentStatusEntry = findStatusEntry(ctx.refs.statuses.order, fulfillmentStatusValue)
    const paymentStatusEntry = findStatusEntry(ctx.refs.statuses.payment, orderPaymentStatus)
    const totalsSnapshot = {
      subtotalNetAmount: moneyToNumber(grandTotalNet),
      subtotalGrossAmount: moneyToNumber(grandTotalGross),
      discountTotalAmount: moneyToNumber(discountTotal),
      taxTotalAmount: moneyToNumber(taxTotal),
      shippingNetAmount: moneyToNumber(shippingNet),
      shippingGrossAmount: moneyToNumber(shippingGross),
      surchargeTotalAmount: moneyToNumber(surchargeTotal),
      grandTotalNetAmount: moneyToNumber(grandTotalNet),
      grandTotalGrossAmount: moneyToNumber(grandTotalGross),
      paidTotalAmount: moneyToNumber(paidTotal),
      refundedTotalAmount: moneyToNumber(refundedTotal),
      outstandingAmount: moneyToNumber(outstanding),
      currencyCode: currency.code,
    }
    const expectedDeliveryAt = daysAfter(plan.placedAt, (deliveryWindow.leadTimeDays ?? 3) + 2)
    const dueAt = daysAfter(plan.placedAt, 14)

    batch.rows.sales_orders.push({
      id: plan.id,
      ...scoped,
      order_number: plan.orderNumber,
      external_reference: `EXT-${plan.orderNumber}`,
      customer_reference: `PO-${String(100_000 + orderIndex)}`,
      customer_entity_id: customer.id,
      customer_contact_id: customer.contactId,
      customer_snapshot: JSON.stringify(buildCustomerSnapshot(customer)),
      billing_address_id: billingAddressId,
      shipping_address_id: shippingAddressId,
      billing_address_snapshot: JSON.stringify(customer.billingAddress),
      shipping_address_snapshot: JSON.stringify(customer.shippingAddress),
      address_custom_values: null,
      currency_code: currency.code,
      exchange_rate: '1.0000',
      status_entry_id: orderStatusEntry?.id ?? null,
      status: plan.status,
      fulfillment_status_entry_id: fulfillmentStatusEntry?.id ?? null,
      fulfillment_status: fulfillmentStatusValue,
      payment_status_entry_id: paymentStatusEntry?.id ?? null,
      payment_status: orderPaymentStatus,
      tax_strategy_key: null,
      discount_strategy_key: null,
      tax_info: JSON.stringify({ code: taxRateRef.code, rate: taxRatePercent }),
      shipping_method_snapshot: JSON.stringify(buildShippingMethodSnapshot(shippingMethod)),
      delivery_window_snapshot: JSON.stringify(buildDeliveryWindowSnapshot(deliveryWindow)),
      payment_method_snapshot: JSON.stringify(buildPaymentMethodSnapshot(paymentMethod)),
      placed_at: plan.placedAt,
      expected_delivery_at: expectedDeliveryAt,
      due_at: dueAt,
      comments: `Performance order ${plan.orderNumber} for ${customer.displayName}.`,
      internal_notes: `Bucket=${plan.bucket}; channel=${plan.channelId}`,
      subtotal_net_amount: moneyToFixed(grandTotalNet),
      subtotal_gross_amount: moneyToFixed(grandTotalGross),
      discount_total_amount: moneyToFixed(discountTotal),
      tax_total_amount: moneyToFixed(taxTotal),
      shipping_net_amount: moneyToFixed(shippingNet),
      shipping_gross_amount: moneyToFixed(shippingGross),
      surcharge_total_amount: moneyToFixed(surchargeTotal),
      grand_total_net_amount: moneyToFixed(grandTotalNet),
      grand_total_gross_amount: moneyToFixed(grandTotalGross),
      totals_snapshot: JSON.stringify(totalsSnapshot),
      paid_total_amount: moneyToFixed(paidTotal),
      refunded_total_amount: moneyToFixed(refundedTotal),
      outstanding_amount: moneyToFixed(outstanding),
      totals_mode: 'computed',
      line_item_count: computedLines.length,
      cancellation_transition_id: null,
      staff_notification_deferred: false,
      metadata: JSON.stringify({ seed: 'sales.perf', bucket: plan.bucket }),
      custom_field_set_id: null,
      channel_id: plan.channelId,
      channel_ref_id: plan.channelId,
      shipping_method_id: shippingMethod.id,
      shipping_method_code: shippingMethod.code,
      shipping_method_ref_id: shippingMethod.id,
      delivery_window_id: deliveryWindow.id,
      delivery_window_code: deliveryWindow.code,
      delivery_window_ref_id: deliveryWindow.id,
      payment_method_id: paymentMethod.id,
      payment_method_code: paymentMethod.code,
      payment_method_ref_id: paymentMethod.id,
      created_at: plan.createdAt,
      updated_at: plan.placedAt,
      deleted_at: null,
    })
  }

  return batch
}

export function buildQuoteBatch(ctx: GeneratorContext, start: number, end: number): GeneratedQuoteBatch {
  const batch = emptyQuoteBatch()
  const scoped = scopeColumns(ctx.scope)
  const upper = Math.min(end, ctx.quoteCount)

  for (let quoteIndex = start; quoteIndex < upper; quoteIndex += 1) {
    const plan = planQuote(ctx, quoteIndex)
    const rng = createRng(`${idNamespace(ctx)}|quote-detail|${quoteIndex}`)
    const bucketSpec = ctx.profile.quoteBuckets.find((entry) => entry.name === plan.bucket) ?? ctx.profile.quoteBuckets[0]
    const currencySpec = pickCurrency(rng, ctx.profile)
    const currency = currencyForSpec(currencySpec)
    const taxRateRef = resolveTaxRateForCurrency(rng, ctx.refs.taxRates, currencySpec)
    const taxRatePercent = Number(taxRateRef.rate)
    const shippingMethod = resolveShippingMethodForCurrency(rng, ctx.refs.shippingMethods, currencySpec)
    const deliveryWindow = rng.pick(ctx.refs.deliveryWindows)
    const paymentMethod = rng.pick(ctx.refs.paymentMethods)

    const customer = customerForIndex(ctx, plan.customerIndex)

    const lineCount = rng.int(bucketSpec.minLines, bucketSpec.maxLines)
    const availableProducts = productCount(ctx)
    const productIndices = rng.distinctIndices(availableProducts, lineCount, () =>
      rng.zipf(availableProducts, 1.05),
    )

    const computedLines: ComputedLine[] = []
    for (let idx = 0; idx < lineCount; idx += 1) {
      const { product, unitPriceNet } = resolveProductForLine(ctx, productIndices[idx % productIndices.length], currency)
      const quantity = rng.int(1, 10)
      const discountPercent = rng.chance(0.3) ? rng.pick([5, 10, 15] as const) : 0
      const lineId = seedRecordId(ctx, 'quote-line', quoteIndex, idx)
      computedLines.push(
        computeLine(currency, lineId, idx + 1, product, quantity, discountPercent, taxRatePercent, unitPriceNet),
      )
    }

    const zero = zeroMoney(currency)
    let subtotalNet = zero
    let subtotalGross = zero
    let discountTotal = zero
    let taxTotal = zero
    for (const line of computedLines) {
      subtotalNet = addMoney(subtotalNet, line.totalNet)
      subtotalGross = addMoney(subtotalGross, line.totalGross)
      discountTotal = addMoney(discountTotal, line.discountAmount)
      taxTotal = addMoney(taxTotal, line.taxAmount)
    }

    let runningNet = subtotalNet
    let runningGross = subtotalGross
    let adjPosition = 0

    if (rng.chance(0.45) && Number(moneyToFixed(subtotalNet)) > 20) {
      const ratePct = rng.pick([5, 10] as const)
      const discNet = percentMoney(subtotalNet, ratePct)
      const discTax = percentMoney(discNet, taxRatePercent)
      const discGross = addMoney(discNet, discTax)
      discountTotal = addMoney(discountTotal, discNet)
      runningNet = maxMoney(subtractMoney(runningNet, discNet), zero)
      runningGross = maxMoney(subtractMoney(runningGross, discGross), zero)
      taxTotal = maxMoney(subtractMoney(taxTotal, discTax), zero)
      batch.rows.sales_quote_adjustments.push({
        id: seedRecordId(ctx, 'quote-adj', quoteIndex, adjPosition),
        quote_id: plan.id,
        quote_line_id: null,
        ...scoped,
        scope: 'order',
        kind: 'discount',
        code: `QUOTE-DISC-${ratePct}`,
        label: `Proposal Discount ${ratePct}%`,
        calculator_key: null,
        promotion_id: null,
        rate: String(ratePct),
        amount_net: moneyToFixed(discNet),
        amount_gross: moneyToFixed(discGross),
        currency_code: currency.code,
        metadata: JSON.stringify({ taxRate: taxRatePercent }),
        position: adjPosition,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
      adjPosition += 1
    }

    if (rng.chance(0.35)) {
      const shipNet = createMoney(shippingMethod.baseRateNet, currency)
      const shipTax = percentMoney(shipNet, taxRatePercent)
      const shipGross = addMoney(shipNet, shipTax)
      runningNet = addMoney(runningNet, shipNet)
      runningGross = addMoney(runningGross, shipGross)
      taxTotal = addMoney(taxTotal, shipTax)
      batch.rows.sales_quote_adjustments.push({
        id: seedRecordId(ctx, 'quote-adj', quoteIndex, adjPosition),
        quote_id: plan.id,
        quote_line_id: null,
        ...scoped,
        scope: 'order',
        kind: 'shipping',
        code: shippingMethod.code,
        label: shippingMethod.name,
        calculator_key: null,
        promotion_id: null,
        rate: '0',
        amount_net: moneyToFixed(shipNet),
        amount_gross: moneyToFixed(shipGross),
        currency_code: currency.code,
        metadata: JSON.stringify({ taxRate: taxRatePercent }),
        position: adjPosition,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
      adjPosition += 1
    }

    // Quote Lines
    const pendingLineStatus = findStatusEntry(ctx.refs.statuses.orderLine, 'pending')
    for (const line of computedLines) {
      batch.rows.sales_quote_lines.push({
        id: line.id,
        quote_id: plan.id,
        ...scoped,
        line_number: line.lineNumber,
        kind: 'product',
        status_entry_id: pendingLineStatus?.id ?? null,
        status: 'pending',
        product_id: line.product.productId,
        product_variant_id: line.product.variantId,
        service_id: null,
        catalog_snapshot: JSON.stringify({
          product: { id: line.product.productId, title: line.product.name, sku: line.product.sku },
          variant: { id: line.product.variantId, sku: line.product.sku, name: line.product.name },
        }),
        name: line.product.name,
        description: line.product.description,
        comment: null,
        quantity: line.quantity.toFixed(4),
        quantity_unit: line.product.quantityUnit,
        normalized_quantity: line.quantity.toFixed(6),
        normalized_unit: line.product.quantityUnit,
        uom_snapshot: null,
        currency_code: currency.code,
        unit_price_net: moneyToFixed(line.unitPriceNet),
        unit_price_gross: moneyToFixed(line.unitPriceGross),
        discount_amount: moneyToFixed(line.discountAmount),
        discount_percent: line.discountPercent.toFixed(4),
        tax_rate: line.taxRatePercent.toFixed(4),
        tax_amount: moneyToFixed(line.taxAmount),
        total_net_amount: moneyToFixed(line.totalNet),
        total_gross_amount: moneyToFixed(line.totalGross),
        configuration: null,
        promotion_code: null,
        promotion_snapshot: null,
        metadata: JSON.stringify({ seed: 'sales.perf' }),
        custom_field_set_id: null,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
    }

    // Quote Billing Address (+ optional Shipping Address)
    const billingAddressId = seedRecordId(ctx, 'quote-addr-billing', quoteIndex)
    const hasShippingAddress = rng.chance(0.6)
    const shippingAddressId = hasShippingAddress ? seedRecordId(ctx, 'quote-addr-shipping', quoteIndex) : null
    batch.rows.sales_document_addresses.push({
      id: billingAddressId,
      ...scoped,
      document_id: plan.id,
      document_kind: 'quote',
      customer_address_id: null,
      name: customer.billingAddress.name,
      purpose: 'billing',
      company_name: customer.billingAddress.companyName,
      address_line1: customer.billingAddress.addressLine1,
      address_line2: customer.billingAddress.addressLine2,
      city: customer.billingAddress.city,
      region: customer.billingAddress.region,
      postal_code: customer.billingAddress.postalCode,
      country: customer.billingAddress.country,
      building_number: null,
      flat_number: null,
      latitude: customer.billingAddress.latitude,
      longitude: customer.billingAddress.longitude,
      custom_values: null,
      order_id: null,
      quote_id: plan.id,
      created_at: plan.createdAt,
      updated_at: plan.createdAt,
      deleted_at: null,
    })
    if (shippingAddressId) {
      batch.rows.sales_document_addresses.push({
        id: shippingAddressId,
        ...scoped,
        document_id: plan.id,
        document_kind: 'quote',
        customer_address_id: null,
        name: customer.shippingAddress.name,
        purpose: 'shipping',
        company_name: customer.shippingAddress.companyName,
        address_line1: customer.shippingAddress.addressLine1,
        address_line2: customer.shippingAddress.addressLine2,
        city: customer.shippingAddress.city,
        region: customer.shippingAddress.region,
        postal_code: customer.shippingAddress.postalCode,
        country: customer.shippingAddress.country,
        building_number: null,
        flat_number: null,
        latitude: customer.shippingAddress.latitude,
        longitude: customer.shippingAddress.longitude,
        custom_values: null,
        order_id: null,
        quote_id: plan.id,
        created_at: plan.createdAt,
        updated_at: plan.createdAt,
        deleted_at: null,
      })
    }

    // Quote Notes
    const noteCount = rng.int(bucketSpec.minNotes, bucketSpec.maxNotes)
    for (let noteIdx = 0; noteIdx < noteCount; noteIdx += 1) {
      const noteCreatedAt = clampToAnchor(daysAfter(plan.createdAt, rng.between(0.05, 4)), ctx.anchor)
      const ownerRoll = rng.next()
      const authorUserId = ctx.refs.owners.length
        ? ctx.refs.owners[Math.floor(ownerRoll * ctx.refs.owners.length)]
        : null
      batch.rows.sales_notes.push({
        id: seedRecordId(ctx, 'quote-note', quoteIndex, noteIdx),
        ...scoped,
        context_type: 'quote',
        context_id: plan.id,
        order_id: null,
        quote_id: plan.id,
        author_user_id: authorUserId,
        appearance_icon: 'lucide:file-text',
        appearance_color: '#f59e0b',
        body: `${rng.pick(NOTE_TEMPLATES)} (${plan.quoteNumber})`,
        created_at: noteCreatedAt,
        updated_at: noteCreatedAt,
        deleted_at: null,
      })
    }

    // Quote Tag Assignments
    const tagCount = rng.int(ctx.profile.minTagsPerDocument, ctx.profile.maxTagsPerDocument)
    if (tagCount > 0 && ctx.refs.tags.length > 0) {
      const tagIndices = rng.distinctIndices(ctx.refs.tags.length, tagCount, () => rng.zipf(ctx.refs.tags.length, 1.15))
      for (const tagIdx of tagIndices) {
        const tag = ctx.refs.tags[tagIdx]
        batch.rows.sales_document_tag_assignments.push({
          id: seedRecordId(ctx, 'quote-tag', quoteIndex, tagIdx),
          ...scoped,
          tag_id: tag.id,
          document_id: plan.id,
          document_kind: 'quote',
          order_id: null,
          quote_id: plan.id,
          created_at: plan.createdAt,
          updated_at: plan.createdAt,
        })
      }
    }

    const quoteStatusEntry = findStatusEntry(ctx.refs.statuses.order, plan.status)
    const validFrom = plan.createdAt
    const validUntil = daysAfter(validFrom, rng.pick([14, 21, 30, 45] as const))
    const sentAt =
      plan.status === 'sent' || plan.status === 'approved' || plan.status === 'confirmed'
        ? clampToAnchor(daysAfter(plan.createdAt, rng.between(0.1, 1.5)), ctx.anchor)
        : null
    const totalsSnapshot = {
      subtotalNetAmount: moneyToNumber(runningNet),
      subtotalGrossAmount: moneyToNumber(runningGross),
      discountTotalAmount: moneyToNumber(discountTotal),
      taxTotalAmount: moneyToNumber(taxTotal),
      grandTotalNetAmount: moneyToNumber(runningNet),
      grandTotalGrossAmount: moneyToNumber(runningGross),
      currencyCode: currency.code,
    }

    batch.rows.sales_quotes.push({
      id: plan.id,
      ...scoped,
      quote_number: plan.quoteNumber,
      external_reference: `EXT-${plan.quoteNumber}`,
      customer_reference: `RFQ-${String(200_000 + quoteIndex)}`,
      status_entry_id: quoteStatusEntry?.id ?? null,
      status: plan.status,
      customer_entity_id: customer.id,
      customer_contact_id: customer.contactId,
      customer_snapshot: JSON.stringify(buildCustomerSnapshot(customer)),
      billing_address_id: billingAddressId,
      shipping_address_id: shippingAddressId,
      billing_address_snapshot: JSON.stringify(customer.billingAddress),
      shipping_address_snapshot: hasShippingAddress ? JSON.stringify(customer.shippingAddress) : null,
      address_custom_values: null,
      currency_code: currency.code,
      valid_from: validFrom,
      valid_until: validUntil,
      placed_at: plan.createdAt,
      comments: `Performance quote ${plan.quoteNumber} for ${customer.displayName}.`,
      tax_info: JSON.stringify({ code: taxRateRef.code, rate: taxRatePercent }),
      shipping_method_id: shippingMethod.id,
      shipping_method_code: shippingMethod.code,
      shipping_method_ref_id: shippingMethod.id,
      delivery_window_id: deliveryWindow.id,
      delivery_window_code: deliveryWindow.code,
      delivery_window_ref_id: deliveryWindow.id,
      payment_method_id: paymentMethod.id,
      payment_method_code: paymentMethod.code,
      payment_method_ref_id: paymentMethod.id,
      channel_id: plan.channelId,
      channel_ref_id: plan.channelId,
      shipping_method_snapshot: JSON.stringify(buildShippingMethodSnapshot(shippingMethod)),
      delivery_window_snapshot: JSON.stringify(buildDeliveryWindowSnapshot(deliveryWindow)),
      payment_method_snapshot: JSON.stringify(buildPaymentMethodSnapshot(paymentMethod)),
      subtotal_net_amount: moneyToFixed(runningNet),
      subtotal_gross_amount: moneyToFixed(runningGross),
      discount_total_amount: moneyToFixed(discountTotal),
      tax_total_amount: moneyToFixed(taxTotal),
      grand_total_net_amount: moneyToFixed(runningNet),
      grand_total_gross_amount: moneyToFixed(runningGross),
      totals_snapshot: JSON.stringify(totalsSnapshot),
      line_item_count: computedLines.length,
      metadata: JSON.stringify({ seed: 'sales.perf', bucket: plan.bucket }),
      custom_field_set_id: null,
      created_at: plan.createdAt,
      updated_at: sentAt ?? plan.createdAt,
      deleted_at: null,
      converted_order_id: plan.convertedOrderId,
      acceptance_token: plan.acceptanceToken,
      approval_requirement: null,
      sent_at: sentAt,
    })
  }

  return batch
}
