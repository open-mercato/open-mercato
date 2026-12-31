import {
  addMoney,
  createMoney,
  divideMoney,
  maxMoney,
  multiplyMoney,
  restoreMoney,
  roundMoney,
  serializeMoney,
  subtractMoney,
  sumMoney,
  zeroMoney,
  type Currency,
  type Money,
} from '@open-mercato/shared/lib/money'
import {
  createRng,
  createSeedNamespace,
  seedRecordId,
  type PerfTier,
  type SeedScope,
  type SqlRow,
} from '@open-mercato/shared/lib/perfSeed'
import { CLAIM_NUMBER_PREFIXES } from '@open-mercato/core/modules/warranty_claims/data/constants'
import type {
  WarrantyClaimChannel,
  WarrantyClaimConditionGrade,
  WarrantyClaimDisposition,
  WarrantyClaimLineStatus,
  WarrantyClaimPriority,
  WarrantyClaimRegistrationCoverageType,
  WarrantyClaimRegistrationSource,
  WarrantyClaimStatus,
  WarrantyClaimType,
  WarrantyClaimWarrantyStatus,
} from '@open-mercato/core/modules/warranty_claims/data/validators'
import { CLAIM_TYPE_UI_CONFIG, claimTypeAllowsLineFinancialAdjustments } from '@open-mercato/core/modules/warranty_claims/lib/claimTypeConfig'
import { computeWarrantySnapshot } from '@open-mercato/core/modules/warranty_claims/lib/coverage'
import {
  CHANNEL_CYCLE,
  CONDITION_GRADE_CYCLE,
  PRIMARY_CLAIM_TYPE_CYCLE,
  PRIORITY_CYCLE,
  RETURN_CARRIERS,
  STATUS_CYCLE,
  SYNTHETIC_CUSTOMER_COMPANIES,
  UNIQUE_CLAIM_TOKEN_PREFIX,
} from './profile'
import type {
  ClaimBatchTable,
  ClaimBucket,
  GeneratorContext,
  LinkedCustomerRecord,
  LinkedOrderRecord,
  ReferenceSeedTable,
  RegistrationBatchTable,
  VendorPolicySeedSpec,
  WarrantyClaimsPerfProfile,
} from './types'
import { WARRANTY_CLAIMS_PERF_SUITE } from './types'

const APPROVED_LINE_STATUSES = new Set<WarrantyClaimLineStatus>([
  'approved',
  'received',
  'inspected',
  'resolved',
])

const SUBMITTED_PLUS_STATUSES = new Set<WarrantyClaimStatus>([
  'submitted',
  'in_review',
  'info_requested',
  'approved',
  'awaiting_return',
  'received',
  'inspecting',
  'resolved',
  'rejected',
  'closed',
])

const RETURN_STAGE_STATUSES = new Set<WarrantyClaimStatus>([
  'awaiting_return',
  'received',
  'inspecting',
  'resolved',
  'closed',
])

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

const REGISTRATION_COVERAGE_CYCLE: readonly WarrantyClaimRegistrationCoverageType[] = [
  'standard',
  'extended',
  'none',
]

const REGISTRATION_SOURCE_CYCLE: readonly WarrantyClaimRegistrationSource[] = [
  'order',
  'manual',
  'third_party',
]

const WARRANTY_ALL_DISPOSITIONS: readonly WarrantyClaimDisposition[] = [
  'repair',
  'replace',
  'credit',
  'refund',
  'return_to_vendor',
  'scrap',
  'field_destroy',
  'restock',
  'deny',
]

export function makePerfCurrency(code: string, decimalPlaces = 2): Currency {
  const normalized = /^[A-Z]{3}$/.test(code) ? code : 'USD'
  return restoreMoney({
    amount: '0',
    currencyCode: normalized,
    currencyDecimalPlaces: decimalPlaces,
  }).currency
}

export function minorUnitsToMoney(minorUnits: number, currency: Currency): Money {
  const divisor = 10 ** currency.decimalPlaces
  return divideMoney(createMoney(minorUnits, currency), divisor, {
    decimalPlaces: currency.decimalPlaces,
    mode: 'halfUp',
  })
}

export function moneyToExactString(money: Money): string {
  return serializeMoney(money).amount
}

export function computeApprovedLineMoney(input: {
  creditMoney: Money
  restockingFeeMoney: Money | null
  coreCreditMoney: Money | null
  claimType: WarrantyClaimType
}): Money {
  const { currency } = input.creditMoney
  const zero = zeroMoney(currency)
  if (!claimTypeAllowsLineFinancialAdjustments(input.claimType)) {
    return maxMoney(zero, input.creditMoney)
  }
  let adjusted = input.creditMoney
  if (input.restockingFeeMoney) {
    adjusted = subtractMoney(adjusted, input.restockingFeeMoney)
  }
  if (input.coreCreditMoney) {
    adjusted = addMoney(adjusted, input.coreCreditMoney)
  }
  return maxMoney(zero, adjusted)
}

export function computeClaimHeaderMoney(
  lines: ReadonlyArray<{
    creditMoney: Money
    restockingFeeMoney: Money | null
    coreCreditMoney: Money | null
    lineStatus: WarrantyClaimLineStatus
  }>,
  claimType: WarrantyClaimType,
  currency: Currency,
): { totalClaimed: Money; totalApproved: Money } {
  const totalClaimed = sumMoney(
    currency,
    lines.map((line) => line.creditMoney),
  )
  const approvedEntries = lines
    .filter((line) => APPROVED_LINE_STATUSES.has(line.lineStatus))
    .map((line) =>
      computeApprovedLineMoney({
        creditMoney: line.creditMoney,
        restockingFeeMoney: line.restockingFeeMoney,
        coreCreditMoney: line.coreCreditMoney,
        claimType,
      }),
    )
  const totalApproved = sumMoney(currency, approvedEntries)
  return { totalClaimed, totalApproved }
}

export function computeRecoveryAmountMoney(approvedMoney: Money, recoveryRatePct: string): Money {
  const multiplied = multiplyMoney(approvedMoney, recoveryRatePct)
  return divideMoney(multiplied, 100, {
    decimalPlaces: approvedMoney.currency.decimalPlaces,
    mode: 'halfUp',
  })
}

export function idNamespace(input: {
  profile: Pick<WarrantyClaimsPerfProfile, 'id'>
  seed: number
  scope: SeedScope
}): string {
  return createSeedNamespace({
    suite: WARRANTY_CLAIMS_PERF_SUITE,
    profile: input.profile.id,
    seed: input.seed,
    scope: input.scope,
  })
}

export function resolvePrimaryClaimCount(
  profile: WarrantyClaimsPerfProfile,
  tier: PerfTier,
  scale: number,
): number {
  return Math.max(1, Math.round(profile.tiers[tier] * scale))
}

export function resolveRegistrationCount(
  profile: WarrantyClaimsPerfProfile,
  primaryClaimCount: number,
): number {
  if (primaryClaimCount <= 0) return 0
  return Math.max(profile.minRegistrations, Math.round(primaryClaimCount * profile.registrationRatio))
}

export function primaryClaimIdForIndex(
  input: { profile: Pick<WarrantyClaimsPerfProfile, 'id'>; seed: number; scope: SeedScope },
  index: number,
): string {
  return seedRecordId(idNamespace(input), 'claim', index)
}

