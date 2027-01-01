import { randomUUID } from 'crypto'
import { LockMode, type FindOneOptions } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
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
import { E } from '#generated/entities.ids.generated'
import { WarrantyClaim, WarrantyClaimLine } from '../data/entities'
import {
  claimLineCreateSchema,
  claimLineReceiveSchema,
  claimLineReleaseQuarantineSchema,
  claimLineUpdateSchema,
  type ClaimLineCreateInput,
  type ClaimLineReceiveInput,
  type ClaimLineReleaseQuarantineInput,
  type ClaimLineUpdateInput,
  type WarrantyClaimDisposition,
  type WarrantyClaimLineStatus,
  type WarrantyClaimWarrantyStatus,
} from '../data/validators'
import { emitWarrantyClaimsEvent } from '../events'
import {
  assertDispositionAllowedForGrade,
  suggestedDispositionForGrade,
  type ConditionGrade,
} from '../lib/grading'
import { assertDispositionAllowedForType, resolveClaimTypeUiConfig } from '../lib/claimTypeConfig'
import { resolveEffectiveWarrantyClaimSettings } from '../lib/settings'
import { computeWarrantySnapshot } from '../lib/coverage'
import { computeHeaderRollups, lineStatusGuards } from '../lib/stateMachine'
import {
  WARRANTY_CLAIM_LINE_RESOURCE_KIND,
  WARRANTY_CLAIM_RESOURCE_KIND,
  appendClaimEvent,
  assertClaimLineNumberAvailable,
  assertUniqueClaimLineNumbers,
  enforceWarrantyClaimOptimisticLock,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  requireScopedClaim,
  throwUndoRefusal,
  type WarrantyClaimScope,
  exactMoneyInput,
  withWarrantyExactAmounts,
  withoutWarrantyExactKeys,
} from './shared'
import { assertLineAdjustmentsAllowed, assertPendingClaimQuantitiesWithinSold, changeRecoveryLinks, type RecoveryLinks, validateClaimReferences } from './claims'
import { decimalToString, parseDecimal } from '@open-mercato/shared/lib/decimal'

const claimCrudEvents: CrudEventsConfig = {
  module: 'warranty_claims',
  entity: 'claim',
  persistent: true,
}

const lineDeleteSchema = z
  .object({
    id: z.string().uuid(),
    claimId: z.string().uuid().optional(),
    organizationId: z.string().uuid().optional(),
    tenantId: z.string().uuid().optional(),
  })
  .strict()

type LineDeleteInput = z.infer<typeof lineDeleteSchema>

const lineSetAssessmentSchema = z
  .object({
    id: z.string().uuid(),
    organizationId: z.string().uuid().optional(),
    tenantId: z.string().uuid().optional(),
    assessmentPayload: z.record(z.string(), z.unknown()),
    updatedAt: z.union([z.string().datetime(), z.date()]).nullable().optional(),
  })
  .strict()

type LineSetAssessmentInput = z.infer<typeof lineSetAssessmentSchema>

type ScopeInput = {
  organizationId?: string | null
  tenantId?: string | null
}

type LineSnapshot = {
  id: string
  claimId: string
  organizationId: string
  tenantId: string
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
  releasedLinks?: RecoveryLinks
}

type LineUndoPayload = {
  before?: LineSnapshot | null
  after?: LineSnapshot | null
}

const mutableParentStatuses = new Set([
  'draft',
  'submitted',
  'in_review',
  'info_requested',
  'approved',
  'received',
  'inspecting',
])

const receivingParentStatuses = new Set(['received', 'inspecting'])

type LineUndoParentRule = {
  allowedParentStatuses: ReadonlySet<string>
  lockedKey: string
  lockedFallback: string
}

type LineUndoState = {
  claim: WarrantyClaim
  line: WarrantyClaimLine
}

const mutableParentUndoRule: LineUndoParentRule = {
  allowedParentStatuses: mutableParentStatuses,
  lockedKey: 'warranty_claims.errors.lineLocked',
  lockedFallback: 'This line is locked in the current claim status.',
}

const receivingParentUndoRule: LineUndoParentRule = {
  allowedParentStatuses: receivingParentStatuses,
  lockedKey: 'warranty_claims.errors.receivingStatusInvalid',
  lockedFallback: 'Receiving details can only be saved when the claim is received or under inspection.',
}

