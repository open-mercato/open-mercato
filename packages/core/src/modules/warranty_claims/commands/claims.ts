import { randomUUID } from 'crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand, type CommandBus, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  isOrganizationAllowedByScope,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readSafeDecryptedString } from '../lib/decryptionSafety'
import { isInitialReplacementOrderApproval } from '../lib/replacementOrderUndo'
import {
  AUTO_RECEIVED_SYSTEM_NOTE,
  COMPETING_RETURN_CLAIM_STATUSES,
  RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
  buildNormalizedTrackingMatchSql,
  buildReturnTrackingLockKey,
  normalizeReturnTrackingNumber,
  type ReturnTrackingDb,
} from '../lib/returnTracking'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_CONFLICT_ERROR } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import {
  WarrantyClaim,
  WarrantyClaimLine,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'
import {
  CLAIM_FULFILLMENT_UPDATE_FIELDS,
  CLAIM_INTAKE_UPDATE_FIELDS,
  claimCreateSchema,
  claimUpdateSchema,
  assignClaimInputSchema,
  claimCreateCreditMemoSchema,
  claimCreateReplacementOrderSchema,
  claimCreateSalesReturnSchema,
  claimSetReturnLabelSchema,
  commentClaimInputSchema,
  transitionClaimInputSchema,
  vendorRecoveryInputSchema,
  type ClaimCreateInput,
  type ClaimInitialLineCreateInput,
  type ClaimUpdateInput,
  type AssignClaimInput,
  type ClaimCreateCreditMemoInput,
  type ClaimCreateReplacementOrderInput,
  type ClaimCreateSalesReturnInput,
  type ClaimSetReturnLabelInput,
  type CommentClaimInput,
  type TransitionClaimInput,
  type VendorRecoveryInput,
  type WarrantyClaimChannel,
  type WarrantyClaimLineStatus,
  type WarrantyClaimPriority,
  type WarrantyClaimDisposition,
  type WarrantyClaimStatus,
  type WarrantyClaimType,
  type WarrantyClaimWarrantyStatus,
} from '../data/validators'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isAssignableStaffUser } from '../lib/assigneeNames'
import { WarrantyClaimNumberGenerator } from '../services/claimNumberGenerator'
import { emitWarrantyClaimsEvent } from '../events'
import { assertTransition, canResolveWithLineStatuses, computeHeaderRollups, approvedLineAmount } from '../lib/stateMachine'
import { assertDispositionAllowedForType, claimTypeAllowsLineFinancialAdjustments } from '../lib/claimTypeConfig'
import { canAutomaticallyRecoverWarranty } from '../lib/vendorPolicyRecovery'
import { assertOrderBelongsToCustomer } from '../lib/orderOwnership'
import { addBusinessMillis, businessMillisBetween } from '../lib/businessHours'
import { resolveEffectiveWarrantyClaimSettings, type WarrantyClaimEffectiveSettings } from '../lib/settings'
import { computeWarrantySnapshot } from '../lib/coverage'
import { evaluateClaimRisk } from '../lib/risk'
import type { WarrantyAdjudicationEvaluator } from '../services/adjudicationEvaluator'
import type { WarrantyEntitlementInput, WarrantyEntitlementResolver } from '../services/entitlementResolver'
import {
  WARRANTY_CLAIM_RESOURCE_KIND,
  appendClaimEvent,
  assertUniqueClaimLineNumbers,
  enforceWarrantyClaimOptimisticLock,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  loadScopedClaim,
  requireScopedClaim,
  throwUndoRefusal,
  type WarrantyClaimScope,
  exactMoneyInput,
  withWarrantyExactAmounts,
  withoutWarrantyExactKeys,
} from './shared'
import {
  DEFAULT_AMOUNT_DECIMAL_PLACES,
  FX_DECIMAL_PLACES,
  addDecimals,
  compareDecimals,
  countDecimalPlaces,
  decimalToString,
  decimalsEqual,
  divideDecimals,
  isZeroDecimal,
  minDecimal,
  multiplyDecimals,
  parseDecimal,
  roundDecimal,
  subtractDecimals,
  sumDecimals,
  toDecimal,
  type DecimalInput,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'
import { resolveCurrencyAmountDecimalPlaces } from '@open-mercato/shared/lib/currencyPrecision'

const claimCrudEvents: CrudEventsConfig = {
  module: 'warranty_claims',
  entity: 'claim',
  persistent: true,
  buildPayload: (ctx) => {
    const claim = ctx.entity as WarrantyClaim | null
    return {
      id: ctx.identifiers.id,
      organizationId: ctx.identifiers.organizationId,
      tenantId: ctx.identifiers.tenantId,
      claimType: claim?.claimType ?? null,
      status: claim?.status ?? null,
    }
  },
}

const claimDeleteSchema = z
  .object({
    id: z.string().uuid(),
    organizationId: z.string().uuid().optional(),
    tenantId: z.string().uuid().optional(),
  })
  .strict()

const submitClaimSchema = claimDeleteSchema.extend({
  actorCustomerId: z.string().uuid().optional(),
  systemNote: transitionClaimInputSchema.shape.systemNote,
  updatedAt: z.union([z.date(), z.string().datetime()]).optional(),
})
const escalateClaimInputSchema = z
  .object({
    id: z.string().uuid(),
    organizationId: z.string().uuid(),
    tenantId: z.string().uuid(),
    toLevel: z.coerce.number().int().min(1).max(1000),
    reassignToUserId: z.string().uuid().optional(),
  })
  .strict()

type ClaimDeleteInput = z.infer<typeof claimDeleteSchema>
type SubmitClaimInput = z.infer<typeof submitClaimSchema>
type EscalateClaimInput = z.infer<typeof escalateClaimInputSchema>
type EscalateClaimResult = { claimId: string; escalationLevel: number; escalated: boolean }
type ClaimSetReturnLabelResult = {
  claimId: string
  labelUrl: string | null
  trackingNumber: string | null
  carrier: string | null
}

type ScopeInput = {
  organizationId?: string | null
  tenantId?: string | null
}

type ClaimUpdateField =
  | (typeof CLAIM_INTAKE_UPDATE_FIELDS)[number]
  | (typeof CLAIM_FULFILLMENT_UPDATE_FIELDS)[number]

type ClaimLineSnapshot = {
  id: string
  lineNo: number
  productId: string | null
  variantId: string | null
  sku: string | null
  productName: string | null
  orderLineId: string | null
  serialNumber: string | null
  lotNumber: string | null
  purchaseDate: string | null
  warrantyMonths: number | null
  warrantyExpiresAt: string | null
  warrantyStatus: WarrantyClaimWarrantyStatus
  faultCode: string | null
  faultDescription: string | null
  qtyClaimed: string
  qtyApproved: string | null
  qtyReceived: string | null
  conditionOnReceipt: string | null
  conditionGrade: string | null
  quarantineStatus: string
  inspectionNotes: string | null
  assessmentPayload: Record<string, unknown> | null
  disposition: WarrantyClaimDisposition | null
  lineStatus: WarrantyClaimLineStatus
  creditAmount: string | null
  restockingFee: string | null
  coreChargeAmount: string | null
  coreCreditAmount: string | null
  vendorClaimLineId: string | null
  vendorName: string | null
  deletedAt: string | null
  updatedAt: string | null
}

type ClaimSnapshot = {
  id: string
  organizationId: string
  tenantId: string
  claimNumber: string
  claimType: WarrantyClaimType
  status: WarrantyClaimStatus
  channel: WarrantyClaimChannel
  priority: WarrantyClaimPriority
  customerId: string | null
  customerName: string | null
  externalRef: string | null
  intakeMessageRef: string | null
  entitlementSource: string | null
  contactEmail: string | null
  returnLabelUrl: string | null
  returnTrackingNumber: string | null
  returnCarrier: string | null
  vendorName: string | null
  vendorRef: string | null
  orderId: string | null
  orderNumber: string | null
  awaitingStaffReply: boolean
  salesReturnId: string | null
  replacementOrderId: string | null
  creditMemoId: string | null
  sourceClaimId: string | null
  advanceReplacement: boolean
  advanceShippedAt: string | null
  reasonCode: string | null
  rejectionReasonCode: string | null
  resolutionSummary: string | null
  notes: string | null
  currencyCode: string | null
  totalClaimedAmount: string | null
  totalApprovedAmount: string | null
  totalRecoveredAmount: string | null
  escalationLevel: number
  escalatedAt: string | null
  slaDueAt: string | null
  slaPausedAt: string | null
  slaAtRiskNotifiedAt: string | null
  slaBreachedNotifiedAt: string | null
  submittedAt: string | null
  resolvedAt: string | null
  closedAt: string | null
  assigneeUserId: string | null
  deletedAt: string | null
  updatedAt: string | null
  lines: ClaimLineSnapshot[]
  releasedLinks?: RecoveryLinks
}

type ClaimUndoPayload = {
  before?: ClaimSnapshot | null
  after?: ClaimSnapshot | null
}

type ClaimEventPayload = {
  id: string
  claimId: string
  claimNumber: string
  externalRef: string | null
  claimType: WarrantyClaimType
  status: WarrantyClaimStatus
  customerId: string | null
  organizationId: string
  tenantId: string
}

type ReferenceLookupResult = 'missing' | 'unknown'

type ReferenceValidationInput = {
  customerId?: string | null
  orderId?: string | null
  salesReturnId?: string | null
  replacementOrderId?: string | null
  creditMemoId?: string | null
  lineOrderRefs?: Array<{ orderLineId: string; orderId: string | null; allowMissing?: boolean }>
}

const intakeStatuses = new Set<WarrantyClaimStatus>(['draft', 'submitted', 'in_review', 'info_requested'])
const fulfillmentStatuses = new Set<WarrantyClaimStatus>(['approved', 'awaiting_return', 'received', 'inspecting'])
const deletableStatuses = new Set<WarrantyClaimStatus>(['draft', 'cancelled'])
const preReceivedStatuses = new Set<WarrantyClaimStatus>([
  'draft',
  'submitted',
  'in_review',
  'info_requested',
  'approved',
  'awaiting_return',
])

function parseCommandInput<T>(schema: z.ZodType<T>, rawInput: unknown): T {
  const result = schema.safeParse(withoutWarrantyExactKeys(rawInput) ?? {})
  if (!result.success) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidInput' })
  }
  return withWarrantyExactAmounts(result.data, rawInput)
}

function hasOwn(input: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(input, key)
}

function resolveScope(ctx: CommandRuntimeContext, input: ScopeInput): WarrantyClaimScope {
  if (ctx.organizationScope) {
    if (ctx.organizationScope.tenantId === null) {
      throw new CrudHttpError(400, {
        error: 'warranty_claims.errors.organization_required',
        code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      })
    }
    throwIfSelectionRejected(ctx.organizationScope, ctx.request)
    if (isExplicitlyEmptyOrganizationScope(ctx.organizationScope)) {
      throw forbidden()
    }
  }
  const tenantId = input.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null
  const organizationId = input.organizationId
    ?? ctx.selectedOrganizationId
    ?? (ctx.organizationScope ? null : ctx.auth?.orgId ?? null)
  if (!tenantId) throw new CrudHttpError(400, { error: '[internal] tenant scope required for warranty claim command' })
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: '[internal] organization scope required for warranty claim command',
      code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
    })
  }
  ensureTenantScope(ctx, tenantId)
  if (ctx.organizationScope && !isOrganizationAllowedByScope(ctx.organizationScope, organizationId)) {
    throw forbidden()
  }
  ensureOrganizationScope(ctx, organizationId)
  return { tenantId, organizationId }
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toDate(value: string | null): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function toDateOnlyIso(value: Date | string | null | undefined): string | null {
  const iso = toIso(value)
  return iso ? iso.slice(0, 10) : null
}

