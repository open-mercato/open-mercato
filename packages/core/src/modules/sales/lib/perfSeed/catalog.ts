import { createHash } from 'node:crypto'
import {
  buildOrderBatch,
  formatAnchorDate,
  idNamespace,
  orderNumberForIndex,
  planOrder,
  planQuote,
  quoteNumberForIndex,
} from './generator'
import { createRng, type Rng } from './prng'
import {
  COMPANY_PREFIXES,
  NO_MATCH_TERMS,
  ORDER_STATUS_WEIGHTS,
  QUOTE_STATUS_WEIGHTS,
  type DocumentBucket,
} from './profile'
import type { GeneratorContext, ManifestCounts } from './types'

export type UniqueSearchTerm = {
  term: string
  orderId: string
  expected: number
}

export type PerfCatalog = {
  version: 1
  suite: 'sales'
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  orders: Record<DocumentBucket, string[]> & {
    hot: string[]
    recent: string[]
    byStatus: Record<string, string[]>
    byChannel: Record<string, string[]>
    numbers: string[]
  }
  quotes: Record<DocumentBucket, string[]> & {
    hot: string[]
    recent: string[]
    byStatus: Record<string, string[]>
    numbers: string[]
    acceptanceTokens: string[]
  }
  shipments: { ids: string[] }
  invoices: { ids: string[]; numbers: string[] }
  creditMemos: { ids: string[]; numbers: string[] }
  payments: { ids: string[]; references: string[] }
  returns: { ids: string[]; numbers: string[] }
  channels: Array<{ id: string; code: string; name: string }>
  shippingMethods: Array<{ id: string; code: string; name: string }>
  deliveryWindows: Array<{ id: string; code: string; name: string }>
  paymentMethods: Array<{ id: string; code: string; name: string }>
  taxRates: Array<{ id: string; code: string; rate: string }>
  tags: Array<{ id: string; slug: string; label: string }>
  customers: { ids: string[] }
  owners: string[]
  statuses: {
    order: Array<{ id: string; value: string }>
    orderLine: Array<{ id: string; value: string }>
    shipment: Array<{ id: string; value: string }>
    payment: Array<{ id: string; value: string }>
  }
  searchTerms: {
    unique: UniqueSearchTerm[]
    orderNumber: string[]
    quoteNumber: string[]
    prefix: string[]
    common: string[]
    noMatch: string[]
  }
}

export type PerfManifest = {
  version: 1
  suite: 'sales'
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  checksum: string
  counts: ManifestCounts
  startedAt: string
  finishedAt: string
  durationMs: number
}

const UNIQUE_TERM_LIMIT = 50
const NUMBER_SAMPLE_LIMIT = 500
const SECONDARY_SAMPLE_LIMIT = 2_000
const CHILD_SAMPLE_WINDOW = 250

type Reservoir<T> = {
  add: (value: T) => void
  values: T[]
}

function createReservoir<T>(cap: number, rng: Rng): Reservoir<T> {
  const values: T[] = []
  let seen = 0
  return {
    values,
    add(value: T) {
      if (cap <= 0) return
      seen += 1
      if (values.length < cap) {
        values.push(value)
        return
      }
      const slot = rng.int(0, seen - 1)
      if (slot < cap) values[slot] = value
    },
  }
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    )
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function manifestChecksum(input: {
  suite: string
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  counts: ManifestCounts
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        suite: input.suite,
        profile: input.profile,
        tier: input.tier,
        seed: input.seed,
        anchor: input.anchor,
        scale: input.scale,
        counts: input.counts,
      }),
    )
    .digest('hex')
}

export function buildManifest(
  ctx: GeneratorContext,
  counts: ManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
): PerfManifest {
  const anchor = formatAnchorDate(ctx.anchor)
  const finishedAt = timing.finishedAt.toISOString()
  const durationMs = Math.max(0, timing.finishedAt.getTime() - new Date(timing.startedAt).getTime())
  return {
    version: 1,
    suite: 'sales',
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor,
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    checksum: manifestChecksum({
      suite: 'sales',
      profile: ctx.profile.id,
      tier: ctx.tier,
      seed: ctx.seed,
      anchor,
      scale: ctx.scale,
      counts,
    }),
    counts,
    startedAt: timing.startedAt,
    finishedAt,
    durationMs,
  }
}