export function recoveryClaimIdForIndex(
  input: { profile: Pick<WarrantyClaimsPerfProfile, 'id'>; seed: number; scope: SeedScope },
  index: number,
): string {
  return seedRecordId(idNamespace(input), 'vendor-recovery-claim', index)
}

export function registrationIdForIndex(
  input: { profile: Pick<WarrantyClaimsPerfProfile, 'id'>; seed: number; scope: SeedScope },
  index: number,
): string {
  return seedRecordId(idNamespace(input), 'registration', index)
}

export function vendorPolicyIdForKey(
  input: { profile: Pick<WarrantyClaimsPerfProfile, 'id'>; seed: number; scope: SeedScope },
  key: string,
): string {
  return seedRecordId(idNamespace(input), 'vendor-policy', key)
}

export function troubleshootingGuideIdForKey(
  input: { profile: Pick<WarrantyClaimsPerfProfile, 'id'>; seed: number; scope: SeedScope },
  key: string,
): string {
  return seedRecordId(idNamespace(input), 'troubleshooting-guide', key)
}

export function primaryClaimTypeForIndex(index: number): Exclude<WarrantyClaimType, 'vendor_recovery'> {
  return PRIMARY_CLAIM_TYPE_CYCLE[index % PRIMARY_CLAIM_TYPE_CYCLE.length]
}

export function primaryClaimStatusForIndex(index: number): WarrantyClaimStatus {
  return STATUS_CYCLE[index % STATUS_CYCLE.length]
}

export function primaryClaimNumberForIndex(index: number): string {
  const claimType = primaryClaimTypeForIndex(index)
  const prefix = CLAIM_NUMBER_PREFIXES[claimType]
  return `${prefix}-PERF-${String(index + 1).padStart(6, '0')}`
}

export function recoveryClaimNumberForIndex(index: number): string {
  return `${CLAIM_NUMBER_PREFIXES.vendor_recovery}-PERF-${String(index + 1).padStart(6, '0')}`
}

export function registrationSerialForIndex(namespace: string, index: number): string {
  const token = seedRecordId(namespace, 'registration-serial', index).replace(/-/g, '').slice(0, 12).toUpperCase()
  return `SN-${token}`
}

export function uniqueTokenForIndex(index: number): string {
  return `${UNIQUE_CLAIM_TOKEN_PREFIX}${String(index + 1).padStart(6, '0')}`
}

export function claimBucketForIndex(index: number): ClaimBucket {
  const mod = index % 10
  if (mod < 5) return 'light'
  if (mod < 8) return 'medium'
  return 'heavy'
}

export function lineCountForBucket(bucket: ClaimBucket, index: number): number {
  if (bucket === 'light') return 1
  if (bucket === 'medium') return 2
  return 3 + (index % 2)
}

export type PlannedPrimaryClaim = {
  index: number
  id: string
  claimNumber: string
  claimType: Exclude<WarrantyClaimType, 'vendor_recovery'>
  status: WarrantyClaimStatus
  priority: WarrantyClaimPriority
  channel: WarrantyClaimChannel
  bucket: ClaimBucket
  hasVendorRecovery: boolean
  recoveryClaimId: string | null
  recoveryClaimNumber: string | null
  recoveryStatus: WarrantyClaimStatus | null
  vendorName: string
  uniqueToken: string
  createdAt: Date
}

function selectActiveVendorPolicy(
  profile: WarrantyClaimsPerfProfile,
  vendorName: string,
  reasonCode: string,
): VendorPolicySeedSpec | null {
  const key = vendorName.trim().toLowerCase()
  for (const policy of profile.vendorPolicies) {
    if (!policy.isActive) continue
    if (policy.vendorName.trim().toLowerCase() !== key) continue
    if (!policy.claimableReasonCodes.length || policy.claimableReasonCodes.includes(reasonCode)) {
      return policy
    }
  }
  return null
}

function resolveReasonCode(
  claimType: Exclude<WarrantyClaimType, 'vendor_recovery'>,
  index: number,
  reasonCodes: readonly string[],
): string {
  const has = (code: string): boolean => reasonCodes.includes(code)
  if (claimType === 'warranty') {
    if (index % 6 === 0 && has('vendor-recall')) return 'vendor-recall'
    if (has('warranty-defect')) return 'warranty-defect'
  }
  if (claimType === 'return') {
    if (index % 2 === 0 && has('customer-remorse')) return 'customer-remorse'
    if (has('wrong-order')) return 'wrong-order'
  }
  if (claimType === 'core_return') {
    if (has('core-exchange')) return 'core-exchange'
  }
  return reasonCodes[index % reasonCodes.length] ?? 'warranty-defect'
}

export function planPrimaryClaim(ctx: GeneratorContext, index: number): PlannedPrimaryClaim {
  const ns = idNamespace(ctx)
  const id = seedRecordId(ns, 'claim', index)
  const claimType = primaryClaimTypeForIndex(index)
  const status = primaryClaimStatusForIndex(index)
  const priority = PRIORITY_CYCLE[index % PRIORITY_CYCLE.length]
  const channel = CHANNEL_CYCLE[index % CHANNEL_CYCLE.length]
  const bucket = claimBucketForIndex(index)
  const product = ctx.profile.products[index % ctx.profile.products.length]
  const vendorPolicy = ctx.profile.vendorPolicies[product.vendorIndex % ctx.profile.vendorPolicies.length]
  const reasonCode = resolveReasonCode(claimType, index, ctx.refs.dictionaries.reasonCodes)
  const matchedPolicy = selectActiveVendorPolicy(ctx.profile, vendorPolicy.vendorName, reasonCode)

  const hasVendorRecovery =
    claimType === 'warranty'
    && (status === 'resolved' || status === 'closed')
    && matchedPolicy !== null

  const recoveryStatuses: readonly WarrantyClaimStatus[] = ['resolved', 'closed', 'approved', 'in_review']
  const recoveryStatus = hasVendorRecovery
    ? recoveryStatuses[Math.floor(index / 4) % recoveryStatuses.length]
    : null

  const offsetDays = (index * 17) % 180
  const offsetMinutes = (index * 37) % (24 * 60)
  const createdAt = new Date(ctx.anchor.getTime() - offsetDays * DAY_MS - offsetMinutes * 60_000)

  return {
    index,
    id,
    claimNumber: primaryClaimNumberForIndex(index),
    claimType,
    status,
    priority,
    channel,
    bucket,
    hasVendorRecovery,
    recoveryClaimId: hasVendorRecovery ? seedRecordId(ns, 'vendor-recovery-claim', index) : null,
    recoveryClaimNumber: hasVendorRecovery ? recoveryClaimNumberForIndex(index) : null,
    recoveryStatus,
    vendorName: vendorPolicy.vendorName,
    uniqueToken: uniqueTokenForIndex(index),
    createdAt,
  }
}

export type GeneratedReferenceBatch = {
  rows: Record<ReferenceSeedTable, SqlRow[]>
}