function toDateOnly(value: string | null): Date | null {
  if (!value) return null
  const date = new Date(`${value}T00:00:00.000Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

function amountString(value: number | string | null | undefined, fallback = '0'): string | null {
  if (value === null) return null
  if (value === undefined) return fallback
  const parsed = parseDecimal(value)
  return parsed ? decimalToString(parsed) : fallback
}

function nullableAmountString(value: number | string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  return amountString(value, '0')
}

function buildCreateEntitlementInput(input: ClaimCreateInput): WarrantyEntitlementInput | null {
  const lines = input.lines ?? []
  const sourceLine = lines.find((line) => typeof line.serialNumber === 'string' && line.serialNumber.trim().length > 0)
    ?? lines.find((line) => Boolean(line.productId))
    ?? lines.find((line) => typeof line.sku === 'string' && line.sku.trim().length > 0)
    ?? (input.orderId ? lines.find((line) => Boolean(line.purchaseDate)) : null)
    ?? null

  const serialNumber = sourceLine?.serialNumber?.trim() || null
  const orderId = input.orderId ?? null
  const productId = sourceLine?.productId ?? null
  const sku = sourceLine?.sku?.trim() || null

  if (!serialNumber && !orderId && !productId && !sku) return null

  return {
    serialNumber,
    orderId,
    productId,
    sku,
    purchaseDate: toDateOnlyIso(sourceLine?.purchaseDate),
  }
}

async function stampEntitlementSourceIfResolvable(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  claim: WarrantyClaim,
  input: ClaimCreateInput,
  scope: WarrantyClaimScope,
): Promise<void> {
  const entitlementInput = buildCreateEntitlementInput(input)
  if (!entitlementInput) return

  try {
    const resolver = ctx.container.resolve<WarrantyEntitlementResolver>('warrantyEntitlementResolver')
    const result = await resolver.resolveEntitlement(entitlementInput, scope, em)
    claim.entitlementSource = result.source ?? null
  } catch {
    claim.entitlementSource = null
  }
}

function buildInitialLineData(
  claim: WarrantyClaim,
  input: ClaimInitialLineCreateInput,
  index: number,
): Partial<WarrantyClaimLine> & {
  id: string
  claim: WarrantyClaim
  organizationId: string
  tenantId: string
  lineNo: number
  qtyClaimed: string
  lineStatus: WarrantyClaimLineStatus
  warrantyStatus: WarrantyClaimWarrantyStatus
  createdAt: Date
  updatedAt: Date
} {
  const createdAt = new Date()
  const purchaseDate = input.purchaseDate ?? null
  const warrantyMonths = input.warrantyMonths ?? null
  const computedWarranty = computeWarrantySnapshot(
    {
      purchaseDate,
      warrantyMonths,
      warrantyExpiresAt: input.warrantyExpiresAt ?? null,
      warrantyStatus: input.warrantyStatus ?? null,
    },
    createdAt,
  )
  return {
    id: randomUUID(),
    claim,
    organizationId: claim.organizationId,
    tenantId: claim.tenantId,
    lineNo: input.lineNo ?? index + 1,
    productId: input.productId ?? null,
    variantId: input.variantId ?? null,
    sku: input.sku ?? null,
    productName: input.productName ?? null,
    orderLineId: input.orderLineId ?? null,
    serialNumber: input.serialNumber ?? null,
    lotNumber: input.lotNumber ?? null,
    purchaseDate,
    warrantyMonths,
    warrantyExpiresAt: computedWarranty.warrantyExpiresAt,
    warrantyStatus: input.warrantyStatus ?? computedWarranty.warrantyStatus,
    faultCode: input.faultCode ?? null,
    faultDescription: input.faultDescription ?? null,
    qtyClaimed: amountString(input.qtyClaimed, '1') ?? '1',
    qtyApproved: nullableAmountString(input.qtyApproved),
    qtyReceived: nullableAmountString(input.qtyReceived),
    conditionOnReceipt: input.conditionOnReceipt ?? null,
    inspectionNotes: input.inspectionNotes ?? null,
    disposition: input.disposition ?? null,
    vendorName: input.vendorName ?? null,
    lineStatus: 'pending',
    creditAmount: nullableAmountString(exactMoneyInput(input, 'creditAmount')),
    restockingFee: nullableAmountString(exactMoneyInput(input, 'restockingFee')),
    coreChargeAmount: nullableAmountString(exactMoneyInput(input, 'coreChargeAmount')),
    coreCreditAmount: nullableAmountString(exactMoneyInput(input, 'coreCreditAmount')),
    createdAt,
    updatedAt: createdAt,
  }
}

function snapshotLine(line: WarrantyClaimLine): ClaimLineSnapshot {
  return {
    id: line.id,
    lineNo: line.lineNo,
    productId: line.productId ?? null,
    variantId: line.variantId ?? null,
    sku: line.sku ?? null,
    productName: line.productName ?? null,
    orderLineId: line.orderLineId ?? null,
    serialNumber: line.serialNumber ?? null,
    lotNumber: line.lotNumber ?? null,
    purchaseDate: toDateOnlyIso(line.purchaseDate),
    warrantyMonths: line.warrantyMonths ?? null,
    warrantyExpiresAt: toDateOnlyIso(line.warrantyExpiresAt),
    warrantyStatus: line.warrantyStatus,
    faultCode: line.faultCode ?? null,
    faultDescription: line.faultDescription ?? null,
    qtyClaimed: line.qtyClaimed,
    qtyApproved: line.qtyApproved ?? null,
    qtyReceived: line.qtyReceived ?? null,
    conditionOnReceipt: line.conditionOnReceipt ?? null,
    conditionGrade: line.conditionGrade ?? null,
    quarantineStatus: line.quarantineStatus,
    inspectionNotes: line.inspectionNotes ?? null,
    assessmentPayload: line.assessmentPayload ?? null,
    disposition: line.disposition ?? null,
    lineStatus: line.lineStatus,
    creditAmount: line.creditAmount ?? null,
    restockingFee: line.restockingFee ?? null,
    coreChargeAmount: line.coreChargeAmount ?? null,
    coreCreditAmount: line.coreCreditAmount ?? null,
    vendorClaimLineId: line.vendorClaimLineId ?? null,
    vendorName: line.vendorName ?? null,
    deletedAt: toIso(line.deletedAt),
    updatedAt: toIso(line.updatedAt),
  }
}

function snapshotClaim(claim: WarrantyClaim, lines: readonly WarrantyClaimLine[]): ClaimSnapshot {
  return {
    id: claim.id,
    organizationId: claim.organizationId,
    tenantId: claim.tenantId,
    claimNumber: claim.claimNumber,
    claimType: claim.claimType,
    status: claim.status,
    channel: claim.channel,
    priority: claim.priority,
    customerId: claim.customerId ?? null,
    customerName: claim.customerName ?? null,
    externalRef: claim.externalRef ?? null,
    intakeMessageRef: claim.intakeMessageRef ?? null,
    entitlementSource: claim.entitlementSource ?? null,
    contactEmail: claim.contactEmail ?? null,
    returnLabelUrl: claim.returnLabelUrl ?? null,
    returnTrackingNumber: claim.returnTrackingNumber ?? null,
    returnCarrier: claim.returnCarrier ?? null,
    vendorName: claim.vendorName ?? null,
    vendorRef: claim.vendorRef ?? null,
    orderId: claim.orderId ?? null,
    orderNumber: claim.orderNumber ?? null,
    awaitingStaffReply: claim.awaitingStaffReply === true,
    salesReturnId: claim.salesReturnId ?? null,
    replacementOrderId: claim.replacementOrderId ?? null,
    creditMemoId: claim.creditMemoId ?? null,
    sourceClaimId: claim.sourceClaimId ?? null,
    advanceReplacement: claim.advanceReplacement,
    advanceShippedAt: toIso(claim.advanceShippedAt),
    reasonCode: claim.reasonCode ?? null,
    rejectionReasonCode: claim.rejectionReasonCode ?? null,
    resolutionSummary: claim.resolutionSummary ?? null,
    notes: claim.notes ?? null,
    currencyCode: claim.currencyCode ?? null,
    totalClaimedAmount: claim.totalClaimedAmount ?? null,
    totalApprovedAmount: claim.totalApprovedAmount ?? null,
    totalRecoveredAmount: claim.totalRecoveredAmount ?? null,
    escalationLevel: claim.escalationLevel ?? 0,
    escalatedAt: toIso(claim.escalatedAt),
    slaDueAt: toIso(claim.slaDueAt),
    slaPausedAt: toIso(claim.slaPausedAt),
    slaAtRiskNotifiedAt: toIso(claim.slaAtRiskNotifiedAt),
    slaBreachedNotifiedAt: toIso(claim.slaBreachedNotifiedAt),
    submittedAt: toIso(claim.submittedAt),
    resolvedAt: toIso(claim.resolvedAt),
    closedAt: toIso(claim.closedAt),
    assigneeUserId: claim.assigneeUserId ?? null,
    deletedAt: toIso(claim.deletedAt),
    updatedAt: toIso(claim.updatedAt),
    lines: lines.map(snapshotLine),
  }
}

async function loadClaimSnapshot(
  em: EntityManager,
  claimId: string,
  scope: WarrantyClaimScope,
): Promise<ClaimSnapshot | null> {
  const claim = await findOneWithDecryption(em, WarrantyClaim, { id: claimId, tenantId: scope.tenantId, organizationId: scope.organizationId }, {}, scope)
  if (!claim) return null
  const lines = await findWithDecryption(
    em,
    WarrantyClaimLine,
    { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    {},
    scope,
  )
  return snapshotClaim(claim, lines)
}

function snapshotValueChanged(before: unknown, after: unknown): boolean {
  return JSON.stringify(before) !== JSON.stringify(after)
}

function restoreClaimDelta(claim: WarrantyClaim, before: ClaimSnapshot, after: ClaimSnapshot): void {
  if (before.claimNumber !== after.claimNumber) claim.claimNumber = before.claimNumber
  if (before.claimType !== after.claimType) claim.claimType = before.claimType
  if (before.status !== after.status) claim.status = before.status
  if (before.channel !== after.channel) claim.channel = before.channel
  if (before.priority !== after.priority) claim.priority = before.priority
  if (before.customerId !== after.customerId) claim.customerId = before.customerId
  if (before.customerName !== after.customerName) claim.customerName = before.customerName
  if (before.externalRef !== after.externalRef) claim.externalRef = before.externalRef
  if (before.intakeMessageRef !== after.intakeMessageRef) claim.intakeMessageRef = before.intakeMessageRef
  if (before.entitlementSource !== after.entitlementSource) claim.entitlementSource = before.entitlementSource
  if (before.contactEmail !== after.contactEmail) claim.contactEmail = before.contactEmail
  if (before.returnLabelUrl !== after.returnLabelUrl) claim.returnLabelUrl = before.returnLabelUrl
  if (before.returnTrackingNumber !== after.returnTrackingNumber) claim.returnTrackingNumber = before.returnTrackingNumber
  if (before.returnCarrier !== after.returnCarrier) claim.returnCarrier = before.returnCarrier
  if (before.vendorName !== after.vendorName) claim.vendorName = before.vendorName
  if (before.vendorRef !== after.vendorRef) claim.vendorRef = before.vendorRef
  if (before.orderId !== after.orderId) claim.orderId = before.orderId
  if (before.orderNumber !== after.orderNumber) claim.orderNumber = before.orderNumber
  if (before.awaitingStaffReply !== after.awaitingStaffReply) claim.awaitingStaffReply = before.awaitingStaffReply === true
  if (before.salesReturnId !== after.salesReturnId) claim.salesReturnId = before.salesReturnId
  if (before.replacementOrderId !== after.replacementOrderId) claim.replacementOrderId = before.replacementOrderId
  if (before.creditMemoId !== after.creditMemoId) claim.creditMemoId = before.creditMemoId
  if (before.sourceClaimId !== after.sourceClaimId) claim.sourceClaimId = before.sourceClaimId
  if (before.advanceReplacement !== after.advanceReplacement) claim.advanceReplacement = before.advanceReplacement
  if (before.advanceShippedAt !== after.advanceShippedAt) claim.advanceShippedAt = toDate(before.advanceShippedAt)
  if (before.reasonCode !== after.reasonCode) claim.reasonCode = before.reasonCode
  if (before.rejectionReasonCode !== after.rejectionReasonCode) claim.rejectionReasonCode = before.rejectionReasonCode
  if (before.resolutionSummary !== after.resolutionSummary) claim.resolutionSummary = before.resolutionSummary
  if (before.notes !== after.notes) claim.notes = before.notes
  if (before.currencyCode !== after.currencyCode) claim.currencyCode = before.currencyCode
  if (before.totalClaimedAmount !== after.totalClaimedAmount) claim.totalClaimedAmount = before.totalClaimedAmount
  if (before.totalApprovedAmount !== after.totalApprovedAmount) claim.totalApprovedAmount = before.totalApprovedAmount
  if (before.totalRecoveredAmount !== after.totalRecoveredAmount) claim.totalRecoveredAmount = before.totalRecoveredAmount
  if (before.escalationLevel !== after.escalationLevel) claim.escalationLevel = before.escalationLevel
  if (before.escalatedAt !== after.escalatedAt) claim.escalatedAt = toDate(before.escalatedAt)
  if (before.slaDueAt !== after.slaDueAt) claim.slaDueAt = toDate(before.slaDueAt)
  if (before.slaPausedAt !== after.slaPausedAt) claim.slaPausedAt = toDate(before.slaPausedAt)
  if (before.slaAtRiskNotifiedAt !== after.slaAtRiskNotifiedAt) claim.slaAtRiskNotifiedAt = toDate(before.slaAtRiskNotifiedAt)
  if (before.slaBreachedNotifiedAt !== after.slaBreachedNotifiedAt) claim.slaBreachedNotifiedAt = toDate(before.slaBreachedNotifiedAt)
  if (before.submittedAt !== after.submittedAt) claim.submittedAt = toDate(before.submittedAt)
  if (before.resolvedAt !== after.resolvedAt) claim.resolvedAt = toDate(before.resolvedAt)
  if (before.closedAt !== after.closedAt) claim.closedAt = toDate(before.closedAt)
  if (before.assigneeUserId !== after.assigneeUserId) claim.assigneeUserId = before.assigneeUserId
  if (before.deletedAt !== after.deletedAt) claim.deletedAt = toDate(before.deletedAt)
  claim.updatedAt = new Date()
}

function restoreLineDelta(line: WarrantyClaimLine, before: ClaimLineSnapshot, after: ClaimLineSnapshot): void {
  if (before.lineNo !== after.lineNo) line.lineNo = before.lineNo
  if (before.productId !== after.productId) line.productId = before.productId
  if (before.variantId !== after.variantId) line.variantId = before.variantId
  if (before.sku !== after.sku) line.sku = before.sku
  if (before.productName !== after.productName) line.productName = before.productName
  if (before.orderLineId !== after.orderLineId) line.orderLineId = before.orderLineId
  if (before.serialNumber !== after.serialNumber) line.serialNumber = before.serialNumber
  if (before.lotNumber !== after.lotNumber) line.lotNumber = before.lotNumber
  if (before.purchaseDate !== after.purchaseDate) line.purchaseDate = toDateOnly(before.purchaseDate)
  if (before.warrantyMonths !== after.warrantyMonths) line.warrantyMonths = before.warrantyMonths
  if (before.warrantyExpiresAt !== after.warrantyExpiresAt) line.warrantyExpiresAt = toDateOnly(before.warrantyExpiresAt)
  if (before.warrantyStatus !== after.warrantyStatus) line.warrantyStatus = before.warrantyStatus
  if (before.faultCode !== after.faultCode) line.faultCode = before.faultCode
  if (before.faultDescription !== after.faultDescription) line.faultDescription = before.faultDescription
  if (before.qtyClaimed !== after.qtyClaimed) line.qtyClaimed = before.qtyClaimed
  if (before.qtyApproved !== after.qtyApproved) line.qtyApproved = before.qtyApproved
  if (before.qtyReceived !== after.qtyReceived) line.qtyReceived = before.qtyReceived
  if (before.conditionOnReceipt !== after.conditionOnReceipt) line.conditionOnReceipt = before.conditionOnReceipt
  if (before.conditionGrade !== after.conditionGrade) line.conditionGrade = before.conditionGrade
  if (before.quarantineStatus !== after.quarantineStatus) line.quarantineStatus = before.quarantineStatus
  if (before.inspectionNotes !== after.inspectionNotes) line.inspectionNotes = before.inspectionNotes
  if (snapshotValueChanged(before.assessmentPayload, after.assessmentPayload)) line.assessmentPayload = before.assessmentPayload
  if (before.disposition !== after.disposition) line.disposition = before.disposition
  if (before.lineStatus !== after.lineStatus) line.lineStatus = before.lineStatus
  if (before.creditAmount !== after.creditAmount) line.creditAmount = before.creditAmount
  if (before.restockingFee !== after.restockingFee) line.restockingFee = before.restockingFee
  if (before.coreChargeAmount !== after.coreChargeAmount) line.coreChargeAmount = before.coreChargeAmount
  if (before.coreCreditAmount !== after.coreCreditAmount) line.coreCreditAmount = before.coreCreditAmount
  if (before.vendorClaimLineId !== after.vendorClaimLineId) line.vendorClaimLineId = before.vendorClaimLineId
  if (before.vendorName !== after.vendorName) line.vendorName = before.vendorName
  if (before.deletedAt !== after.deletedAt) line.deletedAt = toDate(before.deletedAt)
  line.updatedAt = new Date()
}

function throwClaimUndoConflict(): Promise<never> {
  return throwUndoRefusal('warranty_claims.errors.conflict', 'This claim changed while you were editing it.')
}

async function requireCurrentUndoSnapshot(
  em: EntityManager,
  after: ClaimSnapshot,
): Promise<{ claim: WarrantyClaim; lines: WarrantyClaimLine[] }> {
  const scope = { tenantId: after.tenantId, organizationId: after.organizationId }
  const claim = await findOneWithDecryption(
    em,
    WarrantyClaim,
    { id: after.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  const expectedClaimUpdatedAt = toIso(after.updatedAt)
  if (!claim || !expectedClaimUpdatedAt || toIso(claim.updatedAt) !== expectedClaimUpdatedAt) return throwClaimUndoConflict()
  const lines = await findWithDecryption(
    em,
    WarrantyClaimLine,
    { claim: after.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  const afterLines = Array.isArray(after.lines) ? after.lines : []
  if (lines.length !== afterLines.length) return throwClaimUndoConflict()
  const afterLinesById = new Map(afterLines.map((line) => [line.id, line]))
  for (const line of lines) {
    const expected = afterLinesById.get(line.id)
    const expectedLineUpdatedAt = toIso(expected?.updatedAt)
    if (!expectedLineUpdatedAt || toIso(line.updatedAt) !== expectedLineUpdatedAt) return throwClaimUndoConflict()
  }
  return { claim, lines }
}

async function assertUndoSnapshotCurrent(ctx: CommandRuntimeContext, after: ClaimSnapshot): Promise<void> {
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  await em.transactional(async (tx) => {
    await requireCurrentUndoSnapshot(tx, after)
  })
}

async function restoreSnapshot(em: EntityManager, before: ClaimSnapshot, after: ClaimSnapshot): Promise<WarrantyClaim> {
  const { claim, lines } = await requireCurrentUndoSnapshot(em, after)
  const beforeLinesById = new Map((Array.isArray(before.lines) ? before.lines : []).map((line) => [line.id, line]))
  const afterLinesById = new Map((Array.isArray(after.lines) ? after.lines : []).map((line) => [line.id, line]))
  const projectedLines = []
  for (const line of lines) {
    const beforeLine = beforeLinesById.get(line.id)
    const afterLine = afterLinesById.get(line.id)
    if (!beforeLine || !afterLine) return throwClaimUndoConflict()
    const deletedAt = beforeLine.deletedAt !== afterLine.deletedAt ? beforeLine.deletedAt : line.deletedAt
    const lineNo = beforeLine.lineNo !== afterLine.lineNo ? beforeLine.lineNo : line.lineNo
    projectedLines.push({ id: line.id, lineNo, deletedAt, changesNumber: Boolean(line.deletedAt) || lineNo !== line.lineNo })
  }
  for (const projected of projectedLines) {
    if (projected.deletedAt || !projected.changesNumber) continue
    try {
      await assertUniqueClaimLineNumbers([
        projected.lineNo,
        ...projectedLines.filter((line) => !line.deletedAt && line.id !== projected.id && line.lineNo === projected.lineNo).map((line) => line.lineNo),
      ])
    } catch (error) {
      if (!claim.deletedAt || !isCrudHttpError(error) || error.status !== 409 || error.body.code !== 'warranty_claims.errors.duplicateLineNo') throw error
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(error.status, {
        ...error.body,
        error: translate('warranty_claims.errors.duplicateLineNoRestore', 'This deleted claim contains duplicate line numbers. Ask an administrator to repair the saved line numbers, then retry undo.'),
      })
    }
  }
  restoreClaimDelta(claim, before, after)
  for (const line of lines) {
    const beforeLine = beforeLinesById.get(line.id)
    const afterLine = afterLinesById.get(line.id)
    if (!beforeLine || !afterLine) return throwClaimUndoConflict()
    if (snapshotValueChanged(beforeLine, afterLine)) restoreLineDelta(line, beforeLine, afterLine)
  }
  return claim
}

function claimEventPayload(claim: WarrantyClaim): ClaimEventPayload {
  return {
    id: claim.id,
    claimId: claim.id,
    claimNumber: claim.claimNumber,
    externalRef: claim.externalRef ?? null,
    claimType: claim.claimType,
    status: claim.status,
    customerId: claim.customerId ?? null,
    organizationId: claim.organizationId,
    tenantId: claim.tenantId,
  }
}

function claimPersistentEmitOptions(claim: WarrantyClaim) {
  return {
    persistent: true,
    tenantId: claim.tenantId,
    organizationId: claim.organizationId,
  } as const
}

async function emitClaimCrud(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  claim: WarrantyClaim,
): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity: claim,
    identifiers: { id: claim.id, organizationId: claim.organizationId, tenantId: claim.tenantId },
    indexer: { entityType: E.warranty_claims.warranty_claim },
    events: claimCrudEvents,
  })
  await invalidateCrudCache(
    ctx.container,
    'warranty_claims.claim',
    { id: claim.id, organizationId: claim.organizationId, tenantId: claim.tenantId },
    ctx.auth?.tenantId ?? null,
    `warranty_claims.claim.${action}`,
  )
}

async function emitClaimUndoCrud(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  claim: WarrantyClaim,
): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudUndoSideEffects({
    dataEngine,
    action,
    entity: claim,
    identifiers: { id: claim.id, organizationId: claim.organizationId, tenantId: claim.tenantId },
    indexer: { entityType: E.warranty_claims.warranty_claim },
    events: claimCrudEvents,
  })
  await invalidateCrudCache(
    ctx.container,
    'warranty_claims.claim',
    { id: claim.id, organizationId: claim.organizationId, tenantId: claim.tenantId },
    ctx.auth?.tenantId ?? null,
    `warranty_claims.claim.undo.${action}`,
  )
}

async function emitLineCrud(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  line: WarrantyClaimLine,
): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity: line,
    identifiers: { id: line.id, organizationId: line.organizationId, tenantId: line.tenantId },
    indexer: { entityType: E.warranty_claims.warranty_claim_line },
  })
  await invalidateCrudCache(
    ctx.container,
    'warranty_claims.claim_line',
    { id: line.id, organizationId: line.organizationId, tenantId: line.tenantId },
    ctx.auth?.tenantId ?? null,
    `warranty_claims.claim_line.${action}`,
  )
}

async function emitLineUndoCrud(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  line: WarrantyClaimLine,
): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudUndoSideEffects({
    dataEngine,
    action,
    entity: line,
    identifiers: { id: line.id, organizationId: line.organizationId, tenantId: line.tenantId },
    indexer: { entityType: E.warranty_claims.warranty_claim_line },
  })
  await invalidateCrudCache(
    ctx.container,
    'warranty_claims.claim_line',
    { id: line.id, organizationId: line.organizationId, tenantId: line.tenantId },
    ctx.auth?.tenantId ?? null,
    `warranty_claims.claim_line.undo.${action}`,
  )
}

function resolveClaimNumberGenerator(ctx: CommandRuntimeContext, em: EntityManager): WarrantyClaimNumberGenerator {
  try {
    return ctx.container.resolve('warrantyClaimNumberGenerator') as WarrantyClaimNumberGenerator
  } catch {
    return new WarrantyClaimNumberGenerator(em)
  }
}

function readCustomerName(row: Record<string, unknown>): string | null {
  const candidates = [row.display_name, row.displayName, row.name, row.label]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return null
}

function readString(row: Record<string, unknown>, key: string): string | null {
  const value = row[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

type SalesReferenceTable = 'sales_orders' | 'sales_returns' | 'sales_credit_memos' | 'sales_order_lines'

type SalesReferenceDb = {
  sales_orders: {
    id: string
    currency_code: string
    customer_entity_id: string | null
    customer_contact_id: string | null
    billing_address_id: string | null
    shipping_address_id: string | null
    channel_id: string | null
    updated_at: Date | string | null
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
  sales_returns: {
    id: string
    updated_at: Date | string | null
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
  sales_credit_memos: {
    id: string
    updated_at: Date | string | null
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
  sales_order_lines: {
    id: string
    order_id: string
    product_id: string | null
    product_variant_id: string | null
    service_id: string | null
    name: string | null
    kind: 'product' | 'service' | 'shipping' | 'discount' | 'adjustment'
    currency_code: string
    quantity: string | null
    unit_price_net: string
    unit_price_gross: string
    tax_rate: string
    total_net_amount: string
    total_gross_amount: string
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
}

type ClaimedQuantityDb = SalesReferenceDb & {
  warranty_claims: {
    id: string
    status: string
    tenant_id: string
    organization_id: string
    deleted_at: Date | null
  }
  warranty_claim_lines: {
    id: string
    claim_id: string
    order_line_id: string | null
    qty_claimed: string | null
    line_status: string
    tenant_id: string
    organization_id: string
    deleted_at: Date | null
  }
}

export type ClaimedQuantityLine = {
  id?: string | null
  orderLineId?: string | null
  qtyClaimed: string | number
  deletedAt?: Date | string | null
}

function isMissingReferenceTableError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const candidate = err as { code?: unknown; message?: unknown }
  return candidate.code === '42P01'
    || (typeof candidate.message === 'string' && candidate.message.includes('does not exist'))
}

async function querySalesReferenceRow(
  ctx: CommandRuntimeContext,
  table: SalesReferenceTable,
  scope: WarrantyClaimScope,
  id: string,
  select: string[],
): Promise<Record<string, unknown> | null | undefined> {
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const db = em.getKysely<SalesReferenceDb>()
  try {
    const row = await db
      .selectFrom(table)
      .select(select as never[])
      .where('id' as never, '=', id as never)
      .where('tenant_id' as never, '=', scope.tenantId as never)
      .where('organization_id' as never, '=', scope.organizationId as never)
      .where('deleted_at' as never, 'is', null)
      .executeTakeFirst()
    return (row as Record<string, unknown> | undefined) ?? null
  } catch (err) {
    if (isMissingReferenceTableError(err)) return undefined
    throw err
  }
}

async function querySalesOrderLineReferences(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  ids: string[],
  select: string[] = ['id', 'order_id'],
): Promise<Record<string, unknown>[] | undefined> {
  if (ids.length === 0) return []
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const db = em.getKysely<SalesReferenceDb>()
  try {
    const rows = await db
      .selectFrom('sales_order_lines')
      .select(select as never[])
      .where('id', 'in', ids)
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .where('deleted_at', 'is', null)
      .execute()
    return rows as Record<string, unknown>[]
  } catch (err) {
    if (isMissingReferenceTableError(err)) return undefined
    throw err
  }
}

type CatalogReferenceDb = {
  catalog_services: {
    id: string
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
}

async function queryLiveCatalogServiceIds(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const db = em.getKysely<CatalogReferenceDb>()
  try {
    const rows = await db
      .selectFrom('catalog_services')
      .select(['id'])
      .where('id', 'in', ids)
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .where('deleted_at', 'is', null)
      .execute()
    return new Set(rows.map((row) => row.id))
  } catch (err) {
    if (isMissingReferenceTableError(err)) return new Set()
    throw err
  }
}

async function querySalesOrderCustomers(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  ids: string[],
): Promise<Record<string, unknown>[] | undefined> {
  if (ids.length === 0) return []
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const db = em.getKysely<SalesReferenceDb>()
  try {
    const rows = await db
      .selectFrom('sales_orders')
      .select(['id', 'customer_entity_id'])
      .where('id', 'in', ids)
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .where('deleted_at', 'is', null)
      .execute()
    return rows as Record<string, unknown>[]
  } catch (err) {
    if (isMissingReferenceTableError(err)) return undefined
    throw err
  }
}

const CLAIMED_QUANTITY_SCALE = 10_000n

function claimedQuantityUnits(value: string | number | null | undefined): bigint | null {
  if (value === null || value === undefined) return null
  let normalized = String(value).trim()
  if (/e/i.test(normalized)) {
    const numeric = Number(normalized)
    if (!Number.isFinite(numeric)) return null
    normalized = numeric.toFixed(4)
  }
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(normalized)
  if (!match) return null
  const [, sign, whole, fraction = ''] = match
  const scaledFraction = fraction.slice(0, 4).padEnd(4, '0')
  let units = BigInt(whole) * CLAIMED_QUANTITY_SCALE + BigInt(scaledFraction)
  if (fraction.length > 4 && fraction[4] >= '5') units += 1n
  return sign === '-' ? -units : units
}

function formatScaledUnits(units: bigint): string {
  const sign = units < 0n ? '-' : ''
  const absolute = units < 0n ? -units : units
  const whole = absolute / CLAIMED_QUANTITY_SCALE
  const fraction = String(absolute % CLAIMED_QUANTITY_SCALE).padStart(4, '0')
  return `${sign}${whole}.${fraction}`
}

function divideAmount(dividend: DecimalInput, divisor: DecimalInput, amountDecimalPlaces: number): DecimalValue {
  if (compareDecimals(divisor, 0) <= 0) throw new Error('[internal] Positive denominator required')
  return roundDecimal(divideDecimals(dividend, divisor, FX_DECIMAL_PLACES), amountDecimalPlaces)
}

function netAmountFromGross(grossAmount: DecimalValue, taxRate: DecimalValue, amountDecimalPlaces: number): DecimalValue {
  if (isZeroDecimal(taxRate)) return grossAmount
  const netAmount = divideAmount(multiplyDecimals(grossAmount, 100), addDecimals(100, taxRate), amountDecimalPlaces)
  return compareDecimals(grossAmount, 0) > 0 ? minDecimal(netAmount, grossAmount) : netAmount
}

function formatCreditMemoAmount(value: DecimalInput): string {
  return toDecimal(value).toFixed(Math.max(DEFAULT_AMOUNT_DECIMAL_PLACES, countDecimalPlaces(value)))
}

export async function assertClaimedQtyWithinSold(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  claimIdOrPendingLines: string | readonly ClaimedQuantityLine[],
  candidateLine: ClaimedQuantityLine,
): Promise<void> {
  const orderLineId = candidateLine.orderLineId ?? null
  if (!orderLineId || !resolveOptionalEntityId('sales', 'sales_order_line')) return

  const salesLine = await querySalesReferenceRow(ctx, 'sales_order_lines', scope, orderLineId, ['id', 'quantity'])
  const soldQuantity = claimedQuantityUnits(salesLine?.quantity as string | number | null | undefined)
  if (salesLine === undefined || salesLine === null || soldQuantity === null) return

  let lines: readonly ClaimedQuantityLine[]
  if (typeof claimIdOrPendingLines === 'string') {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    lines = await findWithDecryption(
      em,
      WarrantyClaimLine,
      {
        claim: claimIdOrPendingLines,
        orderLineId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      },
      {},
      scope,
    )
  } else {
    lines = claimIdOrPendingLines
  }

  let claimedQuantity = claimedQuantityUnits(candidateLine.qtyClaimed) ?? 0n
  for (const line of lines) {
    if (line.deletedAt || (line.orderLineId ?? null) !== orderLineId) continue
    if (candidateLine.id != null && line.id === candidateLine.id) continue
    claimedQuantity += claimedQuantityUnits(line.qtyClaimed) ?? 0n
  }
  if (claimedQuantity > soldQuantity) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.qtyExceedsOrdered' })
  }
}

export async function assertPendingClaimQuantitiesWithinSold(
  em: EntityManager,
  scope: WarrantyClaimScope,
  pendingLinesByOrderLine: ReadonlyMap<string, readonly ClaimedQuantityLine[]>,
  options: { currentClaimId: string; excludedLineIds?: ReadonlySet<string> },
): Promise<void> {
  const db = em.getKysely<ClaimedQuantityDb>()
  const orderLineIds = Array.from(pendingLinesByOrderLine.keys()).sort((left, right) => left.localeCompare(right))
  for (const orderLineId of orderLineIds) {
    let soldRow: { id: string; quantity: string | null } | undefined
    try {
      soldRow = await db
        .selectFrom('sales_order_lines')
        .select(['id', 'quantity'])
        .where('id', '=', orderLineId)
        .where('tenant_id', '=', scope.tenantId)
        .where('organization_id', '=', scope.organizationId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
    } catch (err) {
      if (isMissingReferenceTableError(err)) return
      throw err
    }
    const soldQuantity = claimedQuantityUnits(soldRow?.quantity)
    if (!soldRow || soldQuantity === null) continue

    const persistedRows = await db
      .selectFrom('warranty_claim_lines')
      .innerJoin('warranty_claims', 'warranty_claims.id', 'warranty_claim_lines.claim_id')
      .select(['warranty_claim_lines.id', 'warranty_claim_lines.qty_claimed'])
      .where('warranty_claim_lines.order_line_id', '=', orderLineId)
      .where('warranty_claim_lines.tenant_id', '=', scope.tenantId)
      .where('warranty_claim_lines.organization_id', '=', scope.organizationId)
      .where('warranty_claim_lines.deleted_at', 'is', null)
      .where('warranty_claim_lines.line_status', '!=', 'rejected')
      .where('warranty_claims.tenant_id', '=', scope.tenantId)
      .where('warranty_claims.organization_id', '=', scope.organizationId)
      .where('warranty_claims.id', '=', options.currentClaimId)
      .where('warranty_claims.deleted_at', 'is', null)
      .where('warranty_claims.status', '!=', 'cancelled')
      .execute()

    let claimedQuantity = 0n
    for (const row of persistedRows) {
      if (options.excludedLineIds?.has(row.id)) continue
      claimedQuantity += claimedQuantityUnits(row.qty_claimed) ?? 0n
    }
    for (const line of pendingLinesByOrderLine.get(orderLineId) ?? []) {
      claimedQuantity += claimedQuantityUnits(line.qtyClaimed) ?? 0n
    }
    if (claimedQuantity > soldQuantity) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.qtyExceedsOrdered' })
    }
  }
}

type CustomerEntitiesDb = {
  customer_entities: {
    id: string
    display_name: string | null
    tenant_id: string | null
    organization_id: string | null
    deleted_at: Date | null
  }
}

function isMissingCustomerTableError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const candidate = err as { code?: unknown; message?: unknown }
  return candidate.code === '42P01'
    || (typeof candidate.message === 'string'
      && candidate.message.includes('customer_entities')
      && candidate.message.includes('does not exist'))
}

async function assertCustomerExists(
  ctx: CommandRuntimeContext,
  customerId: string,
  scope: WarrantyClaimScope,
): Promise<void> {
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const db = em.getKysely<CustomerEntitiesDb>()
  let row: { id: string } | undefined
  try {
    row = await db
      .selectFrom('customer_entities')
      .select('id')
      .where('id', '=', customerId)
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
  } catch (err) {
    if (isMissingCustomerTableError(err)) return
    throw err
  }
  if (!row) throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidInput' })
}

async function resolveCustomerName(
  ctx: CommandRuntimeContext,
  customerId: string | null | undefined,
  scope: WarrantyClaimScope,
  fallback: string | null | undefined,
  options: { strict: boolean } = { strict: false },
): Promise<string | null> {
  if (!customerId) return fallback ?? null
  if (options.strict) await assertCustomerExists(ctx, customerId, scope)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const db = em.getKysely<CustomerEntitiesDb>()
  let customer: Record<string, unknown> | undefined
  try {
    customer = await db
      .selectFrom('customer_entities')
      .select(['id', 'display_name'] as never[])
      .where('id' as never, '=', customerId as never)
      .where('tenant_id' as never, '=', scope.tenantId as never)
      .where('organization_id' as never, '=', scope.organizationId as never)
      .where('deleted_at' as never, 'is', null)
      .executeTakeFirst() as Record<string, unknown> | undefined
  } catch (err) {
    if (!isMissingCustomerTableError(err)) throw err
    return fallback ?? null
  }
  if (!customer) return fallback ?? null
  let encryption: {
    decryptEntityPayload: (entityId: string, payload: Record<string, unknown>, tenantId: string | null, organizationId?: string | null) => Promise<Record<string, unknown>>
  } | null = null
  try {
    encryption = ctx.container.resolve('tenantEncryptionService')
  } catch {
    encryption = null
  }
  if (encryption) {
    try {
      customer = await encryption.decryptEntityPayload('customers:customer_entity', customer, scope.tenantId, scope.organizationId)
    } catch {
      return fallback ?? null
    }
  }
  return readSafeDecryptedString(readCustomerName(customer)) ?? fallback ?? null
}

function assertOrderCurrency(claimCurrency: string | null | undefined, orderCurrency: string | null): void {
  if (claimCurrency && orderCurrency && claimCurrency !== orderCurrency) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.orderCurrencyMismatch' })
  }
}

async function resolveLinkedOrder(
  ctx: CommandRuntimeContext,
  orderId: string | null | undefined,
  scope: WarrantyClaimScope,
  fallback: string | null | undefined,
): Promise<{ orderNumber: string | null; currencyCode: string | null }> {
  const row = orderId
    ? await querySalesReferenceRow(ctx, 'sales_orders', scope, orderId, ['id', 'order_number', 'currency_code'])
    : null
  return {
    orderNumber: (row && readString(row, 'order_number')) ?? fallback ?? null,
    currencyCode: row ? readString(row, 'currency_code') : null,
  }
}

type CustomerUsersDb = {
  customer_users: {
    id: string
    tenant_id: string | null
    organization_id: string | null
    customer_entity_id: string | null
    is_active: boolean
    deleted_at: Date | null
  }
}

async function resolvePortalRecipientUserIds(
  ctx: CommandRuntimeContext,
  claim: WarrantyClaim,
): Promise<string[]> {
  if (!claim.customerId) return []
  try {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const db = em.getKysely<CustomerUsersDb>()
    const rows = await db
      .selectFrom('customer_users')
      .select('id')
      .where('tenant_id', '=', claim.tenantId)
      .where('organization_id', '=', claim.organizationId)
      .where('customer_entity_id', '=', claim.customerId)
      .where('is_active', '=', true)
      .where('deleted_at', 'is', null)
      .limit(100)
      .execute()
    return rows.map((row) => row.id)
  } catch {
    return []
  }
}

async function emitClaimStatusChanged(
  ctx: CommandRuntimeContext,
  claim: WarrantyClaim,
  fromStatus: WarrantyClaimStatus,
  toStatus: WarrantyClaimStatus,
): Promise<void> {
  const payload = {
    ...claimEventPayload(claim),
    fromStatus,
    toStatus,
  }
  await emitWarrantyClaimsEvent('warranty_claims.claim.status_changed', payload, claimPersistentEmitOptions(claim))
  const recipientUserIds = await resolvePortalRecipientUserIds(ctx, claim)
  if (recipientUserIds.length === 0) return
  await emitWarrantyClaimsEvent('warranty_claims.claim.portal_status_changed', {
    ...payload,
    recipientUserIds,
  }, claimPersistentEmitOptions(claim))
}

async function emitCustomerVisibleCommentAdded(
  ctx: CommandRuntimeContext,
  claim: WarrantyClaim,
  input: CommentClaimInput,
): Promise<void> {
  const recipientUserIds = await resolvePortalRecipientUserIds(ctx, claim)
  if (recipientUserIds.length === 0) return
  await emitWarrantyClaimsEvent('warranty_claims.claim.comment_added', {
    ...claimEventPayload(claim),
    visibility: input.visibility,
    actorCustomerId: input.actorCustomerId ?? null,
    recipientUserIds,
  }, claimPersistentEmitOptions(claim))
}

function applySlaPause(
  em: EntityManager,
  claim: WarrantyClaim,
  fromStatus: WarrantyClaimStatus,
  toStatus: WarrantyClaimStatus,
  now: Date,
  effectiveSettings: WarrantyClaimEffectiveSettings,
): void {
  if (fromStatus === toStatus || toStatus !== 'info_requested' || !effectiveSettings.slaPauseOnInfoRequested) return
  claim.slaPausedAt = now
  appendClaimEvent(em, claim, 'system', {
    visibility: 'customer',
    payload: { action: 'sla_paused' },
    actorUserId: null,
  })
}

function applySlaResume(
  em: EntityManager,
  claim: WarrantyClaim,
  fromStatus: WarrantyClaimStatus,
  toStatus: WarrantyClaimStatus,
  now: Date,
  effectiveSettings: WarrantyClaimEffectiveSettings,
): void {
  if (fromStatus !== 'info_requested' || toStatus === 'info_requested' || !claim.slaPausedAt) return
  // Preserve the business time that was still remaining when the clock stopped;
  // a claim already past due when paused stays past due.
  if (claim.slaDueAt && claim.slaDueAt.getTime() > claim.slaPausedAt.getTime()) {
    const remainingBusinessMillis = businessMillisBetween(claim.slaPausedAt, claim.slaDueAt, effectiveSettings.businessHours)
    const resumedDueAt = addBusinessMillis(now, remainingBusinessMillis, effectiveSettings.businessHours)
    if (resumedDueAt.getTime() !== claim.slaDueAt.getTime()) {
      claim.slaDueAt = resumedDueAt
      claim.slaAtRiskNotifiedAt = null
      claim.slaBreachedNotifiedAt = null
    }
  }
  claim.slaPausedAt = null
  appendClaimEvent(em, claim, 'system', {
    visibility: 'customer',
    payload: { action: 'sla_resumed' },
    actorUserId: null,
  })
}

function resolveOptionalEntityId(moduleId: string, entity: string): EntityId | null {
  const registry = E as unknown as Record<string, Record<string, string> | undefined>
  const value = registry[moduleId]?.[entity]
  return typeof value === 'string' ? (value as EntityId) : null
}

async function lookupSalesReference(
  ctx: CommandRuntimeContext,
  entityId: EntityId | null,
  table: SalesReferenceTable,
  scope: WarrantyClaimScope,
  id: string,
  select: string[],
): Promise<Record<string, unknown> | ReferenceLookupResult> {
  if (!entityId) return 'unknown'
  const row = await querySalesReferenceRow(ctx, table, scope, id, select)
  if (row === undefined) return 'unknown'
  return row ?? 'missing'
}

function assertValidSalesReference(result: Record<string, unknown> | ReferenceLookupResult): asserts result is Record<string, unknown> | 'unknown' {
  if (result === 'missing') {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidReference' })
  }
}

export async function validateClaimReferences(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  input: ReferenceValidationInput,
): Promise<void> {
  if (input.orderId) {
    const result = await lookupSalesReference(ctx, resolveOptionalEntityId('sales', 'sales_order'), 'sales_orders', scope, input.orderId, ['id'])
    assertValidSalesReference(result)
  }
  if (input.replacementOrderId) {
    const result = await lookupSalesReference(ctx, resolveOptionalEntityId('sales', 'sales_order'), 'sales_orders', scope, input.replacementOrderId, ['id'])
    assertValidSalesReference(result)
  }
  if (input.salesReturnId) {
    const result = await lookupSalesReference(ctx, resolveOptionalEntityId('sales', 'sales_return'), 'sales_returns', scope, input.salesReturnId, ['id'])
    assertValidSalesReference(result)
  }
  if (input.creditMemoId) {
    const result = await lookupSalesReference(ctx, resolveOptionalEntityId('sales', 'sales_credit_memo'), 'sales_credit_memos', scope, input.creditMemoId, ['id'])
    assertValidSalesReference(result)
  }
  const lineRefs = input.lineOrderRefs ?? []
  if (lineRefs.length === 0 || !resolveOptionalEntityId('sales', 'sales_order_line')) return
  const lineRows = await querySalesOrderLineReferences(
    ctx,
    scope,
    Array.from(new Set(lineRefs.map((lineRef) => lineRef.orderLineId))),
  )
  if (lineRows === undefined) return
  const lineRowsById = new Map(lineRows.map((row) => [readString(row, 'id'), row]))
  for (const lineRef of lineRefs) {
    const result = lineRowsById.get(lineRef.orderLineId)
    if (!result) {
      if (lineRef.allowMissing) continue
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidReference' })
    }
    if (lineRef.orderId && readString(result, 'order_id') !== lineRef.orderId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidReference' })
    }
  }
  if (!input.customerId) return
  const missingParentOrderAllowed = new Map<string, boolean>()
  for (const lineRef of lineRefs) {
    const row = lineRowsById.get(lineRef.orderLineId)
    const orderId = row ? readString(row, 'order_id') : null
    if (orderId) missingParentOrderAllowed.set(orderId, (missingParentOrderAllowed.get(orderId) ?? true) && lineRef.allowMissing === true)
  }
  const orders = await querySalesOrderCustomers(ctx, scope, Array.from(missingParentOrderAllowed.keys()))
  if (orders === undefined) return
  const ordersById = new Map(orders.map((order) => [readString(order, 'id'), order]))
  for (const [orderId, allowMissing] of missingParentOrderAllowed) {
    const order = ordersById.get(orderId)
    if (!order && allowMissing) continue
    if (!order) throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidReference' })
    const orderCustomerId = readString(order, 'customer_entity_id')
    if (orderCustomerId && orderCustomerId !== input.customerId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.customerOrderMismatch' })
    }
  }
}

async function validateAssigneeUser(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  assigneeUserId: string | null | undefined,
): Promise<void> {
  if (!assigneeUserId) return
  const assignable = await isAssignableStaffUser({
    container: ctx.container,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }, assigneeUserId)
  if (!assignable) throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidAssignee' })
}

function applyClaimAssignment(
  em: EntityManager,
  claim: WarrantyClaim,
  assigneeUserId: string | null,
  actorUserId: string | null,
  now: Date,
): void {
  claim.assigneeUserId = assigneeUserId
  claim.updatedAt = now
  appendClaimEvent(em, claim, 'assignment', {
    visibility: 'internal',
    payload: { assigneeUserId: claim.assigneeUserId },
    actorUserId,
  })
}

function allowedUpdateFields(status: WarrantyClaimStatus): Set<ClaimUpdateField> {
  if (intakeStatuses.has(status)) return new Set(CLAIM_INTAKE_UPDATE_FIELDS)
  if (fulfillmentStatuses.has(status)) return new Set(CLAIM_FULFILLMENT_UPDATE_FIELDS)
  return new Set()
}

function assertClaimUpdateFields(claim: WarrantyClaim, input: ClaimUpdateInput): void {
  const keys = [...CLAIM_INTAKE_UPDATE_FIELDS, ...CLAIM_FULFILLMENT_UPDATE_FIELDS]
  const requested = keys.filter((key) => hasOwn(input, key))
  if (!requested.length) return
  const allowed = allowedUpdateFields(claim.status)
  const disallowed = requested.filter((key) => !allowed.has(key))
  if (disallowed.length > 0) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.fieldLocked' })
  }
}

function applyClaimUpdate(claim: WarrantyClaim, input: ClaimUpdateInput, customerName: string | null, orderNumber: string | null): void {
  if (hasOwn(input, 'customerId')) claim.customerId = input.customerId ?? null
  if (hasOwn(input, 'customerId') || hasOwn(input, 'customerName')) claim.customerName = customerName
  if (hasOwn(input, 'orderId')) {
    claim.orderId = input.orderId ?? null
    claim.orderNumber = orderNumber
  }
  if (hasOwn(input, 'reasonCode')) claim.reasonCode = input.reasonCode ?? null
  if (hasOwn(input, 'priority') && input.priority) claim.priority = input.priority
  if (hasOwn(input, 'notes')) claim.notes = input.notes ?? null
  if (hasOwn(input, 'advanceReplacement')) claim.advanceReplacement = input.advanceReplacement ?? false
  if (hasOwn(input, 'replacementOrderId')) claim.replacementOrderId = input.replacementOrderId ?? null
  if (hasOwn(input, 'advanceShippedAt')) claim.advanceShippedAt = input.advanceShippedAt ?? null
  if (hasOwn(input, 'salesReturnId')) claim.salesReturnId = input.salesReturnId ?? null
  if (hasOwn(input, 'creditMemoId')) claim.creditMemoId = input.creditMemoId ?? null
  if (hasOwn(input, 'vendorName')) claim.vendorName = input.vendorName ?? null
  if (hasOwn(input, 'vendorRef')) claim.vendorRef = input.vendorRef ?? null
  if (hasOwn(input, 'resolutionSummary')) claim.resolutionSummary = input.resolutionSummary ?? null
  claim.updatedAt = new Date()
}

async function recomputeClaimRollups(em: EntityManager, claim: WarrantyClaim): Promise<void> {
  const lines = await findWithDecryption(
    em,
    WarrantyClaimLine,
    {
      claim: claim.id,
      tenantId: claim.tenantId,
      organizationId: claim.organizationId,
      deletedAt: null,
    },
    {},
    { tenantId: claim.tenantId, organizationId: claim.organizationId },
  )
  const totals = computeHeaderRollups(lines, { claimType: claim.claimType })
  claim.totalClaimedAmount = totals.totalClaimedAmountExact
  claim.totalApprovedAmount = totals.totalApprovedAmountExact
}

function assertCanResolve(lines: readonly WarrantyClaimLine[]): void {
  if (!canResolveWithLineStatuses(lines)) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidTransition' })
  }
}

function assertVendorRecoveryLines(lines: readonly WarrantyClaimLine[], requestedLineIds: readonly string[]): void {
  if (lines.length !== requestedLineIds.length) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.vendorRecoveryNeedsResolvedLines' })
  }
  for (const line of lines) {
    if (line.lineStatus !== 'resolved' || line.vendorClaimLineId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.vendorRecoveryNeedsResolvedLines' })
    }
  }
}

async function buildClaimLog(
  actionLabelKey: string,
  actionLabelFallback: string,
  resourceId: string,
  snapshots: { before?: unknown; after?: unknown },
): Promise<{
  actionLabel: string
  resourceKind: string
  resourceId: string
  tenantId: string | null
  organizationId: string | null
  snapshotBefore: unknown
  snapshotAfter: unknown
  payload: { undo: ClaimUndoPayload }
}> {
  const { translate } = await resolveTranslations()
  const after = snapshots.after as ClaimSnapshot | null | undefined
  const before = snapshots.before as ClaimSnapshot | null | undefined
  return {
    actionLabel: translate(actionLabelKey, actionLabelFallback),
    resourceKind: WARRANTY_CLAIM_RESOURCE_KIND,
    resourceId,
    tenantId: after?.tenantId ?? before?.tenantId ?? null,
    organizationId: after?.organizationId ?? before?.organizationId ?? null,
    snapshotBefore: before ?? null,
    snapshotAfter: after ?? null,
    payload: { undo: { before: before ?? null, after: after ?? null } },
  }
}

export function assertLineAdjustmentsAllowed(claimType: string, line: {
  restockingFee?: number | null
  coreChargeAmount?: number | null
  coreCreditAmount?: number | null
}): void {
  if (!claimTypeAllowsLineFinancialAdjustments(claimType)
    && (line.restockingFee != null || line.coreChargeAmount != null || line.coreCreditAmount != null)) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.adjustmentTypeConflict' })
  }
}

const createClaimCommand: CommandHandler<ClaimCreateInput, { claimId: string }> = {
  id: 'warranty_claims.claim.create',
  isUndoable: true,
  replayAuthorization: {
    selfUndoFeatures: ['warranty_claims.claim.create'],
    undoFeatures: ['warranty_claims.claim.delete'],
    redoFeatures: ['warranty_claims.claim.create'],
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimCreateSchema, rawInput)
    input.lines?.forEach((line, lineIndex) => {
      try {
        assertDispositionAllowedForType(input.claimType, line.disposition)
        assertLineAdjustmentsAllowed(input.claimType, line)
      } catch (error) {
        if (!isCrudHttpError(error)) throw error
        throw new CrudHttpError(error.status, { ...error.body, lineIndex })
      }
    })
    await assertUniqueClaimLineNumbers((input.lines ?? []).map((line, index) => line.lineNo ?? index + 1))
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await validateClaimReferences(ctx, scope, {
      customerId: input.customerId ?? null,
      orderId: input.orderId ?? null,
      salesReturnId: input.salesReturnId ?? null,
      replacementOrderId: input.replacementOrderId ?? null,
      creditMemoId: null,
      lineOrderRefs: (input.lines ?? [])
        .filter((line): line is ClaimInitialLineCreateInput & { orderLineId: string } => typeof line.orderLineId === 'string')
        .map((line) => ({ orderLineId: line.orderLineId, orderId: input.orderId ?? null })),
    })
    await assertOrderBelongsToCustomer(em, scope, input.orderId ?? null, input.customerId ?? null)
    const { orderNumber, currencyCode } = await resolveLinkedOrder(ctx, input.orderId, scope, input.orderNumber)
    assertOrderCurrency(input.currencyCode, currencyCode)
    const pendingLines = (input.lines ?? []).map((line) => ({
      orderLineId: line.orderLineId ?? null,
      qtyClaimed: amountString(line.qtyClaimed, '1') ?? '1',
    }))
    const pendingLinesByOrderLine = new Map<string, ClaimedQuantityLine[]>()
    for (const line of pendingLines) {
      if (!line.orderLineId) continue
      const grouped = pendingLinesByOrderLine.get(line.orderLineId) ?? []
      grouped.push(line)
      pendingLinesByOrderLine.set(line.orderLineId, grouped)
    }
    const numberGenerator = resolveClaimNumberGenerator(ctx, em)
    const generated = await numberGenerator.generate({
      claimType: input.claimType,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const customerName = await resolveCustomerName(ctx, input.customerId, scope, input.customerName, { strict: true })
    const claimId = randomUUID()
    let claim!: WarrantyClaim
    let createdLines: WarrantyClaimLine[] = []

    await withAtomicFlush(em, [
      async () => {
        await assertPendingClaimQuantitiesWithinSold(em, scope, pendingLinesByOrderLine, { currentClaimId: claimId })
        claim = em.create(WarrantyClaim, {
          id: claimId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          claimNumber: generated.number,
          claimType: input.claimType,
          status: 'draft',
          channel: input.channel ?? 'staff',
          priority: input.priority ?? 'normal',
          customerId: input.customerId ?? null,
          customerName,
          externalRef: input.externalRef ?? null,
          intakeMessageRef: input.intakeMessageRef ?? null,
          contactEmail: input.contactEmail ?? null,
          vendorName: input.vendorName ?? null,
          vendorRef: input.vendorRef ?? null,
          orderId: input.orderId ?? null,
          orderNumber,
          salesReturnId: input.salesReturnId ?? null,
          replacementOrderId: input.replacementOrderId ?? null,
          creditMemoId: null,
          sourceClaimId: null,
          advanceReplacement: input.advanceReplacement ?? false,
          advanceShippedAt: input.advanceShippedAt ?? null,
          reasonCode: input.reasonCode ?? null,
          rejectionReasonCode: input.rejectionReasonCode ?? null,
          resolutionSummary: input.resolutionSummary ?? null,
          notes: input.notes ?? null,
          currencyCode: currencyCode ?? input.currencyCode ?? null,
          totalClaimedAmount: '0',
          totalApprovedAmount: '0',
          totalRecoveredAmount: '0',
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        em.persist(claim)
        createdLines = (input.lines ?? []).map((lineInput, index) => {
          const line = em.create(WarrantyClaimLine, buildInitialLineData(claim, lineInput, index))
          em.persist(line)
          return line
        })
        const totals = computeHeaderRollups(createdLines, { claimType: claim.claimType })
        claim.totalClaimedAmount = totals.totalClaimedAmountExact
        claim.totalApprovedAmount = totals.totalApprovedAmountExact
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: { action: 'created' },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
      () => stampEntitlementSourceIfResolvable(ctx, em, claim, input, scope),
    ], { transaction: true, label: 'warranty_claims.claim.create' })

    await emitClaimCrud(ctx, 'created', claim)
    await Promise.all(createdLines.map((line) => emitLineCrud(ctx, 'created', line)))
    return { claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimCreateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildClaimLog('warranty_claims.audit.claim.create', 'Create claim', result.claimId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    let lines: WarrantyClaimLine[] = []
    await withAtomicFlush(em, [
      async () => {
        const current = await requireCurrentUndoSnapshot(em, after)
        claim = current.claim
        lines = current.lines.filter((line) => !line.deletedAt)
        const now = new Date()
        claim.deletedAt = now
        claim.updatedAt = now
        for (const line of lines) {
          line.deletedAt = now
          line.updatedAt = now
        }
      },
    ], { transaction: true, label: 'warranty_claims.claim.create.undo' })
    await emitClaimUndoCrud(ctx, 'deleted', claim)
    await Promise.all(lines.map((line) => emitLineUndoCrud(ctx, 'deleted', line)))
  },
}

const updateClaimCommand: CommandHandler<ClaimUpdateInput, { claimId: string }> = {
  id: 'warranty_claims.claim.update',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimUpdateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimUpdateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const claim = await requireScopedClaim(em, input.id, scope)
    await enforceWarrantyClaimOptimisticLock(ctx, claim)
    assertClaimUpdateFields(claim, input)
    const effectiveOrderId = hasOwn(input, 'orderId') ? (input.orderId ?? null) : (claim.orderId ?? null)
    const orderChanged = effectiveOrderId !== (claim.orderId ?? null)
    await validateClaimReferences(ctx, scope, {
      orderId: orderChanged ? effectiveOrderId : null,
      salesReturnId: hasOwn(input, 'salesReturnId') && (input.salesReturnId ?? null) !== (claim.salesReturnId ?? null) ? input.salesReturnId ?? null : null,
      replacementOrderId: hasOwn(input, 'replacementOrderId') && (input.replacementOrderId ?? null) !== (claim.replacementOrderId ?? null) ? input.replacementOrderId ?? null : null,
      creditMemoId: hasOwn(input, 'creditMemoId') && (input.creditMemoId ?? null) !== (claim.creditMemoId ?? null) ? input.creditMemoId ?? null : null,
    })
    const effectiveCustomerId = hasOwn(input, 'customerId') ? (input.customerId ?? null) : (claim.customerId ?? null)
    await assertOrderBelongsToCustomer(em, scope, effectiveOrderId, effectiveCustomerId)
    const customerChanged = hasOwn(input, 'customerId') && (input.customerId ?? null) !== (claim.customerId ?? null)
    const shouldRefreshCustomerName = hasOwn(input, 'customerId') || hasOwn(input, 'customerName')
    const customerName = shouldRefreshCustomerName
      ? await resolveCustomerName(ctx, effectiveCustomerId, scope, customerChanged ? input.customerName : (input.customerName ?? claim.customerName), { strict: customerChanged })
      : claim.customerName ?? null
    const { orderNumber, currencyCode } = hasOwn(input, 'orderId')
      ? await resolveLinkedOrder(ctx, input.orderId, scope, orderChanged ? null : claim.orderNumber)
      : { orderNumber: claim.orderNumber ?? null, currencyCode: null }
    await withAtomicFlush(em, [
      async () => {
        await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        await enforceWarrantyClaimOptimisticLock(ctx, claim)
        assertClaimUpdateFields(claim, input)
        if (!hasOwn(input, 'orderId') && !customerChanged) return
        assertOrderCurrency(claim.currencyCode, currencyCode)
        await assertOrderBelongsToCustomer(
          em, scope, input.orderId ?? null, hasOwn(input, 'customerId') ? (input.customerId ?? null) : (claim.customerId ?? null),
        )
        if (!customerChanged && (input.orderId ?? null) === (claim.orderId ?? null)) return
        const retainedLines = await findWithDecryption(
          em,
          WarrantyClaimLine,
          { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
          {},
          scope,
        )
        const lineOrderRefs = retainedLines.flatMap((line) => line.orderLineId
          ? [{ orderLineId: line.orderLineId, orderId: effectiveOrderId }]
          : [])
        if (lineOrderRefs.length > 0 && orderChanged && !effectiveOrderId) {
          throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidReference' })
        }
        await validateClaimReferences(ctx, scope, { lineOrderRefs, customerId: effectiveCustomerId })
      },
      () => {
        applyClaimUpdate(claim, input, customerName, orderNumber)
        if (currencyCode) claim.currencyCode = currencyCode
      },
    ], { transaction: true, label: 'warranty_claims.claim.update' })
    await emitClaimCrud(ctx, 'updated', claim)
    return { claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimUpdateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildClaimLog('warranty_claims.audit.claim.update', 'Update claim', result.claimId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    if (!after) return throwClaimUndoConflict()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
      },
    ], { transaction: true, label: 'warranty_claims.claim.update.undo' })
    await emitClaimUndoCrud(ctx, 'updated', claim)
  },
}

function claimConflict(current: WarrantyClaim | null, expectedUpdatedAt: string | null): never {
  throw new CrudHttpError(409, {
    code: OPTIMISTIC_LOCK_CONFLICT_CODE,
    error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
    currentUpdatedAt: toIso(current?.updatedAt),
    expectedUpdatedAt,
  })
}

// Keep the observed version separate from MikroORM's managed instance. Refresh
// overwrites that instance in place, including the version seen before waiting.
async function lockObservedClaim(
  em: EntityManager, ctx: CommandRuntimeContext, scope: WarrantyClaimScope, id: string, version: string | null,
): Promise<WarrantyClaim> {
  const current = await loadScopedClaim(em, id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
  if (!current || toIso(current.updatedAt) !== version) claimConflict(current, version)
  await enforceWarrantyClaimOptimisticLock(ctx, current)
  return current
}

async function lockClaimLines(em: EntityManager, id: string, scope: WarrantyClaimScope): Promise<WarrantyClaimLine[]> {
  return findWithDecryption(em, WarrantyClaimLine,
    { claim: id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true, orderBy: { id: 'asc' } }, scope)
}

// The relation is stored only on the source line. Retain the exact released
// pairs for undo, since order references and line numbers aren't unique keys.
export type RecoveryLinks = Record<string, string>

export async function changeRecoveryLinks(
  em: EntityManager, claim: WarrantyClaim, operation: { remove: string[] } | { restore: RecoveryLinks },
): Promise<{ lines: WarrantyClaimLine[]; links: RecoveryLinks }> {
  const links: RecoveryLinks = {}
  const ids = 'remove' in operation ? operation.remove : Object.keys(operation.restore)
  if (claim.claimType !== 'vendor_recovery' || !claim.sourceClaimId || !ids.length) return { lines: [], links }
  const scope = { tenantId: claim.tenantId, organizationId: claim.organizationId }
  const options = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const
  const parent = await loadScopedClaim(em, claim.sourceClaimId, scope, options)
  if (!parent) {
    if ('restore' in operation) return throwClaimUndoConflict()
    return { lines: [], links }
  }
  const lines = await findWithDecryption(em, WarrantyClaimLine, {
    ...scope, claim: parent.id, deletedAt: null,
    ...('remove' in operation ? { vendorClaimLineId: { $in: ids } } : { id: { $in: ids } }),
  }, { ...options, orderBy: { id: 'asc' } }, scope)
  if ('restore' in operation && (lines.length !== ids.length || lines.some((line) => line.vendorClaimLineId))) {
    return throwClaimUndoConflict()
  }
  for (const line of lines) {
    if (line.vendorClaimLineId) links[line.id] = line.vendorClaimLineId
    line.vendorClaimLineId = 'restore' in operation ? operation.restore[line.id] : null
    line.updatedAt = new Date()
  }
  return { lines, links }
}

const deleteClaimCommand: CommandHandler<ClaimDeleteInput, { claimId: string; releasedLinks?: RecoveryLinks }> = {
  id: 'warranty_claims.claim.delete',
  isUndoable: true,
  replayAuthorization: {
    undoFeatures: ['warranty_claims.claim.create'],
    redoFeatures: ['warranty_claims.claim.delete'],
  },
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimDeleteSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimDeleteSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim = await requireScopedClaim(em, input.id, scope)
    const version = toIso(claim.updatedAt)
    let lines: WarrantyClaimLine[] = []
    let released!: Awaited<ReturnType<typeof changeRecoveryLinks>>
    await withAtomicFlush(em, [
      async () => {
        claim = await lockObservedClaim(em, ctx, scope, input.id, version)
        if (!deletableStatuses.has(claim.status)) {
          throw new CrudHttpError(400, { error: 'warranty_claims.errors.deleteNotAllowed' })
        }
        lines = await lockClaimLines(em, claim.id, scope)
        released = await changeRecoveryLinks(em, claim, { remove: lines.map((line) => line.id) })
        const now = new Date()
        claim.deletedAt = now
        claim.updatedAt = now
        for (const line of lines) {
          line.deletedAt = now
          line.updatedAt = now
        }
      },
    ], { transaction: true, label: 'warranty_claims.claim.delete' })
    await emitClaimCrud(ctx, 'deleted', claim)
    await Promise.all(lines.map((line) => emitLineCrud(ctx, 'deleted', line)))
    await Promise.all(released.lines.map((line) => emitLineCrud(ctx, 'updated', line)))
    return { claimId: claim.id, ...(released.lines.length ? { releasedLinks: released.links } : {}) }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimDeleteSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadClaimSnapshot(em, result.claimId, scope)
    if (snapshot && result.releasedLinks) snapshot.releasedLinks = result.releasedLinks
    return snapshot
  },
  buildLog: async ({ result, snapshots }) => buildClaimLog('warranty_claims.audit.claim.delete', 'Delete claim', result.claimId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    if (!after) return throwClaimUndoConflict()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    let relinked: WarrantyClaimLine[] = []
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
      },
      async () => {
        if (after.releasedLinks) relinked = (await changeRecoveryLinks(em, claim, { restore: after.releasedLinks })).lines
      },
    ], { transaction: true, label: 'warranty_claims.claim.delete.undo' })
    await Promise.all(relinked.map((line) => emitLineUndoCrud(ctx, 'updated', line)))
    await emitClaimUndoCrud(ctx, 'created', claim)
    const restoredLines = await findWithDecryption(
      em,
      WarrantyClaimLine,
      { claim: claim.id, tenantId: before.tenantId, organizationId: before.organizationId, deletedAt: null },
      {},
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    await Promise.all(restoredLines.map((line) => emitLineCrud(ctx, 'created', line)))
  },
}

const submitClaimCommand: CommandHandler<SubmitClaimInput, { claimId: string }> = {
  id: 'warranty_claims.claim.submit',
  async execute(rawInput, ctx) {
    const input = parseCommandInput(submitClaimSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim = await requireScopedClaim(em, input.id, scope)
    const version = toIso(claim.updatedAt)
    const fromStatus = 'draft'
    let lines: WarrantyClaimLine[] = []
    let autoApproved = false
    let effectiveSettings: WarrantyClaimEffectiveSettings | null = null
    await withAtomicFlush(em, [
      async () => {
        claim = await lockObservedClaim(em, ctx, scope, input.id, version)
        if (input.updatedAt && toIso(input.updatedAt) !== version) claimConflict(claim, toIso(input.updatedAt))
        assertTransition(claim.status, 'submitted')
        lines = await lockClaimLines(em, claim.id, scope)
        effectiveSettings = await resolveEffectiveWarrantyClaimSettings(em, scope)
        const submittedAt = new Date()
        claim.status = 'submitted'
        claim.submittedAt = submittedAt
        claim.slaDueAt = addBusinessMillis(submittedAt, effectiveSettings.slaHours * 60 * 60 * 1000, effectiveSettings.businessHours)
        claim.slaAtRiskNotifiedAt = null
        claim.slaBreachedNotifiedAt = null
        claim.updatedAt = submittedAt
        appendClaimEvent(em, claim, 'status_changed', {
          visibility: 'customer',
          payload: { from: fromStatus, to: 'submitted', ...(input.systemNote ? { systemNote: input.systemNote } : {}) },
          actorUserId: input.actorCustomerId ? null : (ctx.auth?.sub ?? null),
          actorCustomerId: input.actorCustomerId ?? null,
        })
      },
      async () => {
        const risk = await evaluateClaimRisk(em, claim, lines)
        const settings = effectiveSettings ?? await resolveEffectiveWarrantyClaimSettings(em, scope)
        const evaluator = ctx.container.resolve<WarrantyAdjudicationEvaluator>('warrantyAdjudicationEvaluator')
        const { decision } = await evaluator.evaluate({
          claim,
          lines,
          settings,
          risk,
          container: ctx.container,
          em,
          scope,
          now: claim.submittedAt ?? new Date(),
        })
        if (decision === 'auto_approve') {
          claim.status = 'approved'
          claim.updatedAt = new Date()
          autoApproved = true
          appendClaimEvent(em, claim, 'status_changed', {
            visibility: 'customer',
            payload: { from: 'submitted', to: 'approved' },
            actorUserId: null,
          })
          appendClaimEvent(em, claim, 'system', {
            visibility: 'internal',
            payload: {
              action: 'auto_approved',
              maxAmount: settings.autoApproveMaxAmount,
              currencyCode: settings.autoApproveCurrencyCode,
            },
            actorUserId: null,
          })
        }
      },
    ], { transaction: true, label: 'warranty_claims.claim.submit' })
    await emitClaimCrud(ctx, 'updated', claim)
    const payload = claimEventPayload(claim)
    await emitWarrantyClaimsEvent('warranty_claims.claim.submitted', payload, claimPersistentEmitOptions(claim))
    await emitClaimStatusChanged(ctx, claim, autoApproved ? 'submitted' : fromStatus, autoApproved ? 'approved' : 'submitted')
    return { claimId: claim.id }
  },
}

const transitionClaimCommand: CommandHandler<TransitionClaimInput, { claimId: string }> = {
  id: 'warranty_claims.claim.transition',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(transitionClaimInputSchema, rawInput)
    const scope = resolveScope(ctx, {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(transitionClaimInputSchema, rawInput)
    if (input.toStatus === 'submitted') {
      return submitClaimCommand.execute({ id: input.id, actorCustomerId: input.actorCustomerId, systemNote: input.systemNote }, ctx)
    }
    const scope = resolveScope(ctx, {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let activeClaim = await requireScopedClaim(em, input.id, scope)
    const version = toIso(activeClaim.updatedAt)
    const isAutoReceive = input.toStatus === 'received' && input.systemNote === AUTO_RECEIVED_SYSTEM_NOTE
    const expectedNormalizedTracking = normalizeReturnTrackingNumber(input.expectedReturnTrackingNumber)
    if (isAutoReceive && !expectedNormalizedTracking) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidTransition' })
    }
    let fromStatus!: WarrantyClaimStatus
    await withAtomicFlush(em, [
      async () => {
        activeClaim = await lockObservedClaim(em, ctx, scope, input.id, version)
        fromStatus = activeClaim.status
        assertTransition(fromStatus, input.toStatus)
        if ((input.toStatus === 'cancelled' && !preReceivedStatuses.has(fromStatus))
          || (input.toStatus === 'rejected' && !input.rejectionReasonCode)) {
          throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidTransition' })
        }
        if (input.toStatus === 'resolved') assertCanResolve(await lockClaimLines(em, activeClaim.id, scope))
        if (isAutoReceive) {
          if (activeClaim.status !== 'awaiting_return') {
            throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidTransition' })
          }
          const lockedTracking = normalizeReturnTrackingNumber(activeClaim.returnTrackingNumber)
          if (!lockedTracking || lockedTracking !== expectedNormalizedTracking) {
            throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidTransition' })
          }
          await em.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
            buildReturnTrackingLockKey(scope, lockedTracking),
          ])
          const competing = await em
            .getKysely<ReturnTrackingDb>()
            .selectFrom('warranty_claims')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .where('organization_id', '=', scope.organizationId)
            .where('deleted_at', 'is', null)
            .where('id', '!=', activeClaim.id)
            .where('status', 'in', [...COMPETING_RETURN_CLAIM_STATUSES])
            .where('return_tracking_number', 'is not', null)
            .where(buildNormalizedTrackingMatchSql('return_tracking_number', lockedTracking))
            .limit(1)
            .executeTakeFirst()
          if (competing) {
            throw new CrudHttpError(409, {
              error: 'warranty_claims.errors.invalidTransition',
              code: RETURN_TRACKING_AMBIGUOUS_ERROR_CODE,
            })
          }
        }
        const effectiveSettings = await resolveEffectiveWarrantyClaimSettings(em, scope)
        const now = new Date()
        activeClaim.status = input.toStatus
        if (input.toStatus === 'rejected') activeClaim.rejectionReasonCode = input.rejectionReasonCode ?? null
        if (input.toStatus === 'resolved') {
          activeClaim.resolvedAt = now
          if (hasOwn(input, 'resolutionSummary')) activeClaim.resolutionSummary = input.resolutionSummary ?? null
        }
        if (input.toStatus === 'closed') activeClaim.closedAt = now
        else if (fromStatus === 'closed') {
          activeClaim.closedAt = null
          activeClaim.resolvedAt = null
        }
        applySlaResume(em, activeClaim, fromStatus, input.toStatus, now, effectiveSettings)
        applySlaPause(em, activeClaim, fromStatus, input.toStatus, now, effectiveSettings)
        activeClaim.awaitingStaffReply = false
        activeClaim.updatedAt = now
        appendClaimEvent(em, activeClaim, 'status_changed', {
          visibility: 'customer',
          payload: {
            from: fromStatus,
            to: input.toStatus,
            ...(input.systemNote ? { systemNote: input.systemNote } : {}),
          },
          actorUserId: input.actorCustomerId ? null : (ctx.auth?.sub ?? null),
          actorCustomerId: input.actorCustomerId ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.transition' })
    await emitClaimCrud(ctx, 'updated', activeClaim)
    await emitClaimStatusChanged(ctx, activeClaim, fromStatus, input.toStatus)
    return { claimId: activeClaim.id }
  },
  captureAfter: async (_rawInput, result, ctx) => {
    const scope = resolveScope(ctx, {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ input, result, snapshots }) => ({
    ...await buildClaimLog('warranty_claims.audit.claim.transition', 'Change claim status', result.claimId, snapshots),
    ...(input.toStatus === 'submitted' ? { replayable: false } : {}),
  }),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    // Issued submission notifications and adjudication cannot be reversed by a
    // status snapshot. Also refuse old transition logs that have an undo token.
    if (!after || (before.status === 'draft' && after.status !== 'cancelled')) return throwClaimUndoConflict()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: { action: 'undo_status_transition' },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.transition.undo' })
    await emitClaimUndoCrud(ctx, 'updated', claim)
  },
}

const assignClaimCommand: CommandHandler<AssignClaimInput, { claimId: string }> = {
  id: 'warranty_claims.claim.assign',
  async execute(rawInput, ctx) {
    const input = parseCommandInput(assignClaimInputSchema, rawInput)
    const scope = resolveScope(ctx, {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const claim = await requireScopedClaim(em, input.id, scope)
    await enforceWarrantyClaimOptimisticLock(ctx, claim)
    await validateAssigneeUser(ctx, scope, input.assigneeUserId ?? null)
    await withAtomicFlush(em, [
      () => {
        applyClaimAssignment(em, claim, input.assigneeUserId ?? null, ctx.auth?.sub ?? null, new Date())
      },
    ], { transaction: true, label: 'warranty_claims.claim.assign' })
    await emitClaimCrud(ctx, 'updated', claim)
    await emitWarrantyClaimsEvent('warranty_claims.claim.assigned', {
      ...claimEventPayload(claim),
      assigneeUserId: claim.assigneeUserId,
    }, claimPersistentEmitOptions(claim))
    return { claimId: claim.id }
  },
}

const setReturnLabelCommand: CommandHandler<ClaimSetReturnLabelInput, ClaimSetReturnLabelResult> = {
  id: 'warranty_claims.claim.set_return_label',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  redo: ({ input, ctx }) => setReturnLabelCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimSetReturnLabelSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimSetReturnLabelSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim = await requireScopedClaim(em, input.id, scope)

    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        let operation: WarrantyClaimReturnLabelOperation | null = null
        if (input.operationId) {
          operation = await findOneWithDecryption(
            em,
            WarrantyClaimReturnLabelOperation,
            {
              id: input.operationId,
              claimId: claim.id,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
            },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (
            !operation
            || !input.operationLeaseToken
            || operation.leaseToken !== input.operationLeaseToken
            || (operation.status !== 'reserved' && operation.status !== 'reconciling')
          ) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(409, {
              error: translate(
                'warranty_claims.errors.returnLabelInProgress',
                'A return label operation is already in progress for this claim.',
              ),
              code: 'warranty_claims.errors.returnLabelInProgress',
            })
          }
          if (claim.status !== 'approved' && claim.status !== 'awaiting_return') {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(409, {
              error: translate(
                'warranty_claims.errors.returnLabelReconciling',
                'A previous return label attempt requires reconciliation before creating another label.',
              ),
              code: 'warranty_claims.errors.returnLabelReconciling',
              operationId: operation.id,
            })
          }
          if (
            operation.expectedUpdatedAt
            && claim.updatedAt
            && claim.updatedAt.getTime() !== operation.expectedUpdatedAt.getTime()
          ) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(409, {
              error: translate(
                'warranty_claims.errors.returnLabelReconciling',
                'A previous return label attempt requires reconciliation before creating another label.',
              ),
              code: 'warranty_claims.errors.returnLabelReconciling',
              operationId: operation.id,
            })
          }
        }
        await enforceWarrantyClaimOptimisticLock(
          ctx,
          claim,
          WARRANTY_CLAIM_RESOURCE_KIND,
          input.updatedAt ?? operation?.expectedUpdatedAt ?? undefined,
        )
        if (operation) {
          const now = new Date()
          operation.status = 'completed'
          operation.labelUrl = input.labelUrl ?? operation.labelUrl ?? null
          operation.trackingNumber = input.trackingNumber ?? operation.trackingNumber ?? null
          operation.carrier = input.carrier ?? operation.carrier ?? null
          if (input.externalLabelId !== undefined) {
            operation.externalLabelId = input.externalLabelId
          }
          operation.leaseToken = null
          operation.leaseExpiresAt = null
          operation.lastErrorCode = null
          operation.completedAt = now
          operation.updatedAt = now
        } else {
          // Manual entry: never race an in-flight provider lease; supersede stale/reconciling ops atomically.
          const activeOp = await findOneWithDecryption(
            em,
            WarrantyClaimReturnLabelOperation,
            {
              claimId: claim.id,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
              status: { $in: ['reserved', 'reconciling'] },
            },
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            scope,
          )
          if (activeOp) {
            const now = new Date()
            const leaseLive = Boolean(
              activeOp.leaseToken
              && activeOp.leaseExpiresAt
              && activeOp.leaseExpiresAt.getTime() > now.getTime(),
            )
            if (leaseLive) {
              const { translate } = await resolveTranslations()
              throw new CrudHttpError(409, {
                error: translate(
                  'warranty_claims.errors.returnLabelInProgress',
                  'A return label operation is already in progress for this claim.',
                ),
                code: 'warranty_claims.errors.returnLabelInProgress',
              })
            }
            activeOp.status = 'superseded'
            activeOp.lastErrorCode = 'superseded_by_manual'
            activeOp.leaseToken = null
            activeOp.leaseExpiresAt = null
            activeOp.updatedAt = now
          }
        }
      },
      () => {
        if (input.labelUrl !== undefined) claim.returnLabelUrl = input.labelUrl
        if (input.trackingNumber !== undefined) claim.returnTrackingNumber = input.trackingNumber
        if (input.carrier !== undefined) claim.returnCarrier = input.carrier
        claim.updatedAt = new Date()
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: {
            action: 'return_label_created',
            carrier: claim.returnCarrier ?? null,
            trackingNumber: claim.returnTrackingNumber ?? null,
            ...(input.operationId ? { operationId: input.operationId } : {}),
          },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.set_return_label' })

    await emitClaimCrud(ctx, 'updated', claim)
    await emitWarrantyClaimsEvent('warranty_claims.claim.return_label_created', {
      id: claim.id,
      claimId: claim.id,
      carrier: claim.returnCarrier ?? null,
      trackingNumber: claim.returnTrackingNumber ?? null,
      scope,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }, claimPersistentEmitOptions(claim))

    return {
      claimId: claim.id,
      labelUrl: claim.returnLabelUrl ?? null,
      trackingNumber: claim.returnTrackingNumber ?? null,
      carrier: claim.returnCarrier ?? null,
    }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimSetReturnLabelSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildClaimLog('warranty_claims.audit.claim.set_return_label', 'Set return label', result.claimId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    // Completed provider operation records remain immutable as historical audit evidence:
    // undoing local claim fields does not void an externally created carrier label.
    const payload = extractUndoPayload<ClaimUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    if (!after) return throwClaimUndoConflict()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: { action: 'undo_return_label' },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.set_return_label.undo' })
    await emitClaimUndoCrud(ctx, 'updated', claim)
  },
}

const escalateClaimCommand: CommandHandler<EscalateClaimInput, EscalateClaimResult> = {
  id: 'warranty_claims.claim.escalate',
  async execute(rawInput, ctx) {
    const input = parseCommandInput(escalateClaimInputSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    if (input.reassignToUserId) {
      await validateAssigneeUser(ctx, scope, input.reassignToUserId)
    }

    let claim: WarrantyClaim | null = null
    let escalated = false
    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE })
        if ((claim.escalationLevel ?? 0) >= input.toLevel) return

        const now = new Date()
        claim.escalationLevel = input.toLevel
        claim.escalatedAt = now
        claim.updatedAt = now
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: {
            action: 'sla_escalated',
            level: input.toLevel,
            reassignToUserId: input.reassignToUserId ?? null,
          },
          actorUserId: ctx.auth?.sub ?? null,
        })
        if (input.reassignToUserId) {
          applyClaimAssignment(em, claim, input.reassignToUserId, ctx.auth?.sub ?? null, now)
        }
        escalated = true
      },
    ], { transaction: true, label: 'warranty_claims.claim.escalate' })

    const escalatedClaim = claim as WarrantyClaim | null
    if (!escalatedClaim) {
      throw new CrudHttpError(404, { error: 'warranty_claims.errors.notFound' })
    }
    if (!escalated) {
      return { claimId: escalatedClaim.id, escalationLevel: escalatedClaim.escalationLevel ?? 0, escalated: false }
    }

    await emitClaimCrud(ctx, 'updated', escalatedClaim)
    if (input.reassignToUserId) {
      await emitWarrantyClaimsEvent('warranty_claims.claim.assigned', {
        ...claimEventPayload(escalatedClaim),
        assigneeUserId: escalatedClaim.assigneeUserId ?? null,
      }, claimPersistentEmitOptions(escalatedClaim))
    }
    await emitWarrantyClaimsEvent('warranty_claims.claim.escalated', {
      ...claimEventPayload(escalatedClaim),
      level: escalatedClaim.escalationLevel,
      escalationLevel: escalatedClaim.escalationLevel,
      reassignToUserId: input.reassignToUserId ?? null,
    }, claimPersistentEmitOptions(escalatedClaim))

    return { claimId: escalatedClaim.id, escalationLevel: escalatedClaim.escalationLevel, escalated: true }
  },
}

const commentClaimCommand: CommandHandler<CommentClaimInput, { claimId: string }> = {
  id: 'warranty_claims.claim.comment',
  async execute(rawInput, ctx) {
    const input = parseCommandInput(commentClaimInputSchema, rawInput)
    const scope = resolveScope(ctx, {})
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim = await requireScopedClaim(em, input.claimId, scope)
    const version = toIso(claim.updatedAt)
    let autoResumed = false
    await withAtomicFlush(em, [
      async () => {
        claim = await lockObservedClaim(em, ctx, scope, input.claimId, version)
        const fromStatus = claim.status
        appendClaimEvent(em, claim, 'comment', {
          visibility: input.visibility,
          body: input.body,
          actorUserId: input.actorCustomerId ? null : (ctx.auth?.sub ?? null),
          actorCustomerId: input.actorCustomerId ?? null,
        })
        claim.awaitingStaffReply = Boolean(input.actorCustomerId)
        claim.updatedAt = new Date()
        if (input.actorCustomerId && fromStatus === 'info_requested') {
          const now = new Date()
          const effectiveSettings = await resolveEffectiveWarrantyClaimSettings(em, scope)
          claim.status = 'in_review'
          applySlaResume(em, claim, fromStatus, 'in_review', now, effectiveSettings)
          claim.updatedAt = now
          autoResumed = true
          appendClaimEvent(em, claim, 'status_changed', {
            visibility: 'customer',
            payload: { from: fromStatus, to: 'in_review' },
            actorUserId: null,
          })
        }
      },
    ], { transaction: true, label: 'warranty_claims.claim.comment' })
    if (input.visibility === 'customer') {
      await emitCustomerVisibleCommentAdded(ctx, claim, input)
    }
    await emitClaimCrud(ctx, 'updated', claim)
    if (autoResumed) {
      await emitClaimStatusChanged(ctx, claim, 'info_requested', 'in_review')
    }
    return { claimId: claim.id }
  },
}

// Internal subscriber option. The public recovery endpoint retains its strict
// manual input schema and can still recover eligible lines independently.
const recoveryCommandSchema = vendorRecoveryInputSchema.extend({ automatic: z.literal(true).optional() })

const createVendorRecoveryCommand: CommandHandler<VendorRecoveryInput & { automatic?: true }, { claimId: string }> = {
  id: 'warranty_claims.claim.create_vendor_recovery',
  async execute(rawInput, ctx) {
    const input = parseCommandInput(recoveryCommandSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const sourceClaim = await requireScopedClaim(em, input.claimId, scope)
    await enforceWarrantyClaimOptimisticLock(ctx, sourceClaim)
    const preflightLines = await findWithDecryption(
      em,
      WarrantyClaimLine,
      {
        id: { $in: input.lineIds },
        claim: sourceClaim.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
      },
      {},
      scope,
    )
    assertVendorRecoveryLines(preflightLines, input.lineIds)
    const numberGenerator = resolveClaimNumberGenerator(ctx, em)
    const generated = await numberGenerator.generate({
      claimType: 'vendor_recovery',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    let recoveryClaim!: WarrantyClaim
    let copiedLines: WarrantyClaimLine[] = []
    let updatedSourceLines: WarrantyClaimLine[] = []

    await em.transactional(async (tx) => {
      const lockedSource = await requireScopedClaim(tx, sourceClaim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
      await enforceWarrantyClaimOptimisticLock(ctx, lockedSource)
      if (input.automatic && !canAutomaticallyRecoverWarranty(lockedSource)) {
        throw new CrudHttpError(400, { error: 'warranty_claims.errors.vendorRecoveryNeedsResolvedLines' })
      }
      const lockedLines = await findWithDecryption(
        tx,
        WarrantyClaimLine,
        {
          id: { $in: input.lineIds },
          claim: lockedSource.id,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          deletedAt: null,
        },
        { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
        scope,
      )
      assertVendorRecoveryLines(lockedLines, input.lineIds)
      updatedSourceLines = lockedLines
      recoveryClaim = tx.create(WarrantyClaim, {
        id: randomUUID(),
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        claimNumber: generated.number,
        claimType: 'vendor_recovery',
        status: 'draft',
        channel: 'staff',
        priority: lockedSource.priority,
        customerId: lockedSource.customerId ?? null,
        customerName: lockedSource.customerName ?? null,
        vendorName: input.vendorName,
        vendorRef: input.vendorRef ?? null,
        sourceClaimId: lockedSource.id,
        advanceReplacement: false,
        currencyCode: lockedSource.currencyCode ?? null,
        totalClaimedAmount: '0',
        totalApprovedAmount: '0',
        totalRecoveredAmount: '0',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      tx.persist(recoveryClaim)
      const lineOrder = new Map(input.lineIds.map((id, index) => [id, index]))
      copiedLines = [...lockedLines]
        .sort((left, right) => (lineOrder.get(left.id) ?? 0) - (lineOrder.get(right.id) ?? 0))
        .map((sourceLine, index) => {
          const copiedLine = tx.create(WarrantyClaimLine, {
            id: randomUUID(),
            claim: recoveryClaim,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            lineNo: index + 1,
            productId: sourceLine.productId ?? null,
            variantId: sourceLine.variantId ?? null,
            sku: sourceLine.sku ?? null,
            productName: sourceLine.productName ?? null,
            orderLineId: sourceLine.orderLineId ?? null,
            serialNumber: sourceLine.serialNumber ?? null,
            lotNumber: sourceLine.lotNumber ?? null,
            purchaseDate: sourceLine.purchaseDate ?? null,
            warrantyMonths: sourceLine.warrantyMonths ?? null,
            warrantyExpiresAt: sourceLine.warrantyExpiresAt ?? null,
            warrantyStatus: sourceLine.warrantyStatus,
            faultCode: sourceLine.faultCode ?? null,
            faultDescription: sourceLine.faultDescription ?? null,
            qtyClaimed: sourceLine.qtyApproved ?? sourceLine.qtyClaimed,
            qtyApproved: sourceLine.qtyApproved ?? null,
            conditionOnReceipt: sourceLine.conditionOnReceipt ?? null,
            inspectionNotes: sourceLine.inspectionNotes ?? null,
            disposition: sourceLine.disposition ?? null,
            lineStatus: 'pending',
            creditAmount: sourceLine.creditAmount ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          sourceLine.vendorClaimLineId = copiedLine.id
          sourceLine.updatedAt = new Date()
          tx.persist(copiedLine)
          return copiedLine
        })
      const totals = computeHeaderRollups(copiedLines, { claimType: recoveryClaim.claimType })
      recoveryClaim.totalClaimedAmount = totals.totalClaimedAmountExact
      recoveryClaim.totalApprovedAmount = totals.totalApprovedAmountExact
      appendClaimEvent(tx, lockedSource, 'system', {
        visibility: 'internal',
        payload: { action: 'vendor_recovery_created', recoveryClaimId: recoveryClaim.id },
        actorUserId: ctx.auth?.sub ?? null,
      })
      appendClaimEvent(tx, recoveryClaim, 'system', {
        visibility: 'internal',
        payload: { action: 'created_from_source_claim', sourceClaimId: lockedSource.id },
        actorUserId: ctx.auth?.sub ?? null,
      })
      await tx.flush()
    })

    await emitClaimCrud(ctx, 'created', recoveryClaim)
    await Promise.all(copiedLines.map((line) => emitLineCrud(ctx, 'created', line)))
    await Promise.all(updatedSourceLines.map((line) => emitLineCrud(ctx, 'updated', line)))
    await Promise.all(input.lineIds.map((sourceLineId) => invalidateCrudCache(
      ctx.container,
      'warranty_claims.claim_line',
      { id: sourceLineId, organizationId: sourceClaim.organizationId, tenantId: sourceClaim.tenantId },
      ctx.auth?.tenantId ?? null,
      'warranty_claims.vendor_recovery.source_lines',
    )))
    return { claimId: recoveryClaim.id }
  },
}

const salesReturnBridgeLogger = createLogger('warranty_claims')

const SALES_RETURN_ELIGIBLE_CLAIM_STATUSES = new Set<WarrantyClaimStatus>(['approved', 'awaiting_return', 'received', 'inspecting'])
const SALES_RETURN_ELIGIBLE_LINE_STATUSES = new Set<WarrantyClaimLineStatus>(['approved', 'received', 'inspected', 'resolved'])

type ClaimSalesReturnUndoPayload = ClaimUndoPayload & {
  salesReturn?: { id: string; orderId: string; updatedAt: string | null } | null
}

type ClaimCreateSalesReturnResult = {
  claimId: string
  salesReturnId: string
  salesReturnUpdatedAt: string | null
  skippedLineIds: string[]
}

function scrubbedDispatchContext(ctx: CommandRuntimeContext): CommandRuntimeContext {
  return { ...ctx, request: undefined }
}

// Sales runs in a separate transaction. Capture values (not ORM references),
// including skipped rows that may become eligible while Sales is working.
function salesInputs(claim: WarrantyClaim, lines: readonly WarrantyClaimLine[]) {
  const rows = [...lines].sort((a, b) => a.id.localeCompare(b.id)).map((line) => [
    line.id, toIso(line.updatedAt), line.orderLineId, line.lineStatus, line.disposition,
    line.qtyClaimed, line.qtyApproved, line.qtyReceived, line.creditAmount, line.restockingFee, line.coreCreditAmount,
  ])
  return {
    version: toIso(claim.updatedAt),
    signature: JSON.stringify([claim.claimType, claim.status, claim.orderId, claim.currencyCode, rows]),
  }
}

async function lockSalesInputs(
  tx: EntityManager, ctx: CommandRuntimeContext, scope: WarrantyClaimScope, id: string, expected: ReturnType<typeof salesInputs>,
): Promise<WarrantyClaim> {
  const locked = await lockObservedClaim(tx, ctx, scope, id, expected.version)
  const lines = await lockClaimLines(tx, id, scope)
  if (salesInputs(locked, lines).signature !== expected.signature) claimConflict(locked, expected.version)
  return locked
}

function isSalesQuantityRejection(err: unknown): boolean {
  if (!(err instanceof CrudHttpError) || err.status !== 400) return false
  const body = err.body as { error?: unknown } | null
  const message = typeof body?.error === 'string' ? body.error : ''
  return message.includes('quantityExceedsShipped') || message.includes('Cannot return more than the shipped quantity')
}

async function dispatchSalesReturnDelete(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  salesReturnId: string,
  orderId: string,
): Promise<void> {
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  await commandBus.execute(
    'sales.returns.delete',
    {
      input: { id: salesReturnId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      ctx: scrubbedDispatchContext(ctx),
    },
  )
}

const createSalesReturnCommand: CommandHandler<ClaimCreateSalesReturnInput, ClaimCreateSalesReturnResult> = {
  id: 'warranty_claims.claim.create_sales_return',
  isUndoable: true,
  replayAuthorization: {
    selfUndoFeatures: ['warranty_claims.claim.manage', 'sales.returns.create'],
    undoFeatures: ['warranty_claims.claim.manage', 'sales.returns.manage'],
    redoFeatures: ['warranty_claims.claim.manage', 'sales.returns.create'],
  },
  redo: ({ input, ctx }) => createSalesReturnCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimCreateSalesReturnSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimCreateSalesReturnSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const claim = await requireScopedClaim(em, input.id, scope)
    await enforceWarrantyClaimOptimisticLock(ctx, claim, WARRANTY_CLAIM_RESOURCE_KIND, input.updatedAt ?? undefined)
    if (!claim.orderId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.salesReturnRequiresOrder' })
    }
    if (!SALES_RETURN_ELIGIBLE_CLAIM_STATUSES.has(claim.status as WarrantyClaimStatus)) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.salesReturnStatusNotEligible' })
    }
    if (claim.salesReturnId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.salesReturnAlreadyLinked' })
    }
    if (!resolveOptionalEntityId('sales', 'sales_return')) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.salesUnavailable' })
    }
    const lines = await findWithDecryption(
      em,
      WarrantyClaimLine,
      { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      {},
      scope,
    )
    const observed = salesInputs(claim, lines)
    const originalOrderId = claim.orderId
    const eligibleLines: Array<{ orderLineId: string; quantity: string }> = []
    const skippedLineIds: string[] = []
    for (const line of lines) {
      const effectiveQty = line.qtyApproved ?? line.qtyClaimed
      const quantityUnits = claimedQuantityUnits(effectiveQty) ?? 0n
      const eligible = Boolean(line.orderLineId)
        && SALES_RETURN_ELIGIBLE_LINE_STATUSES.has(line.lineStatus as WarrantyClaimLineStatus)
        && quantityUnits > 0n
        && quantityUnits % CLAIMED_QUANTITY_SCALE === 0n
      if (eligible && line.orderLineId) {
        eligibleLines.push({ orderLineId: line.orderLineId, quantity: String(effectiveQty) })
      } else {
        skippedLineIds.push(line.id)
      }
    }
    if (eligibleLines.length === 0) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.salesReturnNoEligibleLines' })
    }
    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    let salesReturnId: string
    try {
      const { result: dispatchedResult } = await commandBus.execute<
        { orderId: string; reason?: string; tenantId: string; organizationId: string; lines: Array<{ orderLineId: string; quantity: string }> },
        { returnId: string }
      >(
        'sales.returns.create',
        {
          input: {
            orderId: claim.orderId,
            reason: claim.claimNumber,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            lines: eligibleLines,
          },
          ctx: scrubbedDispatchContext(ctx),
        },
      )
      if (!dispatchedResult?.returnId) {
        throw new CrudHttpError(400, { error: 'warranty_claims.errors.save_failed' })
      }
      salesReturnId = dispatchedResult.returnId
    } catch (err) {
      if (isSalesQuantityRejection(err)) {
        throw new CrudHttpError(400, { error: 'warranty_claims.errors.salesReturnQuantityRejected' })
      }
      throw err
    }
    let salesReturnUpdatedAt: string | null = null
    try {
      const createdReturnRow = await querySalesReferenceRow(ctx, 'sales_returns', scope, salesReturnId, ['id', 'updated_at'])
      salesReturnUpdatedAt = createdReturnRow?.updated_at
        ? new Date(createdReturnRow.updated_at as string | Date).toISOString()
        : null
      await em.transactional(async (tx) => {
        const lockedClaim = await lockSalesInputs(tx, ctx, scope, claim.id, observed)
        if (lockedClaim.salesReturnId) {
          throw new CrudHttpError(409, { error: 'warranty_claims.errors.salesReturnAlreadyLinked' })
        }
        lockedClaim.salesReturnId = salesReturnId
        lockedClaim.updatedAt = new Date()
        appendClaimEvent(tx, lockedClaim, 'system', {
          visibility: 'internal',
          payload: { action: 'sales_return_created', salesReturnId },
          actorUserId: ctx.auth?.sub ?? null,
        })
        claim.salesReturnId = salesReturnId
        claim.updatedAt = lockedClaim.updatedAt
        await tx.flush()
      })
    } catch (err) {
      try {
        await dispatchSalesReturnDelete(ctx, scope, salesReturnId, originalOrderId)
      } catch (compensationErr) {
        salesReturnBridgeLogger.error('warranty_claims.claim.create_sales_return compensation failed — orphaned sales return', {
          err: compensationErr,
          claimId: claim.id,
          salesReturnId,
        })
        const orphanEm = (ctx.container.resolve('em') as EntityManager).fork()
        const orphanClaim = await findOneWithDecryption(
          orphanEm,
          WarrantyClaim,
          { id: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
          {},
          scope,
        )
        if (orphanClaim) {
          try {
            appendClaimEvent(orphanEm, orphanClaim, 'system', {
              visibility: 'internal',
              payload: { action: 'sales_return_orphaned', salesReturnId },
              actorUserId: ctx.auth?.sub ?? null,
            })
            await orphanEm.flush()
          } catch (orphanEventErr) {
            salesReturnBridgeLogger.error('warranty_claims.claim.create_sales_return orphan timeline write failed', {
              err: orphanEventErr,
              claimId: claim.id,
              salesReturnId,
            })
          }
        }
        throw new CrudHttpError(500, { error: 'warranty_claims.errors.save_failed' })
      }
      throw err
    }
    await emitClaimCrud(ctx, 'updated', claim)
    return { claimId: claim.id, salesReturnId, salesReturnUpdatedAt, skippedLineIds }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimCreateSalesReturnSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ result, snapshots }) => {
    const base = await buildClaimLog('warranty_claims.audit.claim.create_sales_return', 'Create sales return', result.claimId, snapshots)
    const after = snapshots.after as { orderId?: string | null } | null | undefined
    const undoPayload: ClaimSalesReturnUndoPayload = {
      ...(base.payload.undo as ClaimUndoPayload),
      salesReturn: {
        id: result.salesReturnId,
        orderId: after?.orderId ?? '',
        updatedAt: result.salesReturnUpdatedAt,
      },
    }
    return { ...base, payload: { undo: undoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimSalesReturnUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    if (!after) return throwClaimUndoConflict()
    await assertUndoSnapshotCurrent(ctx, after)
    const scope: WarrantyClaimScope = { tenantId: before.tenantId, organizationId: before.organizationId }
    const salesReturn = payload?.salesReturn ?? null
    if (salesReturn?.id && salesReturn.orderId) {
      const currentRow = await querySalesReferenceRow(ctx, 'sales_returns', scope, salesReturn.id, ['id', 'updated_at'])
      if (currentRow) {
        const currentUpdatedAt = currentRow.updated_at
          ? new Date(currentRow.updated_at as string | Date).toISOString()
          : null
        if (!salesReturn.updatedAt || (currentUpdatedAt && currentUpdatedAt !== salesReturn.updatedAt)) {
          throw new CrudHttpError(409, { error: 'warranty_claims.errors.salesReturnChangedUndoAborted' })
        }
        await dispatchSalesReturnDelete(ctx, scope, salesReturn.id, salesReturn.orderId)
      }
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: { action: 'undo_sales_return_created' },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.create_sales_return.undo' })
    await emitClaimUndoCrud(ctx, 'updated', claim)
  },
}

const creditMemoBridgeLogger = createLogger('warranty_claims')

const CREDIT_MEMO_ELIGIBLE_CLAIM_STATUSES = new Set<WarrantyClaimStatus>(['received', 'inspecting', 'resolved'])
const CREDIT_MEMO_ELIGIBLE_LINE_STATUSES = new Set<WarrantyClaimLineStatus>(['received', 'inspected', 'resolved'])
const CREDIT_MEMO_ELIGIBLE_DISPOSITIONS = new Set<WarrantyClaimDisposition>(['credit', 'refund'])

type CreditMemoLineInput = {
  orderLineId: string
  quantity: string
  currencyCode: string
  unitPriceNet: string
  unitPriceGross: string
  taxRate: string
  taxAmount: string
  totalNetAmount: string
  totalGrossAmount: string
  metadata: { warrantyClaimLineId: string }
  name?: string
  kind?: SalesOrderLineKind
  serviceId?: string
}

type CreditMemoCreateInput = {
  organizationId: string
  tenantId: string
  orderId: string
  currencyCode: string
  reason: string
  metadata: { warrantyClaimId: string; warrantyClaimNumber: string }
  lines: CreditMemoLineInput[]
  subtotalNetAmount: string
  subtotalGrossAmount: string
  taxTotalAmount: string
  grandTotalNetAmount: string
  grandTotalGrossAmount: string
}

type PreparedCreditMemoLine = {
  input: CreditMemoLineInput
  netAmount: DecimalValue
  grossAmount: DecimalValue
  taxAmount: DecimalValue
}

type ClaimCreditMemoUndoPayload = ClaimUndoPayload & {
  creditMemo?: { id: string; updatedAt: string | null } | null
}

type ClaimCreateCreditMemoResult = {
  claimId: string
  creditMemoId: string
  creditMemoUpdatedAt: string | null
  skippedLineIds: string[]
  grandTotalGrossAmount: string
  currencyCode: string
}

function minimumUnits(left: bigint, right: bigint): bigint {
  return left < right ? left : right
}

function prepareCreditMemoLine(
  claimLine: WarrantyClaimLine,
  claimType: string,
  sourceLine: Record<string, unknown>,
  creditedQuantityUnits: bigint,
  currencyCode: string,
  amountDecimalPlaces: number,
): PreparedCreditMemoLine | null {
  const orderQuantityUnits = claimedQuantityUnits(sourceLine.quantity as string | number | null | undefined)
  const sourceGrossAmount = parseDecimal(sourceLine.total_gross_amount)
  const sourceNetAmount = parseDecimal(sourceLine.total_net_amount)
  const taxRate = parseDecimal(sourceLine.tax_rate)
  if (
    orderQuantityUnits === null
    || orderQuantityUnits <= 0n
    || creditedQuantityUnits > orderQuantityUnits
    || sourceGrossAmount === null
    || sourceNetAmount === null
    || taxRate === null
  ) {
    return null
  }

  const creditedQuantity = formatScaledUnits(creditedQuantityUnits)
  const orderQuantity = formatScaledUnits(orderQuantityUnits)
  let netBasisAmount = sourceNetAmount
  if (compareDecimals(sourceGrossAmount, 0) > 0 && compareDecimals(netBasisAmount, 0) <= 0) {
    netBasisAmount = netAmountFromGross(sourceGrossAmount, taxRate, amountDecimalPlaces)
  }
  const proratedGrossAmount = divideAmount(multiplyDecimals(sourceGrossAmount, creditedQuantity), orderQuantity, amountDecimalPlaces)
  const proratedNetAmount = divideAmount(multiplyDecimals(netBasisAmount, creditedQuantity), orderQuantity, amountDecimalPlaces)
  const grossAmount = roundDecimal(approvedLineAmount(claimLine, claimType, proratedGrossAmount), amountDecimalPlaces)
  let netAmount = decimalsEqual(grossAmount, proratedGrossAmount)
    ? proratedNetAmount
    : netAmountFromGross(grossAmount, taxRate, amountDecimalPlaces)
  if (compareDecimals(grossAmount, 0) > 0 && compareDecimals(netAmount, 0) <= 0) {
    netAmount = netAmountFromGross(grossAmount, taxRate, amountDecimalPlaces)
  }
  const taxAmount = subtractDecimals(grossAmount, netAmount)
  const input: CreditMemoLineInput = {
    orderLineId: claimLine.orderLineId as string,
    quantity: creditedQuantity,
    currencyCode,
    unitPriceNet: formatCreditMemoAmount(divideAmount(netAmount, creditedQuantity, amountDecimalPlaces)),
    unitPriceGross: formatCreditMemoAmount(divideAmount(grossAmount, creditedQuantity, amountDecimalPlaces)),
    taxRate: formatCreditMemoAmount(taxRate),
    taxAmount: formatCreditMemoAmount(taxAmount),
    totalNetAmount: formatCreditMemoAmount(netAmount),
    totalGrossAmount: formatCreditMemoAmount(grossAmount),
    metadata: { warrantyClaimLineId: claimLine.id },
  }
  const name = readString(sourceLine, 'name')
  if (name) input.name = name
  const kind = readSalesOrderLineKind(sourceLine.kind)
  if (kind) input.kind = kind
  const serviceId = readString(sourceLine, 'service_id')
  if (serviceId) input.serviceId = serviceId
  return { input, netAmount, grossAmount, taxAmount }
}

async function dispatchCreditMemoDelete(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  creditMemoId: string,
): Promise<void> {
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  await commandBus.execute(
    'sales.credit_memos.delete',
    {
      input: { id: creditMemoId, organizationId: scope.organizationId, tenantId: scope.tenantId },
      ctx: scrubbedDispatchContext(ctx),
    },
  )
}

const createCreditMemoCommand: CommandHandler<ClaimCreateCreditMemoInput, ClaimCreateCreditMemoResult> = {
  id: 'warranty_claims.claim.create_credit_memo',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage', 'sales.credit_memos.manage'] },
  redo: ({ input, ctx }) => createCreditMemoCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimCreateCreditMemoSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimCreateCreditMemoSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const claim = await requireScopedClaim(em, input.id, scope)
    await enforceWarrantyClaimOptimisticLock(ctx, claim, WARRANTY_CLAIM_RESOURCE_KIND, input.updatedAt ?? undefined)
    if (!claim.orderId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.creditMemoRequiresOrder' })
    }
    if (!CREDIT_MEMO_ELIGIBLE_CLAIM_STATUSES.has(claim.status as WarrantyClaimStatus)) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.creditMemoInvalidStatus' })
    }
    if (claim.creditMemoId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.creditMemoAlreadyLinked' })
    }
    if (!resolveOptionalEntityId('sales', 'sales_credit_memo')) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.creditMemoSalesUnavailable' })
    }

    const sourceOrder = await querySalesReferenceRow(
      ctx,
      'sales_orders',
      scope,
      claim.orderId,
      ['id', 'currency_code'],
    )
    const orderCurrencyCode = sourceOrder ? readString(sourceOrder, 'currency_code') : null
    if (!sourceOrder || !orderCurrencyCode) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.creditMemoRequiresOrder' })
    }

    assertOrderCurrency(claim.currencyCode, orderCurrencyCode)
    const claimLines = await findWithDecryption(
      em,
      WarrantyClaimLine,
      { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      {},
      scope,
    )
    const observed = salesInputs(claim, claimLines)
    const sourceLineRows = await querySalesOrderLineReferences(
      ctx,
      scope,
      Array.from(new Set(claimLines.flatMap((line) => line.orderLineId ? [line.orderLineId] : []))),
      [
        'id',
        'order_id',
        'name',
        'kind',
        'service_id',
        'currency_code',
        'quantity',
        'total_net_amount',
        'total_gross_amount',
        'tax_rate',
      ],
    )
    const sourceLinesById = new Map((sourceLineRows ?? []).map((row) => [readString(row, 'id'), row]))
    const amountDecimalPlaces = await resolveCurrencyAmountDecimalPlaces(ctx.container, {
      code: orderCurrencyCode,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const preparedLines: PreparedCreditMemoLine[] = []
    const skippedLineIds: string[] = []
    for (const claimLine of claimLines) {
      const approvedQuantityUnits = claimedQuantityUnits(claimLine.qtyApproved ?? claimLine.qtyClaimed) ?? 0n
      const receivedQuantityUnits = claimedQuantityUnits(claimLine.qtyReceived) ?? 0n
      const creditedQuantityUnits = minimumUnits(approvedQuantityUnits, receivedQuantityUnits)
      const initiallyEligible = Boolean(claimLine.orderLineId)
        && CREDIT_MEMO_ELIGIBLE_DISPOSITIONS.has(claimLine.disposition as WarrantyClaimDisposition)
        && CREDIT_MEMO_ELIGIBLE_LINE_STATUSES.has(claimLine.lineStatus as WarrantyClaimLineStatus)
        && creditedQuantityUnits > 0n
      if (!initiallyEligible || !claimLine.orderLineId) {
        skippedLineIds.push(claimLine.id)
        continue
      }

      const sourceLine = sourceLinesById.get(claimLine.orderLineId) ?? null
      const sourceCurrencyCode = sourceLine ? readString(sourceLine, 'currency_code') : null
      if (
        !sourceLine
        || sourceLine.order_id !== claim.orderId
        || sourceCurrencyCode !== orderCurrencyCode
      ) {
        skippedLineIds.push(claimLine.id)
        continue
      }
      const preparedLine = prepareCreditMemoLine(
        claimLine,
        claim.claimType,
        sourceLine,
        creditedQuantityUnits,
        orderCurrencyCode,
        amountDecimalPlaces,
      )
      if (!preparedLine) {
        skippedLineIds.push(claimLine.id)
        continue
      }
      preparedLines.push(preparedLine)
    }
    if (preparedLines.length === 0) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.creditMemoNoEligibleLines' })
    }

    const grandTotalNetAmount = formatCreditMemoAmount(sumDecimals(preparedLines.map((line) => line.netAmount)))
    const grandTotalGrossAmount = formatCreditMemoAmount(sumDecimals(preparedLines.map((line) => line.grossAmount)))
    const creditMemoInput: CreditMemoCreateInput = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      orderId: claim.orderId,
      currencyCode: orderCurrencyCode,
      reason: claim.claimNumber,
      metadata: { warrantyClaimId: claim.id, warrantyClaimNumber: claim.claimNumber },
      lines: preparedLines.map((line) => line.input),
      subtotalNetAmount: grandTotalNetAmount,
      subtotalGrossAmount: grandTotalGrossAmount,
      taxTotalAmount: formatCreditMemoAmount(sumDecimals(preparedLines.map((line) => line.taxAmount))),
      grandTotalNetAmount,
      grandTotalGrossAmount,
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    let creditMemoId: string | null = null
    let creditMemoUpdatedAt: string | null = null
    try {
      const { result: dispatchedResult } = await commandBus.execute<CreditMemoCreateInput, { creditMemoId: string }>(
        'sales.credit_memos.create',
        { input: creditMemoInput, ctx: scrubbedDispatchContext(ctx) },
      )
      if (!dispatchedResult?.creditMemoId) {
        throw new CrudHttpError(400, { error: 'warranty_claims.errors.save_failed' })
      }
      creditMemoId = dispatchedResult.creditMemoId
      const createdCreditMemoRow = await querySalesReferenceRow(
        ctx,
        'sales_credit_memos',
        scope,
        creditMemoId,
        ['id', 'updated_at'],
      )
      creditMemoUpdatedAt = createdCreditMemoRow?.updated_at
        ? new Date(createdCreditMemoRow.updated_at as string | Date).toISOString()
        : null
      await em.transactional(async (tx) => {
        const lockedClaim = await lockSalesInputs(tx, ctx, scope, claim.id, observed)
        if (lockedClaim.creditMemoId) {
          throw new CrudHttpError(409, { error: 'warranty_claims.errors.creditMemoAlreadyLinked' })
        }
        lockedClaim.creditMemoId = creditMemoId
        lockedClaim.updatedAt = new Date()
        appendClaimEvent(tx, lockedClaim, 'system', {
          visibility: 'internal',
          payload: { action: 'credit_memo_created', creditMemoId, grandTotalGrossAmount, currencyCode: orderCurrencyCode },
          actorUserId: ctx.auth?.sub ?? null,
        })
        claim.creditMemoId = creditMemoId
        claim.updatedAt = lockedClaim.updatedAt
        await tx.flush()
      })
    } catch (err) {
      if (!creditMemoId) throw err
      try {
        await dispatchCreditMemoDelete(ctx, scope, creditMemoId)
      } catch (compensationErr) {
        creditMemoBridgeLogger.error('warranty_claims.claim.create_credit_memo compensation failed — orphaned credit memo', {
          err: compensationErr,
          claimId: claim.id,
          creditMemoId,
        })
        try {
          const orphanEm = (ctx.container.resolve('em') as EntityManager).fork()
          const orphanClaim = await findOneWithDecryption(
            orphanEm,
            WarrantyClaim,
            { id: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
            {},
            scope,
          )
          if (orphanClaim) {
            appendClaimEvent(orphanEm, orphanClaim, 'system', {
              visibility: 'internal',
              payload: { action: 'credit_memo_orphaned', creditMemoId },
              actorUserId: ctx.auth?.sub ?? null,
            })
            await orphanEm.flush()
          }
        } catch (orphanEventErr) {
          creditMemoBridgeLogger.error('warranty_claims.claim.create_credit_memo orphan timeline write failed', {
            err: orphanEventErr,
            claimId: claim.id,
            creditMemoId,
          })
        }
        throw new CrudHttpError(500, { error: 'warranty_claims.errors.save_failed' })
      }
      throw err
    }

    await emitClaimCrud(ctx, 'updated', claim)
    return {
      claimId: claim.id,
      creditMemoId,
      creditMemoUpdatedAt,
      skippedLineIds,
      grandTotalGrossAmount,
      currencyCode: orderCurrencyCode,
    }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimCreateCreditMemoSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ result, snapshots }) => {
    const base = await buildClaimLog('warranty_claims.audit.claim.create_credit_memo', 'Create credit memo', result.claimId, snapshots)
    const undoPayload: ClaimCreditMemoUndoPayload = {
      ...(base.payload.undo as ClaimUndoPayload),
      creditMemo: { id: result.creditMemoId, updatedAt: result.creditMemoUpdatedAt },
    }
    return { ...base, payload: { undo: undoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimCreditMemoUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    if (!after) return throwClaimUndoConflict()
    await assertUndoSnapshotCurrent(ctx, after)
    const scope: WarrantyClaimScope = { tenantId: before.tenantId, organizationId: before.organizationId }
    const creditMemo = payload?.creditMemo ?? null
    if (creditMemo?.id) {
      const currentRow = await querySalesReferenceRow(ctx, 'sales_credit_memos', scope, creditMemo.id, ['id', 'updated_at'])
      if (currentRow === undefined) {
        throw new CrudHttpError(409, { error: 'warranty_claims.errors.creditMemoChangedUndoAborted' })
      }
      if (currentRow) {
        const currentUpdatedAt = currentRow.updated_at
          ? new Date(currentRow.updated_at as string | Date).toISOString()
          : null
        if (!creditMemo.updatedAt || !currentUpdatedAt || currentUpdatedAt !== creditMemo.updatedAt) {
          throw new CrudHttpError(409, { error: 'warranty_claims.errors.creditMemoChangedUndoAborted' })
        }
        await dispatchCreditMemoDelete(ctx, scope, creditMemo.id)
      } else {
        creditMemoBridgeLogger.info('warranty_claims.claim.create_credit_memo undo found credit memo already absent', {
          claimId: before.id,
          creditMemoId: creditMemo.id,
        })
      }
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: { action: 'undo_credit_memo_created' },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.create_credit_memo.undo' })
    await emitClaimUndoCrud(ctx, 'updated', claim)
  },
}

const replacementOrderBridgeLogger = createLogger('warranty_claims')

const REPLACEMENT_ELIGIBLE_CLAIM_STATUSES = new Set<WarrantyClaimStatus>([
  'approved',
  'awaiting_return',
  'received',
  'inspecting',
  'resolved',
])
const REPLACEMENT_ELIGIBLE_LINE_STATUSES = new Set<WarrantyClaimLineStatus>(['approved', 'received', 'inspected', 'resolved'])
const ADVANCE_REPLACEMENT_CLAIM_STATUSES = new Set<WarrantyClaimStatus>(['approved', 'awaiting_return'])
const SALES_ORDER_LINE_KINDS = new Set(['product', 'service', 'shipping', 'discount', 'adjustment'] as const)

type SalesOrderLineKind = 'product' | 'service' | 'shipping' | 'discount' | 'adjustment'

type ReplacementOrderLineInput = {
  kind: SalesOrderLineKind
  currencyCode: string
  quantity: string
  unitPriceNet: string
  unitPriceGross: string
  productId?: string
  productVariantId?: string
  serviceId?: string
  name?: string
  taxRate?: string
}

type ReplacementOrderCreateInput = {
  organizationId: string
  tenantId: string
  currencyCode: string
  metadata: { warrantyClaimId: string; warrantyClaimNumber: string }
  lines: ReplacementOrderLineInput[]
  customerEntityId?: string
  customerContactId?: string
  billingAddressId?: string
  shippingAddressId?: string
  channelId?: string
}

type ClaimReplacementOrderUndoPayload = ClaimUndoPayload & {
  replacementOrder?: { id: string; updatedAt: string | null } | null
}

type ClaimCreateReplacementOrderResult = {
  claimId: string
  replacementOrderId: string
  replacementOrderUpdatedAt: string | null
  skippedLineIds: string[]
  unavailableServiceLines: Array<{ id: string; lineNo: number }>
  pricing: 'zero' | 'original'
}

function readSalesOrderLineKind(value: unknown): SalesOrderLineKind | null {
  return typeof value === 'string' && SALES_ORDER_LINE_KINDS.has(value as SalesOrderLineKind)
    ? value as SalesOrderLineKind
    : null
}

async function dispatchSalesOrderDelete(
  ctx: CommandRuntimeContext,
  scope: WarrantyClaimScope,
  replacementOrderId: string,
  expectedUpdatedAt?: string,
): Promise<void> {
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  const dispatchContext = scrubbedDispatchContext(ctx)
  if (expectedUpdatedAt) {
    dispatchContext.request = new Request(ctx.request?.url ?? 'http://localhost', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: expectedUpdatedAt },
    })
  }
  await commandBus.execute(
    'sales.orders.delete',
    {
      input: { id: replacementOrderId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      ctx: dispatchContext,
    },
  )
}

const createReplacementOrderCommand: CommandHandler<ClaimCreateReplacementOrderInput, ClaimCreateReplacementOrderResult> = {
  id: 'warranty_claims.claim.create_replacement_order',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage', 'sales.orders.manage'] },
  redo: ({ input, ctx }) => createReplacementOrderCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimCreateReplacementOrderSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadClaimSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimCreateReplacementOrderSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const claim = await requireScopedClaim(em, input.id, scope)
    await enforceWarrantyClaimOptimisticLock(ctx, claim, WARRANTY_CLAIM_RESOURCE_KIND, input.updatedAt ?? undefined)
    if (!claim.orderId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.replacementOrderRequiresOrder' })
    }
    if (!REPLACEMENT_ELIGIBLE_CLAIM_STATUSES.has(claim.status as WarrantyClaimStatus)) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.replacementInvalidStatus' })
    }
    if (claim.replacementOrderId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.replacementAlreadyLinked' })
    }
    if (!resolveOptionalEntityId('sales', 'sales_order')) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.replacementSalesUnavailable' })
    }

    const sourceOrder = await querySalesReferenceRow(
      ctx,
      'sales_orders',
      scope,
      claim.orderId,
      [
        'id',
        'currency_code',
        'customer_entity_id',
        'customer_contact_id',
        'billing_address_id',
        'shipping_address_id',
        'channel_id',
      ],
    )
    const orderCurrencyCode = sourceOrder ? readString(sourceOrder, 'currency_code') : null
    if (!sourceOrder || !orderCurrencyCode) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.replacementOrderRequiresOrder' })
    }

    assertOrderCurrency(claim.currencyCode, orderCurrencyCode)
    const lines = await findWithDecryption(
      em,
      WarrantyClaimLine,
      { claim: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
      {},
      scope,
    )
    const observed = salesInputs(claim, lines)
    const sourceLineRows = await querySalesOrderLineReferences(
      ctx,
      scope,
      Array.from(new Set(lines.flatMap((line) => line.orderLineId ? [line.orderLineId] : []))),
      [
        'id',
        'order_id',
        'product_id',
        'product_variant_id',
        'service_id',
        'name',
        'kind',
        'currency_code',
        'unit_price_net',
        'unit_price_gross',
        'tax_rate',
      ],
    )
    const sourceLinesById = new Map((sourceLineRows ?? []).map((row) => [readString(row, 'id'), row]))
    const liveServiceIds = await queryLiveCatalogServiceIds(
      ctx,
      scope,
      Array.from(new Set((sourceLineRows ?? []).flatMap((row) => {
        const referencedServiceId = readString(row, 'service_id')
        return referencedServiceId ? [referencedServiceId] : []
      }))),
    )
    const replacementLines: ReplacementOrderLineInput[] = []
    const skippedLineIds: string[] = []
    const unavailableServiceLines: Array<{ id: string; lineNo: number }> = []
    for (const line of lines) {
      const effectiveQty = line.qtyApproved ?? line.qtyClaimed
      const quantityUnits = claimedQuantityUnits(effectiveQty) ?? 0n
      const initiallyEligible = line.disposition === 'replace'
        && Boolean(line.orderLineId)
        && REPLACEMENT_ELIGIBLE_LINE_STATUSES.has(line.lineStatus as WarrantyClaimLineStatus)
        && quantityUnits > 0n
        && quantityUnits % CLAIMED_QUANTITY_SCALE === 0n
      if (!initiallyEligible || !line.orderLineId) {
        skippedLineIds.push(line.id)
        continue
      }

      const sourceLine = sourceLinesById.get(line.orderLineId) ?? null
      const productId = sourceLine ? readString(sourceLine, 'product_id') : null
      const productVariantId = sourceLine ? readString(sourceLine, 'product_variant_id') : null
      const serviceId = sourceLine ? readString(sourceLine, 'service_id') : null
      const name = sourceLine ? readString(sourceLine, 'name') : null
      const kind = sourceLine ? readSalesOrderLineKind(sourceLine.kind) : null
      const currencyCode = sourceLine ? readString(sourceLine, 'currency_code') : null
      const unitPriceNet = sourceLine ? readString(sourceLine, 'unit_price_net') : null
      const unitPriceGross = sourceLine ? readString(sourceLine, 'unit_price_gross') : null
      const taxRate = sourceLine ? readString(sourceLine, 'tax_rate') : null
      const originalPricingIncomplete = input.pricing === 'original'
        && (unitPriceNet === null || unitPriceGross === null || taxRate === null)
      if (
        !sourceLine
        || sourceLine.order_id !== claim.orderId
        || (!productId && !productVariantId && !serviceId && !name)
        || !kind
        || currencyCode !== orderCurrencyCode
        || originalPricingIncomplete
      ) {
        skippedLineIds.push(line.id)
        continue
      }
      if (serviceId && !liveServiceIds.has(serviceId)) {
        skippedLineIds.push(line.id)
        unavailableServiceLines.push({ id: line.id, lineNo: line.lineNo })
        continue
      }

      const replacementLine: ReplacementOrderLineInput = {
        kind,
        currencyCode,
        quantity: String(effectiveQty),
        unitPriceNet: input.pricing === 'zero' ? '0' : unitPriceNet as string,
        unitPriceGross: input.pricing === 'zero' ? '0' : unitPriceGross as string,
      }
      if (productId) replacementLine.productId = productId
      if (productVariantId) replacementLine.productVariantId = productVariantId
      if (serviceId) replacementLine.serviceId = serviceId
      if (name) replacementLine.name = name
      if (input.pricing === 'original') replacementLine.taxRate = taxRate as string
      replacementLines.push(replacementLine)
    }
    if (replacementLines.length === 0) {
      throw new CrudHttpError(400, {
        error: unavailableServiceLines.length > 0
          ? 'warranty_claims.errors.replacementServicesUnavailable'
          : 'warranty_claims.errors.replacementNoEligibleLines',
      })
    }

    const orderInput: ReplacementOrderCreateInput = {
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      currencyCode: orderCurrencyCode,
      metadata: { warrantyClaimId: claim.id, warrantyClaimNumber: claim.claimNumber },
      lines: replacementLines,
    }
    const customerEntityId = readString(sourceOrder, 'customer_entity_id')
    const customerContactId = readString(sourceOrder, 'customer_contact_id')
    const billingAddressId = readString(sourceOrder, 'billing_address_id')
    const shippingAddressId = readString(sourceOrder, 'shipping_address_id')
    const channelId = readString(sourceOrder, 'channel_id')
    if (customerEntityId) orderInput.customerEntityId = customerEntityId
    if (customerContactId) orderInput.customerContactId = customerContactId
    if (billingAddressId) orderInput.billingAddressId = billingAddressId
    if (shippingAddressId) orderInput.shippingAddressId = shippingAddressId
    if (channelId) orderInput.channelId = channelId

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { result: dispatchedResult } = await commandBus.execute<ReplacementOrderCreateInput, { orderId: string }>(
      'sales.orders.create',
      { input: orderInput, ctx: scrubbedDispatchContext(ctx) },
    )
    if (!dispatchedResult?.orderId) {
      throw new CrudHttpError(400, { error: 'warranty_claims.errors.save_failed' })
    }
    const replacementOrderId = dispatchedResult.orderId
    let replacementOrderUpdatedAt: string | null = null
    try {
      const createdOrderRow = await querySalesReferenceRow(ctx, 'sales_orders', scope, replacementOrderId, ['id', 'updated_at'])
      replacementOrderUpdatedAt = createdOrderRow?.updated_at
        ? new Date(createdOrderRow.updated_at as string | Date).toISOString()
        : null
      await em.transactional(async (tx) => {
        const lockedClaim = await lockSalesInputs(tx, ctx, scope, claim.id, observed)
        if (lockedClaim.replacementOrderId) {
          throw new CrudHttpError(409, { error: 'warranty_claims.errors.replacementAlreadyLinked' })
        }
        lockedClaim.replacementOrderId = replacementOrderId
        if (ADVANCE_REPLACEMENT_CLAIM_STATUSES.has(lockedClaim.status as WarrantyClaimStatus)) {
          lockedClaim.advanceReplacement = true
        }
        lockedClaim.updatedAt = new Date()
        appendClaimEvent(tx, lockedClaim, 'system', {
          visibility: 'internal',
          payload: { action: 'replacement_order_created', replacementOrderId, pricing: input.pricing },
          actorUserId: ctx.auth?.sub ?? null,
        })
        claim.replacementOrderId = replacementOrderId
        claim.advanceReplacement = lockedClaim.advanceReplacement
        claim.updatedAt = lockedClaim.updatedAt
        await tx.flush()
      })
    } catch (err) {
      try {
        await dispatchSalesOrderDelete(ctx, scope, replacementOrderId)
      } catch (compensationErr) {
        replacementOrderBridgeLogger.error('warranty_claims.claim.create_replacement_order compensation failed — orphaned sales order', {
          err: compensationErr,
          claimId: claim.id,
          replacementOrderId,
        })
        try {
          const orphanEm = (ctx.container.resolve('em') as EntityManager).fork()
          const orphanClaim = await findOneWithDecryption(
            orphanEm,
            WarrantyClaim,
            { id: claim.id, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
            {},
            scope,
          )
          if (orphanClaim) {
            appendClaimEvent(orphanEm, orphanClaim, 'system', {
              visibility: 'internal',
              payload: { action: 'replacement_order_orphaned', replacementOrderId },
              actorUserId: ctx.auth?.sub ?? null,
            })
            await orphanEm.flush()
          }
        } catch (orphanEventErr) {
          replacementOrderBridgeLogger.error('warranty_claims.claim.create_replacement_order orphan timeline write failed', {
            err: orphanEventErr,
            claimId: claim.id,
            replacementOrderId,
          })
        }
        throw new CrudHttpError(500, { error: 'warranty_claims.errors.save_failed' })
      }
      throw err
    }

    await emitClaimCrud(ctx, 'updated', claim)
    return {
      claimId: claim.id,
      replacementOrderId,
      replacementOrderUpdatedAt,
      skippedLineIds,
      unavailableServiceLines,
      pricing: input.pricing,
    }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimCreateReplacementOrderSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadClaimSnapshot(em, result.claimId, scope)
  },
  buildLog: async ({ result, snapshots }) => {
    const base = await buildClaimLog('warranty_claims.audit.claim.create_replacement_order', 'Create replacement order', result.claimId, snapshots)
    const undoPayload: ClaimReplacementOrderUndoPayload = {
      ...(base.payload.undo as ClaimUndoPayload),
      replacementOrder: {
        id: result.replacementOrderId,
        updatedAt: result.replacementOrderUpdatedAt,
      },
    }
    return { ...base, payload: { undo: undoPayload } }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<ClaimReplacementOrderUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const after = payload?.after
    if (!after) return throwClaimUndoConflict()
    await assertUndoSnapshotCurrent(ctx, after)
    const scope: WarrantyClaimScope = { tenantId: before.tenantId, organizationId: before.organizationId }
    const replacementOrder = payload?.replacementOrder ?? null
    if (replacementOrder?.id) {
      const currentRow = await querySalesReferenceRow(ctx, 'sales_orders', scope, replacementOrder.id, ['id', 'updated_at'])
      if (currentRow === undefined) {
        throw new CrudHttpError(409, { error: 'warranty_claims.errors.replacementOrderChangedUndoAborted' })
      }
      if (currentRow) {
        const currentUpdatedAt = currentRow.updated_at
          ? new Date(currentRow.updated_at as string | Date).toISOString()
          : null
        if (!replacementOrder.updatedAt || !currentUpdatedAt || (
          currentUpdatedAt !== replacementOrder.updatedAt
          && !await isInitialReplacementOrderApproval(ctx, scope, replacementOrder.id, replacementOrder.updatedAt, currentUpdatedAt)
        )) {
          throw new CrudHttpError(409, { error: 'warranty_claims.errors.replacementOrderChangedUndoAborted' })
        }
        await dispatchSalesOrderDelete(ctx, scope, replacementOrder.id, currentUpdatedAt)
      } else {
        replacementOrderBridgeLogger.info('warranty_claims.claim.create_replacement_order undo found replacement order already absent', {
          claimId: before.id,
          replacementOrderId: replacementOrder.id,
        })
      }
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let claim!: WarrantyClaim
    await withAtomicFlush(em, [
      async () => {
        claim = await restoreSnapshot(em, before, after)
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: { action: 'undo_replacement_order_created' },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim.create_replacement_order.undo' })
    await emitClaimUndoCrud(ctx, 'updated', claim)
  },
}

registerCommand(createClaimCommand)
registerCommand(updateClaimCommand)
registerCommand(deleteClaimCommand)
registerCommand(submitClaimCommand)
registerCommand(transitionClaimCommand)
registerCommand(assignClaimCommand)
registerCommand(setReturnLabelCommand)
registerCommand(escalateClaimCommand)
registerCommand(commentClaimCommand)
registerCommand(createVendorRecoveryCommand)
registerCommand(createSalesReturnCommand)
registerCommand(createCreditMemoCommand)
registerCommand(createReplacementOrderCommand)

export const claimCommands = [
  createClaimCommand,
  updateClaimCommand,
  deleteClaimCommand,
  submitClaimCommand,
  transitionClaimCommand,
  assignClaimCommand,
  setReturnLabelCommand,
  escalateClaimCommand,
  commentClaimCommand,
  createVendorRecoveryCommand,
  createSalesReturnCommand,
  createCreditMemoCommand,
  createReplacementOrderCommand,
]

export {
  claimCrudEvents,
  createClaimCommand,
  updateClaimCommand,
  deleteClaimCommand,
  submitClaimCommand,
  transitionClaimCommand,
  assignClaimCommand,
  setReturnLabelCommand,
  escalateClaimCommand,
  commentClaimCommand,
  createVendorRecoveryCommand,
  createSalesReturnCommand,
  createCreditMemoCommand,
  createReplacementOrderCommand,
}
