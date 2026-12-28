import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { addDecimals, compareDecimals, parseDecimal } from '@open-mercato/shared/lib/decimal'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { serializeMoney, type Money, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import {
  quoteApprovalClaimSchema,
  quoteApprovalRequirementSchema,
  type QuoteApprovalClaim,
  type QuoteApprovalRequirement,
} from '../data/validators'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function normalizeTenantValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!UUID_RE.test(trimmed)) return null
  return trimmed.toLowerCase()
}

/**
 * The tenant a signed-in actor's reads and writes are scoped to, or null when none can be
 * resolved (including anonymous requests).
 *
 * `applySuperAdminScope` rewrites `auth.tenantId` from the `om_selected_tenant` cookie and
 * preserves the actor's own tenant under `actorTenantId`. An explicit selection is an intentional
 * scope and wins; an empty cookie ("all tenants") sets `auth.tenantId` to null on an otherwise
 * fully authenticated session, so the actor's own tenant is the fallback. `auth.tenantId` alone
 * cannot decide the scope, which is what defeated the public quote guard in #4309.
 *
 * A value that is not a well-formed UUID is treated as unresolvable rather than passed through to
 * a `uuid` column filter, since the cookie is attacker-controllable by the actor themselves.
 */
export function resolveEffectiveTenantId(auth: AuthContext): string | null {
  if (!auth) return null
  const selectedTenantId = normalizeTenantValue(auth.tenantId)
  if (selectedTenantId !== null) return selectedTenantId
  return normalizeTenantValue((auth as { actorTenantId?: unknown }).actorTenantId)
}

/**
 * True when the request carries a session belonging to a tenant other than the document's.
 *
 * An authenticated session whose tenant cannot be resolved counts as foreign — treating
 * "tenant unknown" as "allow" is the #4309 bug. Two cases are deliberately NOT foreign:
 *
 * - Anonymous requests. The public quote link is meant to work without a session, and denying
 *   here would break the endpoint's entire purpose.
 * - API keys with no tenant. `ApiKey.tenantId` is nullable, so a global key legitimately resolves
 *   to no tenant. Denying it would reject a more-privileged caller than the anonymous one that
 *   the same link already serves.
 */
export function isForeignTenantActor(auth: AuthContext, documentTenantId: unknown): boolean {
  if (!auth) return false
  const effectiveTenantId = resolveEffectiveTenantId(auth)
  if (effectiveTenantId === null) return auth.isApiKey !== true
  return effectiveTenantId !== normalizeTenantValue(documentTenantId)
}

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

type ApprovalScope = { tenantId: string; organizationId: string }

type ApprovalReader = {
  getApproval(input: { scope: ApprovalScope; approvalId: string }): Promise<QuoteApprovalProofView | null>
}

type ApprovalReaderFactory = (em: EntityManager) => ApprovalReader

export function isTrustedSystemCommandContext(ctx: Pick<CommandRuntimeContext, 'auth' | 'systemActor'>): boolean {
  return ctx.systemActor === true && !ctx.auth
}

/**
 * The approval claim on a `sales.quotes.create` command input, honoured only from a trusted
 * system caller. Any other caller's claim is ignored; a trusted caller's malformed claim throws.
 */
export function readTrustedQuoteApprovalClaim(
  input: unknown,
  ctx: Pick<CommandRuntimeContext, 'auth' | 'systemActor'>,
): QuoteApprovalClaim | null {
  if (!isTrustedSystemCommandContext(ctx)) return null
  const raw = input && typeof input === 'object' ? (input as { approvalClaim?: unknown }).approvalClaim : undefined
  if (raw === undefined || raw === null) return null
  return quoteApprovalClaimSchema.parse(raw)
}

/**
 * Reads a `customer_groups` purchase approval by DI name, without an import edge to that
 * package. With `transactionEm` the approval is read through the caller's transaction (the
 * factory); otherwise through the request-root service. `null` when `customer_groups` is not
 * registered, so a quote that requires approval fails closed.
 */
export function createQuoteApprovalLookup(
  container: SoftResolver,
  scope: ApprovalScope,
  transactionEm?: EntityManager,
): QuoteApprovalLookup | null {
  const reader = transactionEm
    ? tryResolve<ApprovalReaderFactory>(container, 'customerPurchaseApprovalServiceFactory')?.(transactionEm)
    : tryResolve<ApprovalReader>(container, 'customerPurchaseApprovalService')
  if (!reader) return null
  return async (approvalId) => {
    const view = await reader.getApproval({ scope, approvalId })
    if (!view) return null
    return {
      id: view.id,
      status: view.status,
      customerId: view.customerId,
      subjectType: view.subjectType,
      subjectId: view.subjectId,
      amountGross: view.amountGross,
    }
  }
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