export function buildReferenceBatch(ctx: GeneratorContext): GeneratedReferenceBatch {
  const createdAt = new Date(ctx.anchor.getTime() - 210 * DAY_MS)

  const vendorPolicies: SqlRow[] = ctx.profile.vendorPolicies.map((spec) => ({
    id: vendorPolicyIdForKey(ctx, spec.key),
    organization_id: ctx.scope.organizationId,
    tenant_id: ctx.scope.tenantId,
    vendor_name: spec.vendorName,
    vendor_ref: spec.vendorRef,
    coverage_months: spec.coverageMonths,
    claimable_reason_codes: JSON.stringify(spec.claimableReasonCodes),
    recovery_rate_pct: spec.recoveryRatePct,
    contact_email: spec.contactEmail,
    auto_generate_recovery: spec.autoGenerateRecovery,
    is_active: spec.isActive,
    created_at: createdAt,
    updated_at: createdAt,
    deleted_at: null,
  }))

  const troubleshootingGuides: SqlRow[] = ctx.profile.troubleshootingGuides.map((spec) => ({
    id: troubleshootingGuideIdForKey(ctx, spec.key),
    organization_id: ctx.scope.organizationId,
    tenant_id: ctx.scope.tenantId,
    claim_type: spec.claimType,
    reason_code: spec.reasonCode,
    title: spec.title,
    steps: JSON.stringify(spec.steps),
    is_active: spec.isActive,
    created_at: createdAt,
    updated_at: createdAt,
    deleted_at: null,
  }))

  return {
    rows: {
      warranty_claim_vendor_policies: vendorPolicies,
      warranty_claim_troubleshooting_guides: troubleshootingGuides,
    },
  }
}

export type GeneratedRegistrationBatch = {
  rows: Record<RegistrationBatchTable, SqlRow[]>
}

export function buildRegistrationBatch(
  ctx: GeneratorContext,
  start: number,
  end: number,
): GeneratedRegistrationBatch {
  const ns = idNamespace(ctx)
  const clampedEnd = Math.min(end, ctx.registrationCount)
  const registrations: SqlRow[] = []

  for (let index = start; index < clampedEnd; index += 1) {
    const id = seedRecordId(ns, 'registration', index)
    const product = ctx.profile.products[index % ctx.profile.products.length]
    const coverageType = REGISTRATION_COVERAGE_CYCLE[index % REGISTRATION_COVERAGE_CYCLE.length]
    const source = REGISTRATION_SOURCE_CYCLE[index % REGISTRATION_SOURCE_CYCLE.length]
    const serialNumber = registrationSerialForIndex(ns, index)

    const linkedOrder: LinkedOrderRecord | null =
      ctx.linked.mode === 'linked' && ctx.linked.orders.length > 0
        ? ctx.linked.orders[index % ctx.linked.orders.length]
        : null
    const linkedCustomer: LinkedCustomerRecord | null =
      ctx.linked.mode === 'linked'
        ? linkedOrder?.customerId
          ? (ctx.linked.customersById.get(linkedOrder.customerId) ?? null)
          : (ctx.linked.customers.length > 0
              ? ctx.linked.customers[index % ctx.linked.customers.length]
              : null)
        : null

    const customerId = linkedCustomer
      ? linkedCustomer.id
      : linkedOrder?.customerId
        ?? seedRecordId(ns, 'synthetic-customer', index % SYNTHETIC_CUSTOMER_COMPANIES.length)
    const orderId = linkedOrder
      ? linkedOrder.id
      : seedRecordId(ns, 'synthetic-order', index)
    const productId = linkedOrder?.lines[0]?.productId ?? seedRecordId(ns, 'synthetic-product', product.sku)
    const variantId = linkedOrder?.lines[0]?.variantId ?? seedRecordId(ns, 'synthetic-variant', product.sku)

    const purchaseOffsetDays = coverageType === 'none'
      ? 900 + (index % 120)
      : 30 + ((index * 19) % 400)
    const purchaseDate = linkedOrder?.placedAt
      ? new Date(linkedOrder.placedAt)
      : new Date(ctx.anchor.getTime() - purchaseOffsetDays * DAY_MS)
    const warrantyMonths = coverageType === 'extended'
      ? product.warrantyMonths + 12
      : coverageType === 'none'
        ? 0
        : product.warrantyMonths
    const snapshot = computeWarrantySnapshot(
      { purchaseDate, warrantyMonths },
      ctx.anchor,
    )
    const createdAt = new Date(Math.min(ctx.anchor.getTime(), purchaseDate.getTime() + 2 * DAY_MS))

    registrations.push({
      id,
      organization_id: ctx.scope.organizationId,
      tenant_id: ctx.scope.tenantId,
      serial_number: serialNumber,
      product_id: productId,
      variant_id: variantId,
      sku: linkedOrder?.lines[0]?.sku ?? product.sku,
      product_name: linkedOrder?.lines[0]?.productName ?? product.name,
      customer_id: customerId,
      order_id: orderId,
      purchase_date: purchaseDate,
      warranty_months: warrantyMonths,
      warranty_expires_at: snapshot.warrantyExpiresAt,
      coverage_type: coverageType,
      source,
      proof_attachment_id: null,
      notes: `Entitlement registration ${serialNumber} (${coverageType} via ${source}).`,
      created_at: createdAt,
      updated_at: createdAt,
      deleted_at: null,
    })
  }

  return {
    rows: {
      warranty_claim_registrations: registrations,
    },
  }
}

function resolveLineStatusForClaim(
  claimStatus: WarrantyClaimStatus,
  lineNo: number,
  lineCount: number,
  claimIndex: number,
): WarrantyClaimLineStatus {
  switch (claimStatus) {
    case 'draft':
    case 'submitted':
    case 'in_review':
    case 'info_requested':
    case 'cancelled':
      return 'pending'
    case 'rejected':
      return 'rejected'
    case 'approved':
    case 'awaiting_return':
      return 'approved'
    case 'received':
      return 'received'
    case 'inspecting':
      return 'inspected'
    case 'resolved':
    case 'closed':
      if (lineCount > 1 && lineNo === lineCount && claimIndex % 3 === 0) {
        return 'rejected'
      }
      return 'resolved'
  }
}

function resolveDisposition(input: {
  claimType: WarrantyClaimType
  lineStatus: WarrantyClaimLineStatus
  conditionGrade: WarrantyClaimConditionGrade | null
  claimIndex: number
  lineNo: number
}): WarrantyClaimDisposition | null {
  if (input.lineStatus === 'pending') return null
  if (input.lineStatus === 'rejected') return 'deny'

  const allowed = CLAIM_TYPE_UI_CONFIG[input.claimType].allowedDispositions as WarrantyClaimDisposition[]
  const nonDeny = allowed.filter((disposition) => {
    if (disposition === 'deny') return false
    if (disposition === 'restock' && (input.conditionGrade === 'C' || input.conditionGrade === 'D')) {
      return false
    }
    return true
  })

  if (input.claimType === 'warranty') {
    const preferred = WARRANTY_ALL_DISPOSITIONS[(input.claimIndex + input.lineNo - 1) % WARRANTY_ALL_DISPOSITIONS.length]
    if (
      preferred !== 'deny'
      && !(preferred === 'restock' && (input.conditionGrade === 'C' || input.conditionGrade === 'D'))
      && nonDeny.includes(preferred)
    ) {
      return preferred
    }
  }

  return nonDeny[(input.claimIndex + input.lineNo - 1) % nonDeny.length] ?? 'credit'
}

