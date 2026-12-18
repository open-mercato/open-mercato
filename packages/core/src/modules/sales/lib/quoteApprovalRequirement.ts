import { z } from 'zod'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { addDecimals, compareDecimals, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { moneySnapshotSchema, serializeMoney, type Money, type MoneySnapshot } from '@open-mercato/shared/lib/money'

export const quoteApprovalRequirementSchema = z.object({
  required: z.boolean(),
  approvalId: z.string().uuid().nullable(),
  approvalSubjectType: z.string().nullable(),
  approvalSubjectId: z.string().uuid().nullable(),
  approvalCustomerId: z.string().uuid().nullable(),
  buyerCustomerEntityId: z.string().uuid().nullable(),
  quotedShippingGross: moneySnapshotSchema.nullable().optional(),
  recordedAt: z.string(),
})

export type QuoteApprovalRequirement = z.infer<typeof quoteApprovalRequirementSchema>

export type QuoteApprovalClaim = { required: boolean; approvalId: string | null }

export type QuoteApprovalProofView = {
  id: string
  status: string
  customerId: string
  subjectType: string
  subjectId: string
  amountGross: Money
}

type QuoteApprovalProofQuote = {
  currencyCode: string
  grandTotalGrossAmount: string | number | null | undefined
  customerEntityId?: string | null
}

export type QuoteApprovalLookup = (approvalId: string) => Promise<QuoteApprovalProofView | null>

const PENDING_APPROVAL_METADATA_KEY = 'pendingApproval'
const uuidSchema = z.string().uuid()

export function isTrustedSystemCommandContext(ctx: Pick<CommandRuntimeContext, 'auth' | 'systemActor'>): boolean {
  return ctx.systemActor === true && !ctx.auth
}

export function extractPendingApprovalClaim(metadata: Record<string, unknown> | null | undefined): QuoteApprovalClaim | null {
  const raw = metadata?.[PENDING_APPROVAL_METADATA_KEY]
  if (!raw || typeof raw !== 'object') return null
  const candidate = raw as { required?: unknown; approvalId?: unknown }
  return {
    required: candidate.required === true,
    approvalId: uuidSchema.safeParse(candidate.approvalId).success ? (candidate.approvalId as string) : null,
  }
}

const LEGACY_UNBOUND_APPROVAL_REQUIREMENT: Readonly<Record<string, unknown>> = Object.freeze({ legacyUnboundRequirement: true })

export function resolveEffectiveApprovalRequirement(
  approvalRequirement: Record<string, unknown> | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (approvalRequirement) return approvalRequirement
  return extractPendingApprovalClaim(metadata)?.required === true ? { ...LEGACY_UNBOUND_APPROVAL_REQUIREMENT } : null
}

export function omitPendingApprovalMetadata<T extends Record<string, unknown> | null | undefined>(metadata: T): T {
  if (!metadata || !(PENDING_APPROVAL_METADATA_KEY in metadata)) return metadata
  const next = { ...metadata }
  delete next[PENDING_APPROVAL_METADATA_KEY]
  return next as T
}

export async function buildQuoteApprovalRequirement(input: {
  claim: QuoteApprovalClaim
  buyerCustomerEntityId: string | null
  quotedShippingGross: MoneySnapshot | null
  lookupApproval: QuoteApprovalLookup | null
  now?: Date
}): Promise<QuoteApprovalRequirement> {
  const approval = input.claim.approvalId && input.lookupApproval ? await input.lookupApproval(input.claim.approvalId) : null
  return {
    required: input.claim.required,
    approvalId: input.claim.approvalId,
    approvalSubjectType: approval?.subjectType ?? null,
    approvalSubjectId: approval?.subjectId ?? null,
    approvalCustomerId: approval?.customerId ?? null,
    buyerCustomerEntityId: input.buyerCustomerEntityId,
    quotedShippingGross: input.quotedShippingGross,
    recordedAt: (input.now ?? new Date()).toISOString(),
  }
}

export function parseQuoteApprovalRequirement(value: unknown): QuoteApprovalRequirement | null {
  if (value === null || value === undefined) return null
  const parsed = quoteApprovalRequirementSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * DEC-SA3-1 (total ceiling): the approval covers the cart's goods gross, and the quote adds
 * the delivery charge checkout quoted. The quote stays acceptable while its grand total is
 * within the approved amount plus that delivery charge; any higher total needs a new request.
 */
function totalWithinCeiling(
  approvedAmount: { amount: string; currencyCode: string },
  quotedShippingGross: MoneySnapshot | null | undefined,
  quote: QuoteApprovalProofQuote,
): boolean {
  if (approvedAmount.currencyCode !== quote.currencyCode) return false
  if (quotedShippingGross && quotedShippingGross.currencyCode !== quote.currencyCode) return false
  const grandTotal = parseDecimal(quote.grandTotalGrossAmount)
  if (!grandTotal) return false
  const ceiling = addDecimals(approvedAmount.amount, quotedShippingGross?.amount ?? '0')
  return compareDecimals(ceiling, grandTotal) >= 0
}

export type QuoteApprovalGateResult = 'not_required' | 'satisfied' | 'unsatisfied'

export async function evaluateQuoteApprovalGate(input: {
  rawRequirement: unknown
  quote: QuoteApprovalProofQuote
  lookupApproval: QuoteApprovalLookup | null
}): Promise<QuoteApprovalGateResult> {
  if (input.rawRequirement === null || input.rawRequirement === undefined) return 'not_required'
  const requirement = parseQuoteApprovalRequirement(input.rawRequirement)
  if (!requirement) return 'unsatisfied'
  if (!requirement.required) return 'not_required'
  if (!requirement.approvalId || !input.lookupApproval) return 'unsatisfied'
  if (!requirement.approvalSubjectId || !requirement.approvalCustomerId || !requirement.buyerCustomerEntityId) return 'unsatisfied'
  if ((input.quote.customerEntityId ?? null) !== requirement.buyerCustomerEntityId) return 'unsatisfied'
  const approval = await input.lookupApproval(requirement.approvalId)
  if (!approval) return 'unsatisfied'
  const qualifies =
    approval.id === requirement.approvalId &&
    approval.status === 'approved' &&
    approval.subjectType === requirement.approvalSubjectType &&
    approval.subjectId === requirement.approvalSubjectId &&
    approval.customerId === requirement.approvalCustomerId &&
    totalWithinCeiling(serializeMoney(approval.amountGross), requirement.quotedShippingGross, input.quote)
  return qualifies ? 'satisfied' : 'unsatisfied'
}