export function buildCatalog(ctx: GeneratorContext): PerfCatalog {
  const cap = ctx.profile.catalogArrayCap
  const rng = createRng(`${idNamespace(ctx)}|catalog`)

  const orderBuckets: Record<DocumentBucket, Reservoir<string>> = {
    light: createReservoir<string>(cap, rng),
    medium: createReservoir<string>(cap, rng),
    heavy: createReservoir<string>(cap, rng),
    extreme: createReservoir<string>(cap, rng),
  }
  const orderHot: string[] = []
  const orderRecent = createReservoir<string>(cap, rng)
  const orderByStatus: Record<string, Reservoir<string>> = {}
  for (const entry of ORDER_STATUS_WEIGHTS) {
    orderByStatus[entry.status] = createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng)
  }
  const orderByChannel: Record<string, Reservoir<string>> = {}
  for (const channel of ctx.refs.channels) {
    orderByChannel[channel.id] = createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng)
  }
  const orderNumbers = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)
  const uniqueTerms: UniqueSearchTerm[] = []
  const customerIdSet = new Set<string>()
  const customerIds: string[] = []

  for (let orderIndex = 0; orderIndex < ctx.orderCount; orderIndex += 1) {
    const plan = planOrder(ctx, orderIndex)
    orderBuckets[plan.bucket].add(plan.id)
    if (plan.isHot) orderHot.push(plan.id)
    if (plan.isRecent) orderRecent.add(plan.id)
    orderByStatus[plan.status]?.add(plan.id)
    orderByChannel[plan.channelId]?.add(plan.id)
    orderNumbers.add(plan.orderNumber)
    if (uniqueTerms.length < UNIQUE_TERM_LIMIT) {
      uniqueTerms.push({ term: plan.orderNumber, orderId: plan.id, expected: 1 })
    }
    if (customerIds.length < SECONDARY_SAMPLE_LIMIT && !customerIdSet.has(plan.customerId)) {
      customerIdSet.add(plan.customerId)
      customerIds.push(plan.customerId)
    }
  }

  const quoteBuckets: Record<DocumentBucket, Reservoir<string>> = {
    light: createReservoir<string>(cap, rng),
    medium: createReservoir<string>(cap, rng),
    heavy: createReservoir<string>(cap, rng),
    extreme: createReservoir<string>(cap, rng),
  }
  const quoteHot: string[] = []
  const quoteRecent = createReservoir<string>(cap, rng)
  const quoteByStatus: Record<string, Reservoir<string>> = {}
  for (const entry of QUOTE_STATUS_WEIGHTS) {
    quoteByStatus[entry.status] = createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng)
  }
  const quoteNumbers = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)
  const acceptanceTokens = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)

  for (let quoteIndex = 0; quoteIndex < ctx.quoteCount; quoteIndex += 1) {
    const plan = planQuote(ctx, quoteIndex)
    quoteBuckets[plan.bucket].add(plan.id)
    if (plan.isHot) quoteHot.push(plan.id)
    if (plan.isRecent) quoteRecent.add(plan.id)
    quoteByStatus[plan.status]?.add(plan.id)
    quoteNumbers.add(plan.quoteNumber)
    if (plan.acceptanceToken) acceptanceTokens.add(plan.acceptanceToken)
  }

  // Sample child record pools from a bounded leading window so catalog generation stays fast even at L (100k orders)
  const sampleWindow = Math.min(ctx.orderCount, CHILD_SAMPLE_WINDOW)
  const childBatch = buildOrderBatch(ctx, 0, sampleWindow)
  const shipmentIds = childBatch.rows.sales_shipments.slice(0, SECONDARY_SAMPLE_LIMIT).map((row) => String(row.id))
  const invoiceIds = childBatch.rows.sales_invoices.slice(0, SECONDARY_SAMPLE_LIMIT).map((row) => String(row.id))
  const invoiceNumbers = childBatch.rows.sales_invoices
    .slice(0, NUMBER_SAMPLE_LIMIT)
    .map((row) => String(row.invoice_number))
  const creditMemoIds = childBatch.rows.sales_credit_memos.slice(0, SECONDARY_SAMPLE_LIMIT).map((row) => String(row.id))
  const creditMemoNumbers = childBatch.rows.sales_credit_memos
    .slice(0, NUMBER_SAMPLE_LIMIT)
    .map((row) => String(row.credit_memo_number))
  const paymentIds = childBatch.rows.sales_payments.slice(0, SECONDARY_SAMPLE_LIMIT).map((row) => String(row.id))
  const paymentReferences = childBatch.rows.sales_payments
    .slice(0, NUMBER_SAMPLE_LIMIT)
    .map((row) => String(row.payment_reference))
  const returnIds = childBatch.rows.sales_returns.slice(0, SECONDARY_SAMPLE_LIMIT).map((row) => String(row.id))
  const returnNumbers = childBatch.rows.sales_returns
    .slice(0, NUMBER_SAMPLE_LIMIT)
    .map((row) => String(row.return_number))

  const prefixTerms = Array.from(
    new Set([
      'SO-PERF-00000',
      'SO-PERF-00001',
      'SQ-PERF-00000',
      orderNumberForIndex(0).slice(0, 12),
      quoteNumberForIndex(0).slice(0, 12),
    ]),
  )

  return {
    version: 1,
    suite: 'sales',
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    orders: {
      light: orderBuckets.light.values,
      medium: orderBuckets.medium.values,
      heavy: orderBuckets.heavy.values,
      extreme: orderBuckets.extreme.values,
      hot: orderHot,
      recent: orderRecent.values,
      byStatus: Object.fromEntries(Object.entries(orderByStatus).map(([status, pool]) => [status, pool.values])),
      byChannel: Object.fromEntries(Object.entries(orderByChannel).map(([channelId, pool]) => [channelId, pool.values])),
      numbers: orderNumbers.values,
    },
    quotes: {
      light: quoteBuckets.light.values,
      medium: quoteBuckets.medium.values,
      heavy: quoteBuckets.heavy.values,
      extreme: quoteBuckets.extreme.values,
      hot: quoteHot,
      recent: quoteRecent.values,
      byStatus: Object.fromEntries(Object.entries(quoteByStatus).map(([status, pool]) => [status, pool.values])),
      numbers: quoteNumbers.values,
      acceptanceTokens: acceptanceTokens.values,
    },
    shipments: { ids: shipmentIds },
    invoices: { ids: invoiceIds, numbers: invoiceNumbers },
    creditMemos: { ids: creditMemoIds, numbers: creditMemoNumbers },
    payments: { ids: paymentIds, references: paymentReferences },
    returns: { ids: returnIds, numbers: returnNumbers },
    channels: ctx.refs.channels.map(({ id, code, name }) => ({ id, code, name })),
    shippingMethods: ctx.refs.shippingMethods.map(({ id, code, name }) => ({ id, code, name })),
    deliveryWindows: ctx.refs.deliveryWindows.map(({ id, code, name }) => ({ id, code, name })),
    paymentMethods: ctx.refs.paymentMethods.map(({ id, code, name }) => ({ id, code, name })),
    taxRates: ctx.refs.taxRates.map(({ id, code, rate }) => ({ id, code, rate })),
    tags: ctx.refs.tags.map(({ id, slug, label }) => ({ id, slug, label })),
    customers: { ids: customerIds },
    owners: [...ctx.refs.owners],
    statuses: {
      order: ctx.refs.statuses.order.map(({ id, value }) => ({ id, value })),
      orderLine: ctx.refs.statuses.orderLine.map(({ id, value }) => ({ id, value })),
      shipment: ctx.refs.statuses.shipment.map(({ id, value }) => ({ id, value })),
      payment: ctx.refs.statuses.payment.map(({ id, value }) => ({ id, value })),
    },
    searchTerms: {
      unique: uniqueTerms,
      orderNumber: orderNumbers.values.slice(0, 100),
      quoteNumber: quoteNumbers.values.slice(0, 100),
      prefix: prefixTerms,
      common: [...COMPANY_PREFIXES.slice(0, 12)],
      noMatch: [...NO_MATCH_TERMS],
    },
  }
}