function parseCommandInput<T>(schema: z.ZodType<T>, rawInput: unknown): T {
  const result = schema.safeParse(withoutWarrantyExactKeys(rawInput) ?? {})
  if (!result.success) {
    throw new CrudHttpError(400, { error: '[internal] invalid warranty claim line command input' })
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
  if (!tenantId) throw new CrudHttpError(400, { error: '[internal] tenant scope required for warranty claim line command' })
  if (!organizationId) {
    throw new CrudHttpError(400, {
      error: '[internal] organization scope required for warranty claim line command',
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

function numberValue(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function claimIdOf(line: WarrantyClaimLine): string {
  const claim = line.claim
  if (typeof claim === 'object' && claim && 'id' in claim && typeof claim.id === 'string') return claim.id
  return String(claim)
}

function claimOf(line: WarrantyClaimLine): WarrantyClaim | null {
  const claim = line.claim
  if (typeof claim === 'object' && claim && 'id' in claim && typeof claim.id === 'string') return claim as WarrantyClaim
  return null
}

function sameDateValue(left: Date | null | undefined, right: Date | null | undefined): boolean {
  const leftTime = left instanceof Date ? left.getTime() : null
  const rightTime = right instanceof Date ? right.getTime() : null
  return leftTime === rightTime
}

function assertParentMutable(claim: WarrantyClaim): void {
  if (!mutableParentStatuses.has(claim.status)) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.lineLocked' })
  }
}

function assertReceivingStatus(claim: WarrantyClaim): void {
  if (claim.status !== 'received' && claim.status !== 'inspecting') {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.receivingStatusInvalid' })
  }
}

function toConditionGrade(value: string | null | undefined): ConditionGrade | null {
  if (value === 'A' || value === 'B' || value === 'C' || value === 'D') return value
  return null
}

function assertLineQuantities(line: WarrantyClaimLine): void {
  const qtyClaimed = numberValue(line.qtyClaimed)
  const qtyApproved = line.qtyApproved === null || line.qtyApproved === undefined ? null : numberValue(line.qtyApproved)
  const qtyReceived = line.qtyReceived === null || line.qtyReceived === undefined ? null : numberValue(line.qtyReceived)
  if (qtyClaimed < 0 || (qtyApproved !== null && qtyApproved < 0) || (qtyReceived !== null && qtyReceived < 0)) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.lineLocked' })
  }
  if (qtyApproved !== null && qtyApproved > qtyClaimed) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.lineLocked' })
  }
  if (qtyReceived !== null && qtyReceived > qtyClaimed) {
    throw new CrudHttpError(400, { error: 'warranty_claims.errors.lineLocked' })
  }
}

function assertLineStatusMove(from: WarrantyClaimLineStatus, to: WarrantyClaimLineStatus): void {
  if (from === to) return
  if (lineStatusGuards[from].includes(to)) return
  throw new CrudHttpError(400, { error: 'warranty_claims.errors.invalidTransition' })
}

function buildLineCreateData(
  claim: WarrantyClaim,
  input: ClaimLineCreateInput,
  lineNo: number,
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
    lineNo,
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

function applyLineUpdate(line: WarrantyClaimLine, input: ClaimLineUpdateInput): void {
  const prevPurchaseDate = line.purchaseDate ?? null
  const prevWarrantyMonths = line.warrantyMonths ?? null
  const prevExpiresAt = line.warrantyExpiresAt ?? null
  const hasPurchaseDateInput = hasOwn(input, 'purchaseDate') && input.purchaseDate !== undefined
  const hasWarrantyMonthsInput = hasOwn(input, 'warrantyMonths') && input.warrantyMonths !== undefined
  const purchaseDateChanged = hasPurchaseDateInput && !sameDateValue(prevPurchaseDate, input.purchaseDate ?? null)
  const warrantyMonthsChanged = hasWarrantyMonthsInput && prevWarrantyMonths !== (input.warrantyMonths ?? null)
  const warrantyExpiresAtChanged = hasOwn(input, 'warrantyExpiresAt') && input.warrantyExpiresAt !== undefined
    && !sameDateValue(prevExpiresAt, input.warrantyExpiresAt ?? null)
  const hasExplicitExpiresAt = hasOwn(input, 'warrantyExpiresAt') && input.warrantyExpiresAt !== undefined
  const hasExplicitStatus = hasOwn(input, 'warrantyStatus') && input.warrantyStatus !== undefined
  if (hasOwn(input, 'lineNo') && input.lineNo !== undefined) line.lineNo = input.lineNo
  if (hasOwn(input, 'productId')) line.productId = input.productId ?? null
  if (hasOwn(input, 'variantId')) line.variantId = input.variantId ?? null
  if (hasOwn(input, 'sku')) line.sku = input.sku ?? null
  if (hasOwn(input, 'productName')) line.productName = input.productName ?? null
  if (hasOwn(input, 'orderLineId')) line.orderLineId = input.orderLineId ?? null
  if (hasOwn(input, 'serialNumber')) line.serialNumber = input.serialNumber ?? null
  if (hasOwn(input, 'lotNumber')) line.lotNumber = input.lotNumber ?? null
  if (hasPurchaseDateInput) line.purchaseDate = input.purchaseDate ?? null
  if (hasWarrantyMonthsInput) line.warrantyMonths = input.warrantyMonths ?? null
  if (hasExplicitExpiresAt) line.warrantyExpiresAt = input.warrantyExpiresAt ?? null
  if (hasExplicitStatus && input.warrantyStatus) line.warrantyStatus = input.warrantyStatus
  if (hasOwn(input, 'faultCode')) line.faultCode = input.faultCode ?? null
  if (hasOwn(input, 'faultDescription')) line.faultDescription = input.faultDescription ?? null
  if (hasOwn(input, 'qtyClaimed') && input.qtyClaimed !== undefined) line.qtyClaimed = amountString(input.qtyClaimed, '1') ?? '1'
  if (hasOwn(input, 'qtyApproved')) line.qtyApproved = nullableAmountString(input.qtyApproved)
  if (hasOwn(input, 'qtyReceived')) line.qtyReceived = nullableAmountString(input.qtyReceived)
  if (hasOwn(input, 'conditionOnReceipt')) line.conditionOnReceipt = input.conditionOnReceipt ?? null
  if (hasOwn(input, 'inspectionNotes')) line.inspectionNotes = input.inspectionNotes ?? null
  if (hasOwn(input, 'disposition')) line.disposition = input.disposition ?? null
  if (hasOwn(input, 'vendorName')) line.vendorName = input.vendorName ?? null
  if (hasOwn(input, 'lineStatus') && input.lineStatus) {
    assertLineStatusMove(line.lineStatus, input.lineStatus)
    line.lineStatus = input.lineStatus
  }
  if (hasOwn(input, 'creditAmount')) line.creditAmount = nullableAmountString(exactMoneyInput(input, 'creditAmount'))
  if (hasOwn(input, 'restockingFee')) line.restockingFee = nullableAmountString(exactMoneyInput(input, 'restockingFee'))
  if (hasOwn(input, 'coreChargeAmount')) line.coreChargeAmount = nullableAmountString(exactMoneyInput(input, 'coreChargeAmount'))
  if (hasOwn(input, 'coreCreditAmount')) line.coreCreditAmount = nullableAmountString(exactMoneyInput(input, 'coreCreditAmount'))
  const updatedAt = new Date()
  if ((purchaseDateChanged || warrantyMonthsChanged) && !hasExplicitExpiresAt && !hasExplicitStatus) {
    const prevDerivedExpiry = computeWarrantySnapshot(
      { purchaseDate: prevPurchaseDate, warrantyMonths: prevWarrantyMonths },
      updatedAt,
    ).warrantyExpiresAt
    const expiresAtWasDerived = prevExpiresAt === null || sameDateValue(prevExpiresAt, prevDerivedExpiry)
    if (expiresAtWasDerived) {
      const computedWarranty = computeWarrantySnapshot(
        { purchaseDate: line.purchaseDate ?? null, warrantyMonths: line.warrantyMonths ?? null },
        updatedAt,
      )
      line.warrantyExpiresAt = computedWarranty.warrantyExpiresAt
      if (prevExpiresAt !== null || computedWarranty.warrantyExpiresAt !== null) {
        line.warrantyStatus = computedWarranty.warrantyStatus
      }
    } else {
      const computedWarranty = computeWarrantySnapshot(
        {
          purchaseDate: line.purchaseDate ?? null,
          warrantyMonths: line.warrantyMonths ?? null,
          warrantyExpiresAt: line.warrantyExpiresAt ?? null,
          warrantyStatus: null,
        },
        updatedAt,
      )
      line.warrantyStatus = computedWarranty.warrantyStatus
    }
  } else if ((purchaseDateChanged || warrantyMonthsChanged || warrantyExpiresAtChanged) && !hasExplicitStatus) {
    // Keep the caller's explicit warrantyExpiresAt (including null when cleared),
    // and refresh warrantyStatus from the shared decision so intake state matches it.
    const computedWarranty = computeWarrantySnapshot(
      {
        purchaseDate: line.purchaseDate ?? null,
        warrantyMonths: line.warrantyMonths ?? null,
        warrantyExpiresAt: line.warrantyExpiresAt ?? null,
        warrantyStatus: null,
      },
      updatedAt,
    )
    line.warrantyStatus = computedWarranty.warrantyStatus
  }
  line.updatedAt = updatedAt
}

function snapshotLine(line: WarrantyClaimLine): LineSnapshot {
  return {
    id: line.id,
    claimId: claimIdOf(line),
    organizationId: line.organizationId,
    tenantId: line.tenantId,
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

async function loadLineSnapshot(
  em: EntityManager,
  lineId: string,
  scope: WarrantyClaimScope,
): Promise<LineSnapshot | null> {
  const line = await findOneWithDecryption(
    em,
    WarrantyClaimLine,
    { id: lineId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { populate: ['claim'] },
    scope,
  )
  return line ? snapshotLine(line) : null
}

async function assertLineSnapshotNumberAvailable(em: EntityManager, claim: WarrantyClaim, snapshot: LineSnapshot): Promise<void> {
  if (!snapshot.deletedAt) await assertClaimLineNumberAvailable(em, claim, snapshot.lineNo, snapshot.id, true)
  else await requireScopedClaim(em, claim.id, { tenantId: claim.tenantId, organizationId: claim.organizationId }, { lockMode: LockMode.PESSIMISTIC_WRITE })
}

function restoreLineFromSnapshot(line: WarrantyClaimLine, snapshot: LineSnapshot): void {
  line.lineNo = snapshot.lineNo
  line.productId = snapshot.productId
  line.variantId = snapshot.variantId
  line.sku = snapshot.sku
  line.productName = snapshot.productName
  line.orderLineId = snapshot.orderLineId
  line.serialNumber = snapshot.serialNumber
  line.lotNumber = snapshot.lotNumber
  line.purchaseDate = toDateOnly(snapshot.purchaseDate)
  line.warrantyMonths = snapshot.warrantyMonths
  line.warrantyExpiresAt = toDateOnly(snapshot.warrantyExpiresAt)
  line.warrantyStatus = snapshot.warrantyStatus
  line.faultCode = snapshot.faultCode
  line.faultDescription = snapshot.faultDescription
  line.qtyClaimed = snapshot.qtyClaimed
  line.qtyApproved = snapshot.qtyApproved
  line.qtyReceived = snapshot.qtyReceived
  line.conditionOnReceipt = snapshot.conditionOnReceipt
  line.conditionGrade = snapshot.conditionGrade
  line.quarantineStatus = snapshot.quarantineStatus
  line.inspectionNotes = snapshot.inspectionNotes
  line.assessmentPayload = snapshot.assessmentPayload
  line.disposition = snapshot.disposition
  line.lineStatus = snapshot.lineStatus
  line.creditAmount = snapshot.creditAmount
  line.restockingFee = snapshot.restockingFee
  line.coreChargeAmount = snapshot.coreChargeAmount
  line.coreCreditAmount = snapshot.coreCreditAmount
  line.vendorClaimLineId = snapshot.vendorClaimLineId
  line.vendorName = snapshot.vendorName
  line.deletedAt = toDate(snapshot.deletedAt)
  line.updatedAt = new Date()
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
  claim.updatedAt = new Date()
}

function refuseLineUndoConflict(): Promise<never> {
  return throwUndoRefusal('warranty_claims.errors.conflict', 'This claim changed while you were editing it.')
}

async function requireCurrentLineUndoState(
  em: EntityManager,
  after: LineSnapshot | null | undefined,
  rule: LineUndoParentRule,
): Promise<LineUndoState> {
  if (!after) return refuseLineUndoConflict()
  const scope: WarrantyClaimScope = { tenantId: after.tenantId, organizationId: after.organizationId }
  const claim = await findOneWithDecryption(
    em,
    WarrantyClaim,
    { id: after.claimId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!claim) return refuseLineUndoConflict()
  if (!rule.allowedParentStatuses.has(claim.status)) return throwUndoRefusal(rule.lockedKey, rule.lockedFallback)
  const line = await findOneWithDecryption(
    em,
    WarrantyClaimLine,
    { id: after.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { lockMode: LockMode.PESSIMISTIC_WRITE },
    scope,
  )
  if (!line || !after.updatedAt || toIso(line.updatedAt) !== after.updatedAt) return refuseLineUndoConflict()
  return { claim, line }
}

async function validateLineRestore(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  state: LineUndoState,
  before: LineSnapshot,
): Promise<void> {
  if (!before.orderLineId || before.deletedAt) return
  const scope = { tenantId: state.claim.tenantId, organizationId: state.claim.organizationId }
  try {
    await validateClaimReferences(ctx, scope, {
      customerId: state.claim.customerId,
      lineOrderRefs: [{ orderLineId: before.orderLineId, orderId: state.claim.orderId ?? null }],
    })
    if (before.lineStatus === 'rejected') return
    await assertPendingClaimQuantitiesWithinSold(em, scope, new Map([[before.orderLineId, [{
      id: state.line.id,
      orderLineId: before.orderLineId,
      qtyClaimed: before.qtyClaimed,
    }]]]), { currentClaimId: state.claim.id, excludedLineIds: new Set([state.line.id]) })
  } catch (error) {
    if (error instanceof CrudHttpError) {
      if (error.body.error === 'warranty_claims.errors.qtyExceedsOrdered') {
        return throwUndoRefusal('warranty_claims.errors.qtyExceedsOrdered', 'Claimed quantity exceeds the quantity sold on the linked order line.')
      }
      if (error.body.error === 'warranty_claims.errors.invalidReference') {
        return throwUndoRefusal('warranty_claims.errors.invalidReference', 'The referenced order, order line, return, or replacement order could not be found.')
      }
    }
    throw error
  }
}

async function requireScopedLine(
  em: EntityManager,
  lineId: string,
  scope: WarrantyClaimScope,
  options: Pick<FindOneOptions<WarrantyClaimLine>, 'lockMode' | 'refresh'> = {},
): Promise<WarrantyClaimLine> {
  const line = await findOneWithDecryption(
    em,
    WarrantyClaimLine,
    { id: lineId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { populate: ['claim'], ...options },
    scope,
  )
  if (!line) throw new CrudHttpError(404, { error: 'warranty_claims.errors.notFound' })
  return line
}

async function emitClaimUpdated(ctx: CommandRuntimeContext, claim: WarrantyClaim): Promise<void> {
  const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
  await emitCrudSideEffects({
    dataEngine,
    action: 'updated',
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
    'warranty_claims.claim_line.rollup',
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

async function buildLineLog(
  actionLabelKey: string,
  actionLabelFallback: string,
  resourceId: string,
  snapshots: { before?: unknown; after?: unknown },
): Promise<{
  actionLabel: string
  resourceKind: string
  resourceId: string
  parentResourceKind: string | null
  parentResourceId: string | null
  tenantId: string | null
  organizationId: string | null
  snapshotBefore: unknown
  snapshotAfter: unknown
  payload: { undo: LineUndoPayload }
}> {
  const { translate } = await resolveTranslations()
  const after = snapshots.after as LineSnapshot | null | undefined
  const before = snapshots.before as LineSnapshot | null | undefined
  return {
    actionLabel: translate(actionLabelKey, actionLabelFallback),
    resourceKind: WARRANTY_CLAIM_LINE_RESOURCE_KIND,
    resourceId,
    parentResourceKind: WARRANTY_CLAIM_RESOURCE_KIND,
    parentResourceId: after?.claimId ?? before?.claimId ?? null,
    tenantId: after?.tenantId ?? before?.tenantId ?? null,
    organizationId: after?.organizationId ?? before?.organizationId ?? null,
    snapshotBefore: before ?? null,
    snapshotAfter: after ?? null,
    payload: { undo: { before: before ?? null, after: after ?? null } },
  }
}

const createClaimLineCommand: CommandHandler<ClaimLineCreateInput, { lineId: string; claimId: string }> = {
  id: 'warranty_claims.claim_line.create',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimLineCreateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const claim = await requireScopedClaim(em, input.claimId, scope)
    assertDispositionAllowedForType(claim.claimType, input.disposition ?? null)
    assertLineAdjustmentsAllowed(claim.claimType, input)
    await enforceWarrantyClaimOptimisticLock(ctx, claim)
    assertParentMutable(claim)
    let line!: WarrantyClaimLine
    let nextLineNo = input.lineNo ?? 1
    await withAtomicFlush(em, [
      async () => {
        await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        await enforceWarrantyClaimOptimisticLock(ctx, claim)
        assertParentMutable(claim)
        if (input.orderLineId) {
          await validateClaimReferences(ctx, scope, {
            customerId: claim.customerId,
            lineOrderRefs: [{ orderLineId: input.orderLineId, orderId: claim.orderId ?? null }],
          })
        }
        const existingLines = await findWithDecryption(
          em,
          WarrantyClaimLine,
          {
            claim: claim.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            deletedAt: null,
          },
          {},
          scope,
        )
        if (input.orderLineId) {
          await assertPendingClaimQuantitiesWithinSold(em, scope, new Map([[input.orderLineId, [{
            orderLineId: input.orderLineId,
            qtyClaimed: amountString(input.qtyClaimed, '1') ?? '1',
          }]]]), { currentClaimId: claim.id })
        }
        nextLineNo = input.lineNo ?? existingLines.reduce((max, entry) => Math.max(max, entry.lineNo), 0) + 1
        await assertUniqueClaimLineNumbers([nextLineNo, ...existingLines.filter((line) => line.lineNo === nextLineNo).map((line) => line.lineNo)])
      },
      () => {
        line = em.create(WarrantyClaimLine, buildLineCreateData(claim, input, nextLineNo))
        assertLineQuantities(line)
        em.persist(line)
      },
      () => recomputeClaimRollups(em, claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.create' })
    await emitClaimUpdated(ctx, claim)
    await emitLineCrud(ctx, 'created', line)
    return { lineId: line.id, claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimLineCreateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadLineSnapshot(em, result.lineId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildLineLog('warranty_claims.audit.claim_line.create', 'Add claim line', result.lineId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LineUndoPayload>(logEntry)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let state!: LineUndoState
    await withAtomicFlush(em, [
      async () => {
        state = await requireCurrentLineUndoState(em, payload?.after, mutableParentUndoRule)
      },
      () => {
        state.line.deletedAt = new Date()
        state.line.updatedAt = new Date()
      },
      () => recomputeClaimRollups(em, state.claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.create.undo' })
    await emitClaimUpdated(ctx, state.claim)
    await emitLineUndoCrud(ctx, 'deleted', state.line)
  },
}

const updateClaimLineCommand: CommandHandler<ClaimLineUpdateInput, { lineId: string; claimId: string }> = {
  id: 'warranty_claims.claim_line.update',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimLineUpdateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadLineSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimLineUpdateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let line = await requireScopedLine(em, input.id, scope)
    let claim = await requireScopedClaim(em, claimIdOf(line), scope)
    const guardsClaimedQty = hasOwn(input, 'qtyClaimed') || hasOwn(input, 'orderLineId')
    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        line = await requireScopedLine(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        if (input.claimId && input.claimId !== claim.id) {
          throw new CrudHttpError(400, { error: 'warranty_claims.errors.notFound' })
        }
        assertParentMutable(claim)
        await enforceWarrantyClaimOptimisticLock(ctx, line, WARRANTY_CLAIM_LINE_RESOURCE_KIND)
        assertLineAdjustmentsAllowed(claim.claimType, input)
        const effectiveOrderLineId = hasOwn(input, 'orderLineId') ? (input.orderLineId ?? null) : (line.orderLineId ?? null)
        if (hasOwn(input, 'disposition')) {
          assertDispositionAllowedForType(claim.claimType, input.disposition ?? null)
          assertDispositionAllowedForGrade(toConditionGrade(line.conditionGrade), input.disposition ?? null)
        }
        if (input.lineNo !== undefined) await assertClaimLineNumberAvailable(em, claim, input.lineNo, line.id, true)
        if (effectiveOrderLineId && (claim.orderId || claim.customerId || effectiveOrderLineId !== (line.orderLineId ?? null))) {
          await validateClaimReferences(ctx, scope, {
            customerId: claim.customerId,
            lineOrderRefs: [{
              orderLineId: effectiveOrderLineId,
              orderId: claim.orderId ?? null,
              allowMissing: effectiveOrderLineId === (line.orderLineId ?? null),
            }],
          })
        }
        if (!guardsClaimedQty) return
        const orderLineId = hasOwn(input, 'orderLineId') ? (input.orderLineId ?? null) : (line.orderLineId ?? null)
        if (orderLineId) {
          await assertPendingClaimQuantitiesWithinSold(
            em,
            scope,
            new Map([[orderLineId, [{
              id: line.id,
              orderLineId,
              qtyClaimed: hasOwn(input, 'qtyClaimed')
                ? (amountString(input.qtyClaimed, '1') ?? '1')
                : line.qtyClaimed,
            }]]]),
            { currentClaimId: claim.id, excludedLineIds: new Set([line.id]) },
          )
        }
      },
      () => {
        applyLineUpdate(line, input)
        assertLineQuantities(line)
      },
      () => recomputeClaimRollups(em, claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.update' })
    await emitClaimUpdated(ctx, claim)
    await emitLineCrud(ctx, 'updated', line)
    return { lineId: line.id, claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimLineUpdateSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadLineSnapshot(em, result.lineId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildLineLog('warranty_claims.audit.claim_line.update', 'Update claim line', result.lineId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LineUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let state!: LineUndoState
    await withAtomicFlush(em, [
      async () => {
        state = await requireCurrentLineUndoState(em, payload?.after, mutableParentUndoRule)
        await assertLineSnapshotNumberAvailable(em, state.claim, before)
        await validateLineRestore(em, ctx, state, before)
      },
      () => restoreLineFromSnapshot(state.line, before),
      () => recomputeClaimRollups(em, state.claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.update.undo' })
    await emitClaimUpdated(ctx, state.claim)
    await emitLineUndoCrud(ctx, 'updated', state.line)
  },
}

const deleteClaimLineCommand: CommandHandler<LineDeleteInput, { lineId: string; claimId: string; releasedLinks?: RecoveryLinks }> = {
  id: 'warranty_claims.claim_line.delete',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(lineDeleteSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadLineSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(lineDeleteSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let line = await requireScopedLine(em, input.id, scope)
    let claim = await requireScopedClaim(em, claimIdOf(line), scope)
    let released!: Awaited<ReturnType<typeof changeRecoveryLinks>>
    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        line = await requireScopedLine(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        if (input.claimId && input.claimId !== claim.id) {
          throw new CrudHttpError(400, { error: 'warranty_claims.errors.notFound' })
        }
        assertParentMutable(claim)
        await enforceWarrantyClaimOptimisticLock(ctx, line, WARRANTY_CLAIM_LINE_RESOURCE_KIND)
        released = await changeRecoveryLinks(em, claim, { remove: [line.id] })
      },
      () => {
        line.deletedAt = new Date()
        line.updatedAt = new Date()
      },
      () => recomputeClaimRollups(em, claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.delete' })
    await emitClaimUpdated(ctx, claim)
    await emitLineCrud(ctx, 'deleted', line)
    await Promise.all(released.lines.map((source) => emitLineCrud(ctx, 'updated', source)))
    return { lineId: line.id, claimId: claim.id, ...(released.lines.length ? { releasedLinks: released.links } : {}) }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(lineDeleteSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadLineSnapshot(em, result.lineId, scope)
    if (snapshot && result.releasedLinks) snapshot.releasedLinks = result.releasedLinks
    return snapshot
  },
  buildLog: async ({ result, snapshots }) => buildLineLog('warranty_claims.audit.claim_line.delete', 'Delete claim line', result.lineId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LineUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let state!: LineUndoState
    let relinked: WarrantyClaimLine[] = []
    await withAtomicFlush(em, [
      async () => {
        state = await requireCurrentLineUndoState(em, payload?.after, mutableParentUndoRule)
        await assertLineSnapshotNumberAvailable(em, state.claim, before)
        await validateLineRestore(em, ctx, state, before)
        if (payload.after?.releasedLinks) relinked = (await changeRecoveryLinks(em, state.claim, { restore: payload.after.releasedLinks })).lines
      },
      () => {
        restoreLineFromSnapshot(state.line, before)
        state.line.deletedAt = null
      },
      () => recomputeClaimRollups(em, state.claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.delete.undo' })
    await Promise.all(relinked.map((source) => emitLineUndoCrud(ctx, 'updated', source)))
    await emitClaimUpdated(ctx, state.claim)
    await emitLineUndoCrud(ctx, 'created', state.line)
  },
}

const receiveClaimLineCommand: CommandHandler<ClaimLineReceiveInput, { lineId: string; claimId: string }> = {
  id: 'warranty_claims.claim_line.receive',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.receiving.manage'] },
  redo: ({ input, ctx }) => receiveClaimLineCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimLineReceiveSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadLineSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimLineReceiveSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let line = await requireScopedLine(em, input.id, scope)
    let claim = await requireScopedClaim(em, claimIdOf(line), scope)

    const grade: ConditionGrade = input.conditionGrade
    const effectiveSettings = await resolveEffectiveWarrantyClaimSettings(em, scope)
    const shouldQuarantine = Boolean(effectiveSettings.quarantineGrades?.includes(grade))

    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        line = await requireScopedLine(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        assertReceivingStatus(claim)
        await enforceWarrantyClaimOptimisticLock(ctx, line, WARRANTY_CLAIM_LINE_RESOURCE_KIND, input.updatedAt ?? undefined)
      },
      () => {
        line.conditionGrade = grade
        if (input.inspectionNotes !== undefined) line.inspectionNotes = input.inspectionNotes ?? null

        const suggestedDisposition = suggestedDispositionForGrade(grade)
        if (!line.disposition && suggestedDisposition && resolveClaimTypeUiConfig(claim.claimType).allowedDispositions.includes(suggestedDisposition)) {
          assertDispositionAllowedForGrade(grade, suggestedDisposition)
          if (suggestedDisposition === 'restock' || suggestedDisposition === 'repair' || suggestedDisposition === 'scrap') {
            line.disposition = suggestedDisposition
          }
        }
        assertDispositionAllowedForGrade(grade, line.disposition ?? null)

        if (shouldQuarantine) line.quarantineStatus = 'held'
        line.updatedAt = new Date()
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: {
            action: 'line_received',
            lineId: line.id,
            conditionGrade: grade,
            disposition: line.disposition ?? null,
            quarantineStatus: line.quarantineStatus,
            quarantineHeld: shouldQuarantine,
          },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
      () => recomputeClaimRollups(em, claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.receive' })

    await emitClaimUpdated(ctx, claim)
    await emitLineCrud(ctx, 'updated', line)
    if (shouldQuarantine) {
      await emitWarrantyClaimsEvent('warranty_claims.claim_line.quarantined', {
        id: line.id,
        claimId: claim.id,
        lineId: line.id,
        grade,
        scope,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      }, {
        persistent: true,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
    }
    return { lineId: line.id, claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimLineReceiveSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadLineSnapshot(em, result.lineId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildLineLog('warranty_claims.audit.claim_line.receive', 'Receive claim line', result.lineId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LineUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let state!: LineUndoState
    await withAtomicFlush(em, [
      async () => {
        state = await requireCurrentLineUndoState(em, payload?.after, receivingParentUndoRule)
        await assertLineSnapshotNumberAvailable(em, state.claim, before)
        await validateLineRestore(em, ctx, state, before)
      },
      () => restoreLineFromSnapshot(state.line, before),
      () => recomputeClaimRollups(em, state.claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.receive.undo' })
    await emitClaimUpdated(ctx, state.claim)
    await emitLineUndoCrud(ctx, 'updated', state.line)
  },
}

const releaseClaimLineQuarantineCommand: CommandHandler<ClaimLineReleaseQuarantineInput, { lineId: string; claimId: string }> = {
  id: 'warranty_claims.claim_line.release_quarantine',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.receiving.manage'] },
  redo: ({ input, ctx }) => releaseClaimLineQuarantineCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(claimLineReleaseQuarantineSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadLineSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(claimLineReleaseQuarantineSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let line = await requireScopedLine(em, input.id, scope)
    let claim = await requireScopedClaim(em, claimIdOf(line), scope)

    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        line = await requireScopedLine(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        assertReceivingStatus(claim)
        await enforceWarrantyClaimOptimisticLock(ctx, line, WARRANTY_CLAIM_LINE_RESOURCE_KIND, input.updatedAt ?? undefined)
      },
      () => {
        line.quarantineStatus = 'released'
        line.updatedAt = new Date()
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: {
            action: 'line_quarantine_released',
            lineId: line.id,
            quarantineStatus: line.quarantineStatus,
          },
          actorUserId: ctx.auth?.sub ?? null,
        })
      },
      () => recomputeClaimRollups(em, claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.release_quarantine' })

    await emitClaimUpdated(ctx, claim)
    await emitLineCrud(ctx, 'updated', line)
    return { lineId: line.id, claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(claimLineReleaseQuarantineSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadLineSnapshot(em, result.lineId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildLineLog('warranty_claims.audit.claim_line.release_quarantine', 'Release line from quarantine', result.lineId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LineUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let state!: LineUndoState
    await withAtomicFlush(em, [
      async () => {
        state = await requireCurrentLineUndoState(em, payload?.after, receivingParentUndoRule)
        await assertLineSnapshotNumberAvailable(em, state.claim, before)
        await validateLineRestore(em, ctx, state, before)
      },
      () => restoreLineFromSnapshot(state.line, before),
      () => recomputeClaimRollups(em, state.claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.release_quarantine.undo' })
    await emitClaimUpdated(ctx, state.claim)
    await emitLineUndoCrud(ctx, 'updated', state.line)
  },
}

const setClaimLineAssessmentCommand: CommandHandler<LineSetAssessmentInput, { lineId: string; claimId: string }> = {
  id: 'warranty_claims.claim_line.set_assessment',
  isUndoable: true,
  replayAuthorization: { features: ['warranty_claims.claim.manage'] },
  redo: ({ input, ctx }) => setClaimLineAssessmentCommand.execute({ ...input, updatedAt: undefined }, ctx),
  prepare: async (rawInput, ctx) => {
    const input = parseCommandInput(lineSetAssessmentSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return { before: await loadLineSnapshot(em, input.id, scope) }
  },
  async execute(rawInput, ctx) {
    const input = parseCommandInput(lineSetAssessmentSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let line = await requireScopedLine(em, input.id, scope)
    let claim = await requireScopedClaim(em, claimIdOf(line), scope)

    await withAtomicFlush(em, [
      async () => {
        claim = await requireScopedClaim(em, claim.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        line = await requireScopedLine(em, input.id, scope, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
        assertParentMutable(claim)
        await enforceWarrantyClaimOptimisticLock(ctx, line, WARRANTY_CLAIM_LINE_RESOURCE_KIND, input.updatedAt ?? undefined)
      },
      () => {
        line.assessmentPayload = input.assessmentPayload
        line.updatedAt = new Date()
        claim.updatedAt = new Date()
        appendClaimEvent(em, claim, 'system', {
          visibility: 'internal',
          payload: {
            action: 'ai_assessment_recorded',
            lineId: line.id,
          },
          actorUserId: ctx.auth?.isApiKey ? null : (ctx.auth?.sub ?? null),
        })
      },
    ], { transaction: true, label: 'warranty_claims.claim_line.set_assessment' })

    await emitClaimUpdated(ctx, claim)
    await emitLineCrud(ctx, 'updated', line)
    return { lineId: line.id, claimId: claim.id }
  },
  captureAfter: async (rawInput, result, ctx) => {
    const input = parseCommandInput(lineSetAssessmentSchema, rawInput)
    const scope = resolveScope(ctx, input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadLineSnapshot(em, result.lineId, scope)
  },
  buildLog: async ({ result, snapshots }) => buildLineLog('warranty_claims.audit.claim_line.set_assessment', 'Record line assessment', result.lineId, snapshots),
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LineUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let state!: LineUndoState
    await withAtomicFlush(em, [
      async () => {
        state = await requireCurrentLineUndoState(em, payload?.after, mutableParentUndoRule)
        await assertLineSnapshotNumberAvailable(em, state.claim, before)
        await validateLineRestore(em, ctx, state, before)
      },
      () => restoreLineFromSnapshot(state.line, before),
      () => recomputeClaimRollups(em, state.claim),
    ], { transaction: true, label: 'warranty_claims.claim_line.set_assessment.undo' })
    await emitClaimUpdated(ctx, state.claim)
    await emitLineUndoCrud(ctx, 'updated', state.line)
  },
}

registerCommand(createClaimLineCommand)
registerCommand(updateClaimLineCommand)
registerCommand(deleteClaimLineCommand)
registerCommand(receiveClaimLineCommand)
registerCommand(releaseClaimLineQuarantineCommand)
registerCommand(setClaimLineAssessmentCommand)

export const claimLineCommands = [
  createClaimLineCommand,
  updateClaimLineCommand,
  deleteClaimLineCommand,
  receiveClaimLineCommand,
  releaseClaimLineQuarantineCommand,
  setClaimLineAssessmentCommand,
]

export {
  createClaimLineCommand,
  updateClaimLineCommand,
  deleteClaimLineCommand,
  receiveClaimLineCommand,
  releaseClaimLineQuarantineCommand,
  setClaimLineAssessmentCommand,
}