function parseSafeLinkedPrice(raw: string | null, currency: Currency): Money | null {
  if (!raw) return null
  try {
    const money = createMoney(raw, currency)
    if (money.amount.lte(0)) return null
    return roundMoney(money, { decimalPlaces: currency.decimalPlaces, mode: 'halfUp' })
  } catch {
    return null
  }
}

function parseSafeLinkedQuantity(raw: string | null): number | null {
  if (!raw) return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 1) return null
  return Math.floor(parsed)
}

export type GeneratedClaimBatch = {
  rows: Record<ClaimBatchTable, SqlRow[]>
}

export function buildClaimBatch(
  ctx: GeneratorContext,
  start: number,
  end: number,
): GeneratedClaimBatch {
  const ns = idNamespace(ctx)
  const clampedEnd = Math.min(end, ctx.primaryClaimCount)

  const claimRows: SqlRow[] = []
  const lineRows: SqlRow[] = []
  const eventRows: SqlRow[] = []
  const slaSignalRows: SqlRow[] = []
  const returnLabelOpRows: SqlRow[] = []

  const faultCodes = ctx.refs.dictionaries.faultCodes
  const reasonCodes = ctx.refs.dictionaries.reasonCodes
  const rejectionReasonCodes = ctx.refs.dictionaries.rejectionReasonCodes

  for (let index = start; index < clampedEnd; index += 1) {
    const plan = planPrimaryClaim(ctx, index)
    const rng = createRng(`${ns}|claim:${index}`)
    const product0 = ctx.profile.products[index % ctx.profile.products.length]
    const vendorPolicy = ctx.profile.vendorPolicies[product0.vendorIndex % ctx.profile.vendorPolicies.length]
    const reasonCode = resolveReasonCode(plan.claimType, index, reasonCodes)
    const rejectionReasonCode = plan.status === 'rejected'
      ? rejectionReasonCodes[index % rejectionReasonCodes.length]
      : null

    // Resolve customer & order (linked real rows vs deterministic synthetic UUIDv5).
    // Never pair a real sales_orders.id with a customer other than linkedOrder.customerId.
    const linkedOrder: LinkedOrderRecord | null =
      ctx.linked.mode === 'linked' && ctx.linked.orders.length > 0
        ? ctx.linked.orders[index % ctx.linked.orders.length]
        : null
    const linkedCustomer: LinkedCustomerRecord | null =
      ctx.linked.mode === 'linked'
        ? linkedOrder?.customerId
          ? (ctx.linked.customersById.get(linkedOrder.customerId) ?? null)
          : (ctx.linked.customers.length > 0
              ? ctx.linked.customers[index % ctx.linked.customers.length]
              : null)
        : null

    const syntheticCompany = SYNTHETIC_CUSTOMER_COMPANIES[index % SYNTHETIC_CUSTOMER_COMPANIES.length]
    const customerId = linkedCustomer
      ? linkedCustomer.id
      : linkedOrder?.customerId
        ?? seedRecordId(ns, 'synthetic-customer', index % SYNTHETIC_CUSTOMER_COMPANIES.length)
    const customerName = linkedCustomer
      ? linkedCustomer.displayName
      : `${syntheticCompany} (${plan.uniqueToken})`
    const contactEmail = linkedCustomer?.primaryEmail
      ?? `claims+${plan.uniqueToken}@customer-${(index % SYNTHETIC_CUSTOMER_COMPANIES.length) + 1}.example.test`
    const orderId = linkedOrder ? linkedOrder.id : seedRecordId(ns, 'synthetic-order', index)
    const orderNumber = linkedOrder
      ? linkedOrder.orderNumber
      : `SO-PERF-${String(index + 1).padStart(6, '0')}`

    const currencySpec = ctx.profile.currencies[index % ctx.profile.currencies.length]
    const currencyCode = linkedOrder?.currencyCode && /^[A-Z]{3}$/.test(linkedOrder.currencyCode)
      ? linkedOrder.currencyCode
      : currencySpec.code
    const currency = ctx.currencies?.get(currencyCode) ?? makePerfCurrency(currencyCode, currencySpec.decimalPlaces)

    const assigneeUserId = ctx.refs.owners.length > 0 && plan.status !== 'draft'
      ? ctx.refs.owners[index % ctx.refs.owners.length]
      : null

    // Lifecycle timestamps
    const createdAt = plan.createdAt
    const isSubmitted = SUBMITTED_PLUS_STATUSES.has(plan.status)
    const submittedAt = isSubmitted ? new Date(createdAt.getTime() + 2 * HOUR_MS) : null
    const slaDueAt = submittedAt ? new Date(submittedAt.getTime() + 48 * HOUR_MS) : null
    const slaPausedAt = plan.status === 'info_requested' && submittedAt
      ? new Date(submittedAt.getTime() + 8 * HOUR_MS)
      : null
    const resolvedAt = (plan.status === 'resolved' || plan.status === 'closed') && submittedAt
      ? new Date(submittedAt.getTime() + 28 * HOUR_MS)
      : null
    const closedAt = plan.status === 'closed' && resolvedAt
      ? new Date(resolvedAt.getTime() + 12 * HOUR_MS)
      : null
    const updatedAt = closedAt ?? resolvedAt ?? slaPausedAt ?? submittedAt ?? createdAt

    // Escalation & SLA notifications (interleaved across active non-paused submitted claims
    // so escalationLevel 0, 1, and 2 are all represented even at small scale)
    const canEmitSla = isSubmitted
      && plan.status !== 'resolved'
      && plan.status !== 'closed'
      && plan.status !== 'cancelled'
      && plan.status !== 'rejected'
      && !slaPausedAt
    const isBreached = canEmitSla && index % 6 === 0
    const isAtRisk = canEmitSla && (isBreached || index % 4 === 1)
    const slaAtRiskNotifiedAt = isAtRisk && submittedAt
      ? new Date(submittedAt.getTime() + 36 * HOUR_MS)
      : null
    const slaBreachedNotifiedAt = isBreached && submittedAt
      ? new Date(submittedAt.getTime() + 50 * HOUR_MS)
      : null
    const escalationLevel = isBreached ? 2 : isAtRisk ? 1 : 0
    const escalatedAt = escalationLevel > 0 ? (slaBreachedNotifiedAt ?? slaAtRiskNotifiedAt) : null

    // Return shipping / advance replacement / channel intake references
    const hasReturnLabel = RETURN_STAGE_STATUSES.has(plan.status) && index % 2 === 0
    const returnCarrier = hasReturnLabel ? RETURN_CARRIERS[index % RETURN_CARRIERS.length] : null
    const returnTrackingNumber = hasReturnLabel
      ? `TRK-${plan.id.replace(/-/g, '').slice(0, 14).toUpperCase()}`
      : null
    const returnLabelUrl = hasReturnLabel
      ? `https://labels.perf.open-mercato.test/${plan.id}.pdf`
      : null
    const advanceReplacement = plan.claimType === 'warranty' && index % 8 === 0
    const advanceShippedAt = advanceReplacement && submittedAt
      ? new Date(submittedAt.getTime() + 6 * HOUR_MS)
      : null
    const externalRef = plan.channel === 'api' ? `ext-${plan.id}` : null
    const intakeMessageRef = plan.channel === 'portal' && index % 5 === 0
      ? `<intake-${plan.id}@perf.open-mercato.test>`
      : null
    const useRegistrationEntitlement = ctx.registrationCount > 0 && index % 3 === 0
    const entitlementSource = useRegistrationEntitlement
      ? 'registration'
      : linkedOrder
        ? 'order'
        : index % 4 === 1
          ? 'manual'
          : 'resolver'

    // Build claim lines with exact Money arithmetic
    const lineCount = lineCountForBucket(plan.bucket, index)
    type BuiltLineMeta = {
      id: string
      lineNo: number
      productId: string
      variantId: string
      sku: string
      productName: string
      serialNumber: string | null
      lotNumber: string | null
      faultCode: string
      qtyClaimed: number
      lineStatus: WarrantyClaimLineStatus
      creditMoney: Money
      restockingFeeMoney: Money | null
      coreChargeMoney: Money | null
      coreCreditMoney: Money | null
      approvedMoney: Money
      row: SqlRow
    }
    const builtLines: BuiltLineMeta[] = []

    const isFirstLinkedOrderPass = linkedOrder !== null && index < ctx.linked.orders.length

    for (let lineIdx = 0; lineIdx < lineCount; lineIdx += 1) {
      const lineNo = lineIdx + 1
      const lineId = seedRecordId(ns, 'claim-line', `${index}:${lineNo}`)
      const product = ctx.profile.products[(index + lineIdx) % ctx.profile.products.length]
      const linkedMetaLine = linkedOrder && linkedOrder.lines.length > 0
        ? linkedOrder.lines[lineIdx % linkedOrder.lines.length]
        : null
      // Bind each real sales_order_lines.id at most once (first pass over linked orders, without
      // wrapping lines inside the same claim) so over-claim guards never trip on linked datasets.
      const candidateLinkedLine = isFirstLinkedOrderPass && linkedOrder && lineIdx < linkedOrder.lines.length
        ? linkedOrder.lines[lineIdx]
        : null
      const boundLinkedLine = parseSafeLinkedQuantity(candidateLinkedLine?.quantity ?? null) !== null
        ? candidateLinkedLine
        : null
      const productId = linkedMetaLine?.productId ?? seedRecordId(ns, 'synthetic-product', product.sku)
      const variantId = linkedMetaLine?.variantId ?? seedRecordId(ns, 'synthetic-variant', product.sku)
      const sku = linkedMetaLine?.sku ?? product.sku
      const productName = linkedMetaLine?.productName ?? product.name
      const orderLineId = ctx.linked.mode === 'linked'
        ? (boundLinkedLine?.id ?? null)
        : seedRecordId(ns, 'synthetic-order-line', `${index}:${lineNo}`)

      const lineStatus = resolveLineStatusForClaim(plan.status, lineNo, lineCount, index)
      const faultCode = faultCodes[(index + lineIdx) % faultCodes.length]

      // Interleave warranty statuses across all 3 values (`in_warranty`, `out_of_warranty`, `unknown`)
      const warrantySlot = (index + lineIdx) % 6
      let purchaseDate: Date | null = null
      let warrantyMonths: number | null = null
      let warrantyStatus: WarrantyClaimWarrantyStatus = 'unknown'
      let warrantyExpiresAt: Date | null = null

      if (warrantySlot === 5) {
        // Explicit `unknown` coverage case (no purchase date or warranty months)
        warrantyStatus = 'unknown'
      } else {
        const isOutOfWarranty = warrantySlot === 4
        const basePurchase = linkedOrder?.placedAt
          ? new Date(linkedOrder.placedAt)
          : new Date(
              createdAt.getTime() - (isOutOfWarranty ? 900 + lineIdx * 30 : 45 + ((index * 13 + lineIdx * 21) % 300)) * DAY_MS,
            )
        purchaseDate = basePurchase
        warrantyMonths = isOutOfWarranty ? 12 : product.warrantyMonths
        const snap = computeWarrantySnapshot({ purchaseDate, warrantyMonths }, createdAt)
        warrantyStatus = snap.warrantyStatus
        warrantyExpiresAt = snap.warrantyExpiresAt
      }

      const serialNumber = useRegistrationEntitlement && lineIdx === 0
        ? registrationSerialForIndex(ns, index % ctx.registrationCount)
        : `SN-${seedRecordId(ns, 'line-serial', `${index}:${lineNo}`).replace(/-/g, '').slice(0, 12).toUpperCase()}`
      const lotNumber = `LOT-${ctx.anchor.getUTCFullYear()}-${String(((index + lineIdx) % 52) + 1).padStart(2, '0')}`

      const rawQtyClaimed = 1 + ((index + lineIdx) % 3)
      const linkedLineQtyCap = parseSafeLinkedQuantity(boundLinkedLine?.quantity ?? null)
      const qtyClaimed = linkedLineQtyCap !== null ? Math.min(rawQtyClaimed, linkedLineQtyCap) : rawQtyClaimed
      const qtyApproved = APPROVED_LINE_STATUSES.has(lineStatus)
        ? (lineIdx === 1 && qtyClaimed > 1 ? qtyClaimed - 1 : qtyClaimed)
        : lineStatus === 'rejected'
          ? 0
          : null
      const qtyReceived = lineStatus === 'received' || lineStatus === 'inspected' || lineStatus === 'resolved'
        ? (qtyApproved ?? qtyClaimed)
        : null

      // Receiving, condition grade, quarantine, and assessment_payload
      const hasReceipt = lineStatus === 'received' || lineStatus === 'inspected' || lineStatus === 'resolved'
      const conditionGrade: WarrantyClaimConditionGrade | null = hasReceipt
        ? CONDITION_GRADE_CYCLE[(index + lineIdx) % CONDITION_GRADE_CYCLE.length]
        : null
      const isQuarantineGrade = conditionGrade === 'C' || conditionGrade === 'D'
      const quarantineStatus = !isQuarantineGrade
        ? 'none'
        : lineStatus === 'resolved'
          ? 'released'
          : 'held'
      const disposition = resolveDisposition({
        claimType: plan.claimType,
        lineStatus,
        conditionGrade,
        claimIndex: index,
        lineNo,
      })

      const conditionOnReceipt = hasReceipt
        ? (conditionGrade === 'A'
            ? 'Intact packaging, minor cosmetic scuff'
            : conditionGrade === 'B'
              ? 'Functional enclosure, replaceable sub-assembly fault'
              : conditionGrade === 'C'
                ? 'Heavy wear and bent mounting flange — quarantined'
                : 'Severe thermal damage — quarantine scrap candidate')
        : null

      const inspectionNotes = hasReceipt
        ? `Bench inspection grade ${conditionGrade} completed for ${sku} (serial ${serialNumber}).`
        : null

      const assessmentPayload = (lineStatus === 'inspected' || lineStatus === 'resolved') && conditionGrade
        ? JSON.stringify({
            grade: conditionGrade,
            recommendedDisposition: disposition,
            quarantineStatus,
            confidence: 0.92,
            assessedAt: updatedAt.toISOString(),
            source: 'perf-seed',
          })
        : null

      // Money computation (strictly via Money value object, including zero-amount edge cases)
      const isZeroCreditEdgeCase = index % 24 === 1 && lineIdx === 0
      const isFeeExceedsCreditEdgeCase = plan.claimType === 'return' && index % 24 === 5 && lineIdx === 0

      let creditMoney: Money
      if (isZeroCreditEdgeCase) {
        creditMoney = zeroMoney(currency)
      } else if (isFeeExceedsCreditEdgeCase) {
        creditMoney = minorUnitsToMoney(1_500, currency)
      } else {
        const linkedUnitPrice = parseSafeLinkedPrice(linkedMetaLine?.unitPriceGross ?? null, currency)
        const unitMoney = linkedUnitPrice ?? minorUnitsToMoney(product.unitCreditMinor, currency)
        creditMoney = multiplyMoney(unitMoney, qtyClaimed)
      }

      let restockingFeeMoney: Money | null = null
      let coreChargeMoney: Money | null = null
      let coreCreditMoney: Money | null = null

      if (plan.claimType === 'return') {
        if (isFeeExceedsCreditEdgeCase) {
          restockingFeeMoney = minorUnitsToMoney(2_000, currency)
        } else if (index % 2 === 0 && !isZeroCreditEdgeCase) {
          restockingFeeMoney = divideMoney(multiplyMoney(creditMoney, 10), 100, {
            decimalPlaces: currency.decimalPlaces,
            mode: 'halfUp',
          })
        } else {
          restockingFeeMoney = zeroMoney(currency)
        }
      } else if (plan.claimType === 'core_return') {
        coreChargeMoney = divideMoney(multiplyMoney(creditMoney, 25), 100, {
          decimalPlaces: currency.decimalPlaces,
          mode: 'halfUp',
        })
        coreCreditMoney = APPROVED_LINE_STATUSES.has(lineStatus)
          ? divideMoney(multiplyMoney(creditMoney, 20), 100, {
              decimalPlaces: currency.decimalPlaces,
              mode: 'halfUp',
            })
          : zeroMoney(currency)
      }

      const approvedMoney = computeApprovedLineMoney({
        creditMoney,
        restockingFeeMoney,
        coreCreditMoney,
        claimType: plan.claimType,
      })

      const lineRow: SqlRow = {
        id: lineId,
        claim_id: plan.id,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        line_no: lineNo,
        product_id: productId,
        variant_id: variantId,
        sku,
        product_name: productName,
        order_line_id: orderLineId,
        serial_number: serialNumber,
        lot_number: lotNumber,
        purchase_date: purchaseDate,
        warranty_months: warrantyMonths,
        warranty_expires_at: warrantyExpiresAt,
        warranty_status: warrantyStatus,
        fault_code: faultCode,
        fault_description: `Reported ${faultCode} on ${productName} (${sku}) during customer field operation.`,
        qty_claimed: String(qtyClaimed),
        qty_approved: qtyApproved !== null ? String(qtyApproved) : null,
        qty_received: qtyReceived !== null ? String(qtyReceived) : null,
        condition_on_receipt: conditionOnReceipt,
        condition_grade: conditionGrade,
        quarantine_status: quarantineStatus,
        inspection_notes: inspectionNotes,
        assessment_payload: assessmentPayload,
        disposition,
        line_status: lineStatus,
        credit_amount: moneyToExactString(creditMoney),
        restocking_fee: restockingFeeMoney ? moneyToExactString(restockingFeeMoney) : null,
        core_charge_amount: coreChargeMoney ? moneyToExactString(coreChargeMoney) : null,
        core_credit_amount: coreCreditMoney ? moneyToExactString(coreCreditMoney) : null,
        vendor_claim_line_id: null,
        vendor_name: plan.vendorName,
        created_at: createdAt,
        updated_at: updatedAt,
        deleted_at: null,
      }

      builtLines.push({
        id: lineId,
        lineNo,
        productId,
        variantId,
        sku,
        productName,
        serialNumber,
        lotNumber,
        faultCode,
        qtyClaimed,
        lineStatus,
        creditMoney,
        restockingFeeMoney,
        coreChargeMoney,
        coreCreditMoney,
        approvedMoney,
        row: lineRow,
      })
    }

    const headerRollups = computeClaimHeaderMoney(builtLines, plan.claimType, currency)

    // Optional paired vendor_recovery child claim (emitted atomically in the same batch)
    let totalRecoveredMoney = zeroMoney(currency)
    let pairedRecoveryClaimRow: SqlRow | null = null
    const pairedRecoveryLineRows: SqlRow[] = []
    const pairedRecoveryEventRows: SqlRow[] = []

    if (plan.hasVendorRecovery && plan.recoveryClaimId && plan.recoveryClaimNumber && plan.recoveryStatus) {
      const recoveryStatus = plan.recoveryStatus
      const recoveryLinesSource = builtLines.filter((line) => line.lineStatus === 'resolved')
      if (recoveryLinesSource.length > 0) {
        const recoveryCreatedAt = new Date((resolvedAt ?? updatedAt).getTime() + HOUR_MS)
        const recoverySubmittedAt = new Date(recoveryCreatedAt.getTime() + HOUR_MS)
        const recoveryResolvedAt = recoveryStatus === 'resolved' || recoveryStatus === 'closed'
          ? new Date(recoverySubmittedAt.getTime() + 18 * HOUR_MS)
          : null
        const recoveryClosedAt = recoveryStatus === 'closed' && recoveryResolvedAt
          ? new Date(recoveryResolvedAt.getTime() + 6 * HOUR_MS)
          : null
        const recoveryUpdatedAt = recoveryClosedAt ?? recoveryResolvedAt ?? recoverySubmittedAt

        const recoveryLineStatus = resolveLineStatusForClaim(recoveryStatus, 1, 1, index)
        const recoveryLineMetas: Array<{
          creditMoney: Money
          restockingFeeMoney: null
          coreCreditMoney: null
          lineStatus: WarrantyClaimLineStatus
        }> = []

        recoveryLinesSource.forEach((srcLine, rIdx) => {
          const recLineId = seedRecordId(ns, 'vendor-recovery-line', `${index}:${rIdx + 1}`)
          const recCreditMoney = computeRecoveryAmountMoney(srcLine.approvedMoney, vendorPolicy.recoveryRatePct)
          srcLine.row.vendor_claim_line_id = recLineId

          recoveryLineMetas.push({
            creditMoney: recCreditMoney,
            restockingFeeMoney: null,
            coreCreditMoney: null,
            lineStatus: recoveryLineStatus,
          })

          pairedRecoveryLineRows.push({
            id: recLineId,
            claim_id: plan.recoveryClaimId,
            organization_id: ctx.scope.organizationId,
            tenant_id: ctx.scope.tenantId,
            line_no: rIdx + 1,
            product_id: srcLine.productId,
            variant_id: srcLine.variantId,
            sku: srcLine.sku,
            product_name: srcLine.productName,
            order_line_id: null,
            serial_number: srcLine.serialNumber,
            lot_number: srcLine.lotNumber,
            purchase_date: null,
            warranty_months: vendorPolicy.coverageMonths,
            warranty_expires_at: null,
            warranty_status: 'in_warranty',
            fault_code: srcLine.faultCode,
            fault_description: `Vendor recovery for source claim ${plan.claimNumber} line #${srcLine.lineNo}.`,
            qty_claimed: String(srcLine.qtyClaimed),
            qty_approved: APPROVED_LINE_STATUSES.has(recoveryLineStatus) ? String(srcLine.qtyClaimed) : null,
            qty_received: null,
            condition_on_receipt: null,
            condition_grade: null,
            quarantine_status: 'none',
            inspection_notes: `Submitted to ${vendorPolicy.vendorName} (${vendorPolicy.vendorRef}) at ${vendorPolicy.recoveryRatePct}% recovery rate.`,
            assessment_payload: null,
            disposition: recoveryLineStatus === 'pending' ? null : 'return_to_vendor',
            line_status: recoveryLineStatus,
            credit_amount: moneyToExactString(recCreditMoney),
            restocking_fee: null,
            core_charge_amount: null,
            core_credit_amount: null,
            vendor_claim_line_id: null,
            vendor_name: vendorPolicy.vendorName,
            created_at: recoveryCreatedAt,
            updated_at: recoveryUpdatedAt,
            deleted_at: null,
          })
        })

        const recoveryRollups = computeClaimHeaderMoney(recoveryLineMetas, 'vendor_recovery', currency)
        if (recoveryStatus === 'resolved' || (recoveryStatus === 'closed' && recoveryResolvedAt !== null)) {
          totalRecoveredMoney = recoveryRollups.totalApproved
        }

        pairedRecoveryClaimRow = {
          id: plan.recoveryClaimId,
          organization_id: ctx.scope.organizationId,
          tenant_id: ctx.scope.tenantId,
          claim_number: plan.recoveryClaimNumber,
          claim_type: 'vendor_recovery',
          status: recoveryStatus,
          channel: 'staff',
          priority: plan.priority,
          customer_id: null,
          customer_name: null,
          external_ref: null,
          contact_email: vendorPolicy.contactEmail,
          return_label_url: null,
          return_tracking_number: null,
          return_carrier: null,
          escalation_level: 0,
          escalated_at: null,
          intake_message_ref: null,
          entitlement_source: null,
          vendor_name: vendorPolicy.vendorName,
          vendor_ref: vendorPolicy.vendorRef,
          order_id: null,
          order_number: null,
          awaiting_staff_reply: false,
          sales_return_id: null,
          replacement_order_id: null,
          credit_memo_id: null,
          source_claim_id: plan.id,
          advance_replacement: false,
          advance_shipped_at: null,
          reason_code: reasonCode,
          rejection_reason_code: null,
          resolution_summary: recoveryResolvedAt
            ? `Vendor recovery settled by ${vendorPolicy.vendorName} (${vendorPolicy.vendorRef}).`
            : null,
          notes: `Supplier recovery claim linked to ${plan.claimNumber}.`,
          currency_code: currency.code,
          total_claimed_amount: moneyToExactString(recoveryRollups.totalClaimed),
          total_approved_amount: moneyToExactString(recoveryRollups.totalApproved),
          total_recovered_amount: '0',
          sla_due_at: new Date(recoverySubmittedAt.getTime() + 72 * HOUR_MS),
          sla_paused_at: null,
          sla_at_risk_notified_at: null,
          sla_breached_notified_at: null,
          submitted_at: recoverySubmittedAt,
          resolved_at: recoveryResolvedAt,
          closed_at: recoveryClosedAt,
          assignee_user_id: assigneeUserId,
          created_at: recoveryCreatedAt,
          updated_at: recoveryUpdatedAt,
          deleted_at: null,
        }

        pairedRecoveryEventRows.push({
          id: seedRecordId(ns, 'vendor-recovery-event', `${index}:0`),
          claim_id: plan.recoveryClaimId,
          organization_id: ctx.scope.organizationId,
          tenant_id: ctx.scope.tenantId,
          kind: 'system',
          visibility: 'internal',
          body: `Vendor recovery claim ${plan.recoveryClaimNumber} created from ${plan.claimNumber}.`,
          payload: JSON.stringify({
            action: 'vendor_recovery_created',
            sourceClaimId: plan.id,
            vendorPolicyKey: vendorPolicy.key,
          }),
          actor_user_id: assigneeUserId,
          actor_customer_id: null,
          created_at: recoveryCreatedAt,
        })
      }
    }

    const resolutionSummary = plan.status === 'resolved' || plan.status === 'closed'
      ? `Resolved ${plan.claimNumber} (${plan.claimType}) with approved total ${moneyToExactString(headerRollups.totalApproved)} ${currency.code}.`
      : null

    claimRows.push({
      id: plan.id,
      organization_id: ctx.scope.organizationId,
      tenant_id: ctx.scope.tenantId,
      claim_number: plan.claimNumber,
      claim_type: plan.claimType,
      status: plan.status,
      channel: plan.channel,
      priority: plan.priority,
      customer_id: customerId,
      customer_name: customerName,
      external_ref: externalRef,
      contact_email: contactEmail,
      return_label_url: returnLabelUrl,
      return_tracking_number: returnTrackingNumber,
      return_carrier: returnCarrier,
      escalation_level: escalationLevel,
      escalated_at: escalatedAt,
      intake_message_ref: intakeMessageRef,
      entitlement_source: entitlementSource,
      vendor_name: plan.vendorName,
      vendor_ref: vendorPolicy.vendorRef,
      order_id: orderId,
      order_number: orderNumber,
      awaiting_staff_reply: plan.status === 'info_requested' || (plan.channel === 'portal' && plan.status === 'submitted'),
      sales_return_id: plan.claimType === 'return' && (plan.status === 'resolved' || plan.status === 'closed')
        ? seedRecordId(ns, 'synthetic-sales-return', index)
        : null,
      replacement_order_id: advanceReplacement ? seedRecordId(ns, 'synthetic-replacement-order', index) : null,
      credit_memo_id: (plan.status === 'resolved' || plan.status === 'closed') && index % 4 === 0
        ? seedRecordId(ns, 'synthetic-credit-memo', index)
        : null,
      source_claim_id: null,
      advance_replacement: advanceReplacement,
      advance_shipped_at: advanceShippedAt,
      reason_code: reasonCode,
      rejection_reason_code: rejectionReasonCode,
      resolution_summary: resolutionSummary,
      notes: `Claim ${plan.claimNumber} intake note for ${customerName} (${plan.uniqueToken}).`,
      currency_code: currency.code,
      total_claimed_amount: moneyToExactString(headerRollups.totalClaimed),
      total_approved_amount: moneyToExactString(headerRollups.totalApproved),
      total_recovered_amount: moneyToExactString(totalRecoveredMoney),
      sla_due_at: slaDueAt,
      sla_paused_at: slaPausedAt,
      sla_at_risk_notified_at: slaAtRiskNotifiedAt,
      sla_breached_notified_at: slaBreachedNotifiedAt,
      submitted_at: submittedAt,
      resolved_at: resolvedAt,
      closed_at: closedAt,
      assignee_user_id: assigneeUserId,
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: null,
    })

    for (const meta of builtLines) {
      lineRows.push(meta.row)
    }

    // Timeline events (system creation, status transition, assignment, customer/internal comments)
    eventRows.push({
      id: seedRecordId(ns, 'claim-event', `${index}:0`),
      claim_id: plan.id,
      organization_id: ctx.scope.organizationId,
      tenant_id: ctx.scope.tenantId,
      kind: 'system',
      visibility: 'customer',
      body: `Claim ${plan.claimNumber} opened via ${plan.channel}.`,
      payload: JSON.stringify({ event: 'created', channel: plan.channel, claimType: plan.claimType }),
      actor_user_id: plan.channel === 'staff' ? assigneeUserId : null,
      actor_customer_id: plan.channel === 'portal' ? customerId : null,
      created_at: createdAt,
    })

    if (plan.status !== 'draft') {
      eventRows.push({
        id: seedRecordId(ns, 'claim-event', `${index}:1`),
        claim_id: plan.id,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        kind: 'status_changed',
        visibility: 'customer',
        body: `Status moved to ${plan.status}.`,
        payload: JSON.stringify({ from: 'draft', to: plan.status }),
        actor_user_id: assigneeUserId,
        actor_customer_id: null,
        created_at: submittedAt ?? new Date(createdAt.getTime() + HOUR_MS),
      })
    }

    if (assigneeUserId) {
      eventRows.push({
        id: seedRecordId(ns, 'claim-event', `${index}:2`),
        claim_id: plan.id,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        kind: 'assignment',
        visibility: 'internal',
        body: `Assigned claim ${plan.claimNumber} to desk specialist.`,
        payload: JSON.stringify({ assigneeUserId }),
        actor_user_id: assigneeUserId,
        actor_customer_id: null,
        created_at: new Date((submittedAt ?? createdAt).getTime() + 15 * 60_000),
      })
    }

    const extraComments = plan.bucket === 'heavy' ? 2 : plan.bucket === 'medium' ? 1 : rng.chance(0.4) ? 1 : 0
    for (let c = 0; c < extraComments; c += 1) {
      const isCustomerVisible = c % 2 === 0
      eventRows.push({
        id: seedRecordId(ns, 'claim-event', `${index}:comment:${c}`),
        claim_id: plan.id,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        kind: 'comment',
        visibility: isCustomerVisible ? 'customer' : 'internal',
        body: isCustomerVisible
          ? `Customer update #${c + 1} on ${plan.claimNumber}: serial and proof verified.`
          : `Internal triage note #${c + 1} for ${plan.claimNumber}: reviewing warranty entitlement and vendor coverage.`,
        payload: JSON.stringify({ commentIndex: c + 1 }),
        actor_user_id: assigneeUserId,
        actor_customer_id: isCustomerVisible && c === 0 ? customerId : null,
        created_at: new Date((submittedAt ?? createdAt).getTime() + (c + 2) * HOUR_MS),
      })
    }

    // SLA signals outbox rows
    if (slaAtRiskNotifiedAt) {
      const cycleKey = `at-risk:${plan.id}`
      slaSignalRows.push({
        id: seedRecordId(ns, 'sla-signal', `${index}:at_risk`),
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        claim_id: plan.id,
        event_id: 'warranty_claims.claim.sla_at_risk',
        cycle_key: cycleKey,
        payload: JSON.stringify({
          claimId: plan.id,
          claimNumber: plan.claimNumber,
          slaDueAt: slaDueAt?.toISOString() ?? null,
          thresholdPct: 75,
        }),
        lease_token: null,
        lease_expires_at: null,
        published_at: slaAtRiskNotifiedAt,
        created_at: slaAtRiskNotifiedAt,
      })
    }
    if (slaBreachedNotifiedAt) {
      const cycleKey = `breached:${plan.id}`
      slaSignalRows.push({
        id: seedRecordId(ns, 'sla-signal', `${index}:breached`),
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        claim_id: plan.id,
        event_id: 'warranty_claims.claim.sla_breached',
        cycle_key: cycleKey,
        payload: JSON.stringify({
          claimId: plan.id,
          claimNumber: plan.claimNumber,
          slaDueAt: slaDueAt?.toISOString() ?? null,
          escalationLevel,
        }),
        lease_token: null,
        lease_expires_at: null,
        published_at: slaBreachedNotifiedAt,
        created_at: slaBreachedNotifiedAt,
      })
    }

    // Return label provider operations (respects check constraint + partial active unique index).
    // STATUS_CYCLE puts `awaiting_return` at index % 24 === 5 (odd) and 14 (even), so keying
    // `reserved` off the 24-claim cycle parity ensures both `reserved` and `completed` ops are emitted.
    if (hasReturnLabel) {
      const opId = seedRecordId(ns, 'return-label-op', `${index}:primary`)
      const opStatus = plan.status === 'awaiting_return' && Math.floor(index / 24) % 2 === 0
        ? 'reserved'
        : 'completed'
      returnLabelOpRows.push({
        id: opId,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        claim_id: plan.id,
        idempotency_key: `rlop-${opId}`,
        request_fingerprint: `req-${opId}`,
        payload_fingerprint: `pay-${opId}`,
        status: opStatus,
        provider_supports_idempotency: true,
        expected_updated_at: updatedAt,
        lease_token: opStatus === 'reserved' ? seedRecordId(ns, 'return-label-lease', index) : null,
        lease_expires_at: opStatus === 'reserved' ? new Date(updatedAt.getTime() + HOUR_MS) : null,
        label_url: returnLabelUrl,
        tracking_number: returnTrackingNumber,
        carrier: returnCarrier,
        external_label_id: `ext-lbl-${opId.slice(0, 12)}`,
        last_error_code: null,
        completed_at: opStatus === 'completed' ? new Date((submittedAt ?? createdAt).getTime() + 4 * HOUR_MS) : null,
        created_at: submittedAt ?? createdAt,
        updated_at: updatedAt,
      })
    } else if (plan.status === 'approved' && index % 8 === 4) {
      const opId = seedRecordId(ns, 'return-label-op', `${index}:not-configured`)
      returnLabelOpRows.push({
        id: opId,
        organization_id: ctx.scope.organizationId,
        tenant_id: ctx.scope.tenantId,
        claim_id: plan.id,
        idempotency_key: `rlop-${opId}`,
        request_fingerprint: `req-${opId}`,
        payload_fingerprint: `pay-${opId}`,
        status: 'not_configured',
        provider_supports_idempotency: false,
        expected_updated_at: updatedAt,
        lease_token: null,
        lease_expires_at: null,
        label_url: null,
        tracking_number: null,
        carrier: null,
        external_label_id: null,
        last_error_code: 'provider_not_configured',
        completed_at: null,
        created_at: submittedAt ?? createdAt,
        updated_at: updatedAt,
      })
    }

    // Append paired vendor_recovery child rows after primary claim
    if (pairedRecoveryClaimRow) {
      claimRows.push(pairedRecoveryClaimRow)
      lineRows.push(...pairedRecoveryLineRows)
      eventRows.push(...pairedRecoveryEventRows)
    }
  }

  return {
    rows: {
      warranty_claims: claimRows,
      warranty_claim_lines: lineRows,
      warranty_claim_events: eventRows,
      warranty_claim_sla_signals: slaSignalRows,
      warranty_claim_return_label_operations: returnLabelOpRows,
    },
  }
}
