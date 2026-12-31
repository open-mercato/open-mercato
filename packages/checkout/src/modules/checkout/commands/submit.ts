import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { SalesAdjustmentDraft, SalesDocumentAmounts, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import type { SalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isDecimalInput } from '@open-mercato/shared/lib/decimal'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isValidPhoneNumber } from '@open-mercato/shared/lib/phone'
import {
  createMoney,
  moneyEquals,
  resolveCurrency,
  restoreMoney,
  type Currency,
  type Money,
  type MoneySnapshot,
} from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CheckoutLink, CheckoutSession } from '../data/entities'
import {
  checkoutSessionSubmitInputSchema,
  checkoutSubmitStepInputSchema,
  type CheckoutSessionSubmitInput,
} from '../data/validators'
import { emitCheckoutEvent } from '../events'
import { assertCartCheckoutViewAvailable, readCartCheckoutView, type CartCheckoutView } from '../lib/cartCheckoutView'
import { assertCartReadyForCheckout } from '../lib/cartSessionConsistency'
import { loadPricingInput, priceDelivery, toPricedOption } from '../lib/deliveryPricing'
import { notifyCheckoutAttentionRequired } from '../lib/opsNotification'
import { reserveCheckoutLinkSlot } from '../lib/payLinkCartSeed'
import { listSessionPaymentMethods, paymentMethodCode } from '../lib/paymentMethods'
import type { EvaluatedPromotion } from '../lib/promotionsDeliveryEvaluation'
import { writeSessionEvent } from '../lib/sessionEvents'
import { CHECKOUT_SESSION_STEPS, isStepComplete } from '../lib/sessionSteps'
import { readStoredQuotedTotals, readStoredShippingMethod, type ReadableQuotedTotals } from '../lib/sessionView'
import { releaseStaleCartHolder } from '../lib/staleCartHolder'
import { writeCheckpoint, type SubmitProgress } from '../lib/submitCheckpoints'
import {
  documentRefFor,
  executeCommand,
  joinTransaction,
  markSubmitFailure,
  readErrorCode,
  stockReservationKeyFor,
  submitError,
  submitInterruptedError,
  trustedPromotionsContext,
  trustedSubmitContext,
  withFailureAttempt,
  withSubmitTransaction,
  type SubmitScope,
  type SubmitStep,
} from '../lib/submitSupport'
import { assertCartSessionsAllowSubmit, CHECKOUT_SESSION_RESOURCE_KIND } from './session'

const logger = createLogger('checkout').child({ component: 'submit' })

const SUBMIT_TOTALS_FIELDS: Record<keyof SalesDocumentAmounts & `${string}Amount`, true> = {
  subtotalNetAmount: true,
  subtotalGrossAmount: true,
  discountTotalAmount: true,
  taxTotalAmount: true,
  shippingNetAmount: true,
  shippingGrossAmount: true,
  surchargeTotalAmount: true,
  grandTotalNetAmount: true,
  grandTotalGrossAmount: true,
  paidTotalAmount: true,
  refundedTotalAmount: true,
  outstandingAmount: true,
}

/** The 12 `SALES_DOCUMENT_AMOUNT_FIELDS` names, kept locally because `sales` is an optional peer (R2). */
export const SUBMIT_AMOUNT_FIELDS = Object.keys(SUBMIT_TOTALS_FIELDS) as Array<keyof typeof SUBMIT_TOTALS_FIELDS>

const PROCEEDING_CART_STATUSES = new Set(['active', 'abandoned'])
const CART_LOCK_DEFECT_CODES = new Set(['cart_lock_purpose_mismatch', 'invalid_lock_ttl_ms'])

type CheckoutLockCartService = {
  lock(input: {
    cartId: string
    tenantId: string
    organizationId: string
    checkoutSessionId: string
    checkoutAttempt: number
    purpose: 'order'
    request?: Request | null
  }): Promise<{ priceChanges?: Array<{ reason?: string }> | null }>
  getSalesSnapshot?(input: {
    cartId: string
    tenantId: string
    organizationId: string
    checkoutSessionId: string
    checkoutAttempt: number
  }): Promise<SubmitCartSnapshot>
}

type StatusEntryLookup = {
  resolveOrderStatusEntryId(params: SubmitScope & { value: 'draft' | 'confirmed' | 'canceled' }): Promise<string | null>
}

export type SubmitCartSnapshot = {
  lines: Array<{ cartLineId: string; snapshot: SalesLineSnapshot }>
  adjustments: SalesAdjustmentDraft[]
  appliedCodes: Array<{ codeId: string; codeString: string; promotionId: string }>
  totals: Record<string, unknown>
  currencyCode: string
}

export type SubmitPaymentMethod = { kind: string; providerKey: string | null; label: string | null }

/** Everything steps 3–6 need from steps 0–2, passed by the orchestrator (never persisted, no PII). */
export type SubmitLockResult = SubmitScope & {
  sessionId: string
  attempt: number
  cartId: string
  linkId: string | null
  currencyCode: string
  documentRef: string
  stockReservationKey: string
  statusEntries: { draft: string; canceled: string }
  channelId: string
  paymentMethod: SubmitPaymentMethod
  cart: { storeId: string | null; customerId: string | null; companyId: string | null }
  snapshot: Pick<SubmitCartSnapshot, 'lines' | 'adjustments' | 'appliedCodes'>
  pricing: {
    shippingAdjustment: SalesAdjustmentDraft
    deliveryDiscountAdjustment: SalesAdjustmentDraft | null
    documentTotals: SalesDocumentAmounts
    payableGross: MoneySnapshot
  }
  appliedPromotions: EvaluatedPromotion[]
  /** The entered codes' kinds from the pricing input; `promotions.code.use` needs them. */
  codeTypes: Record<string, 'static' | 'dynamic'>
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function precondition(status: number, code: string, message: string, details?: Record<string, unknown>): CrudHttpError {
  return submitError(status, code, message, { atStep: '0', compensate: false }, details)
}

function sessionNotOpen(): CrudHttpError {
  return precondition(409, 'session_not_open', 'checkout session is not open')
}

/** §7.1 check 2: the `Idempotency-Key` bounds; any other schema failure is the same `400`. */
function parseSubmitInput(rawInput: unknown): CheckoutSessionSubmitInput {
  const parsed = checkoutSessionSubmitInputSchema.safeParse(rawInput)
  if (parsed.success) return parsed.data
  const keyIssue = parsed.error.issues.some((issue) => issue.path[0] === 'idempotencyKey')
  if (keyIssue) throw precondition(400, 'idempotency_key_required', 'an Idempotency-Key of 16–128 characters is required')
  throw new CrudHttpError(400, { error: '[internal] invalid submit input', code: 'invalid_request' })
}

export function readExactAmount(totals: Record<string, unknown> | Partial<SalesDocumentAmounts> | null | undefined, field: string): string | null {
  if (!totals) return null
  const record = totals as Record<string, unknown>
  const exact = record[`${field}Exact`]
  if (typeof exact === 'string' && isDecimalInput(exact)) return exact
  const value = record[field]
  if (typeof value === 'string' && isDecimalInput(value)) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** The amount fields a totals record carries, whether as the float or the `<field>Exact` string. */
function presentAmountFields(totals: Record<string, unknown>): string[] {
  return SUBMIT_AMOUNT_FIELDS.filter((field) => field in totals || `${field}Exact` in totals)
}

/**
 * Exact Money comparison of `expected`'s amount fields (every one it carries, or `fields`) with
 * `actual`; a field missing on either side is a mismatch. Returns the differing fields.
 */
export function findTotalsMismatch(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  currency: Currency,
  fields: readonly string[] = presentAmountFields(expected),
): string[] {
  const mismatched: string[] = []
  for (const field of fields) {
    const left = readExactAmount(expected, field)
    const right = readExactAmount(actual, field)
    if (left === null || right === null || !moneyEquals(createMoney(left, currency), createMoney(right, currency))) {
      mismatched.push(field)
    }
  }
  return mismatched
}

function quotedMoney(value: string | MoneySnapshot, currency: Currency): Money {
  return typeof value === 'string' ? createMoney(value, currency) : restoreMoney(value)
}

async function resolveSubmitCurrency(container: AwilixContainer, session: CheckoutSession, scope: SubmitScope): Promise<Currency> {
  const stored = readStoredShippingMethod(session.shippingMethod)
  if (stored && typeof stored.cost !== 'string') return restoreMoney(stored.cost).currency
  return resolveCurrency(container, { code: session.currencyCode, ...scope })
}

function resolveSalesCalculation(container: AwilixContainer): SalesCalculationService {
  const service = tryResolve<SalesCalculationService>(container, 'salesCalculationService')
  if (!service || typeof service.calculateDocumentTotals !== 'function') {
    throw precondition(503, 'checkout_sessions_unavailable', 'salesCalculationService is not available')
  }
  return service
}

function resolveLockCartService(container: AwilixContainer): CheckoutLockCartService {
  const service = tryResolve<CheckoutLockCartService>(container, 'cartService')
  if (!service || typeof service.lock !== 'function' || typeof service.getSalesSnapshot !== 'function') {
    throw precondition(503, 'checkout_sessions_unavailable', 'cartService does not offer lock and getSalesSnapshot')
  }
  return service
}

async function resolveStatusEntries(
  container: AwilixContainer,
  scope: SubmitScope,
  session: CheckoutSession,
): Promise<{ draft: string; canceled: string }> {
  const lookup = tryResolve<StatusEntryLookup>(container, 'salesDocumentLookupService')
  const [draft, canceled] = lookup
    ? await Promise.all([
        lookup.resolveOrderStatusEntryId({ ...scope, value: 'draft' }),
        lookup.resolveOrderStatusEntryId({ ...scope, value: 'canceled' }),
      ])
    : [null, null]
  if (draft && canceled) return { draft, canceled }
  await notifyCheckoutAttentionRequired(container, {
    ...scope,
    sessionId: session.id,
    attempt: session.submitAttempt + 1,
    failureCode: 'order_status_entry_missing',
  })
  throw precondition(503, 'checkout_sessions_unavailable', 'the sales order status dictionary has no draft or canceled entry')
}

/** §7.1 check 3: the cart, its stale holder released, is active, not empty and not blocked by an earlier session. */
async function assertCartSubmittable(
  container: AwilixContainer,
  em: EntityManager,
  session: CheckoutSession,
  scope: SubmitScope,
): Promise<CartCheckoutView> {
  const read = await readCartCheckoutView(container, { cartId: session.cartId, ...scope })
  if (!read) throw precondition(409, 'cart_not_active', 'the cart no longer resolves')
  const view = await releaseStaleCartHolder(container, { cartId: session.cartId, view: read }, scope)
  if (view.status === 'locked') throw precondition(423, 'cart_locked', 'another checkout holds the cart')
  if (!PROCEEDING_CART_STATUSES.has(view.status)) throw precondition(409, 'cart_not_active', 'the cart is not active')
  await assertCartSessionsAllowSubmit(em, { ...scope, cartId: session.cartId })
  const pricingInput = await loadPricingInput(container, scope, session.cartId)
  if (pricingInput && pricingInput.lines.length === 0) {
    throw precondition(422, 'steps_incomplete', 'the cart is empty', { steps: ['cart'] })
  }
  return view
}

async function resolveLinkSalesChannelId(em: EntityManager, session: CheckoutSession, scope: SubmitScope): Promise<string | null> {
  if (!session.linkId) return null
  const link = await findOneWithDecryption(em, CheckoutLink, { id: session.linkId, ...scope, deletedAt: null }, undefined, scope)
  return link?.salesChannelId ?? null
}

type Preconditions = {
  session: CheckoutSession
  view: CartCheckoutView
  channelId: string
  paymentMethod: SubmitPaymentMethod
  statusEntries: { draft: string; canceled: string }
  quoted: ReadableQuotedTotals
}

/** §7.1 checks 1–7 and 11, then the draft/canceled entries: no side effect, nothing to undo. */
async function checkPreconditions(
  container: AwilixContainer,
  input: CheckoutSessionSubmitInput,
  scope: SubmitScope,
): Promise<Preconditions> {
  assertCartCheckoutViewAvailable(container)
  const em = (container.resolve('em') as EntityManager).fork()
  const session = await findOneWithDecryption(em, CheckoutSession, { id: input.sessionId, ...scope, deletedAt: null }, undefined, scope)
  if (!session) throw new CrudHttpError(404, { error: '[internal] checkout session not found' })

  if (session.status !== 'open' || !session.expiresAt || session.expiresAt.getTime() <= Date.now()) throw sessionNotOpen()
  await enforceCommandOptimisticLockWithGuards(container, {
    resourceKind: CHECKOUT_SESSION_RESOURCE_KIND,
    resourceId: session.id,
    current: session.updatedAt ?? null,
    expected: input.expectedUpdatedAt,
  })

  const view = await assertCartSubmittable(container, em, session, scope)

  const linkChannelId = view.salesChannelId ? null : await resolveLinkSalesChannelId(em, session, scope)
  const { salesChannelId } = await assertCartReadyForCheckout({
    container,
    cart: { ...view, salesChannelId: view.salesChannelId ?? linkChannelId, ...scope },
    session: { channel: session.channel, currencyCode: session.currencyCode, ...scope },
    request: input.request ?? null,
  })

  const incomplete = CHECKOUT_SESSION_STEPS.filter((step) => step !== 'review' && !isStepComplete(session, step))
  if (incomplete.length > 0) throw precondition(422, 'steps_incomplete', 'required steps are incomplete', { steps: incomplete })

  const methods = await listSessionPaymentMethods(container, scope, session)
  const method = methods.find((entry) => paymentMethodCode(entry) === session.paymentMethodCode)
  if (!method) throw precondition(422, 'payment_method_unavailable', 'the stored payment method is no longer offered')

  const quoted = readStoredQuotedTotals(session.quotedTotals)
  if (!quoted || toIso(quoted.cartUpdatedAt) !== toIso(view.updatedAt)) {
    throw precondition(409, 'price_changed', 'the totals were not computed for the current cart', { reasons: ['review_required'] })
  }

  const statusEntries = await resolveStatusEntries(container, scope, session)
  return {
    session,
    view,
    channelId: salesChannelId,
    paymentMethod: method.kind === 'gateway'
      ? { kind: method.kind, providerKey: method.providerKey, label: method.label }
      : { kind: method.kind, providerKey: null, label: null },
    statusEntries,
    quoted,
  }
}

type StepZeroRow = {
  status: string
  expires_at: Date | string | null
  updated_at: Date | string | null
  link_id: string | null
}

/**
 * §7.2 step 0, one transaction: the `open → submitting` CAS with fresh keys, the attempt row
 * (`in_flight`) and, for a pay-link session, the slot hold. A unique violation on the attempt's
 * key is `409 submit_in_progress`; a full link is `409 link_usage_limit_reached`. Either rolls
 * the whole step back and the session stays `open`.
 */
async function startAttempt(
  container: AwilixContainer,
  input: CheckoutSessionSubmitInput,
  scope: SubmitScope,
): Promise<number> {
  const em = container.resolve('em') as EntityManager
  try {
    return await withSubmitTransaction(em, async (trx) => {
      const rows = await trx.execute<StepZeroRow[]>(
        `SELECT status, expires_at, updated_at, link_id
           FROM checkout_sessions
          WHERE id = ? AND tenant_id = ? AND organization_id = ? AND deleted_at IS NULL
          FOR UPDATE`,
        [input.sessionId, scope.tenantId, scope.organizationId],
      )
      const row = Array.isArray(rows) ? rows[0] : undefined
      if (!row) throw new CrudHttpError(404, { error: '[internal] checkout session not found' })
      const expiresAt = row.expires_at ? new Date(row.expires_at) : null
      if (row.status !== 'open' || !expiresAt || expiresAt.getTime() <= Date.now()) throw sessionNotOpen()
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: CHECKOUT_SESSION_RESOURCE_KIND,
        resourceId: input.sessionId,
        current: row.updated_at ? new Date(row.updated_at) : null,
        expected: input.expectedUpdatedAt,
      })
      const started = await trx.execute<Array<{ submit_attempt: number }>>(
        `UPDATE checkout_sessions
            SET status = 'submitting',
                submit_attempt = submit_attempt + 1,
                submit_idempotency_key = ?,
                stock_reservation_key = 'checkout:' || id::text || ':' || (submit_attempt + 1)::text || ':stock',
                credit_reservation_key = 'checkout:' || id::text || ':' || (submit_attempt + 1)::text || ':credit',
                submit_started_at = clock_timestamp(),
                submit_progress = NULL,
                failure_code = NULL,
                failure_detail = NULL,
                outcome_kind = 'order',
                updated_at = clock_timestamp()
          WHERE id = ? AND tenant_id = ? AND organization_id = ? AND status = 'open'
          RETURNING submit_attempt`,
        [input.idempotencyKey, input.sessionId, scope.tenantId, scope.organizationId],
      )
      const attempt = Array.isArray(started) ? Number(started[0]?.submit_attempt) : Number.NaN
      if (!Number.isInteger(attempt) || attempt < 1) throw sessionNotOpen()
      await trx.execute(
        `INSERT INTO checkout_session_attempts
           (organization_id, tenant_id, session_id, attempt, idempotency_key, outcome, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'in_flight', clock_timestamp(), clock_timestamp())`,
        [scope.organizationId, scope.tenantId, input.sessionId, attempt, input.idempotencyKey],
      )
      if (row.link_id) {
        await reserveCheckoutLinkSlot(trx, {
          link: { id: row.link_id, ...scope },
          sessionId: input.sessionId,
          attempt,
        })
      }
      return attempt
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw precondition(409, 'submit_in_progress', 'this Idempotency-Key already started an attempt')
    }
    throw markSubmitFailure(error, { atStep: '0', compensate: false })
  }
}

async function emitSubmitted(scope: SubmitScope, session: CheckoutSession, attempt: number): Promise<void> {
  try {
    await emitCheckoutEvent('checkout.session.submitted', {
      ...scope,
      sessionId: session.id,
      cartId: session.cartId,
      attempt,
      paymentMethodCode: session.paymentMethodCode ?? null,
    })
  } catch (error) {
    reportTelemetryError(error, { module: 'checkout', code: 'checkout.submitted_event_failed', attributes: { sessionId: session.id, attempt } })
  }
}

function priceChangeReasons(priceChanges: Array<{ reason?: string }>): string[] {
  const reasons = new Set<string>()
  for (const change of priceChanges) reasons.add(typeof change.reason === 'string' && change.reason ? change.reason : 'review_required')
  return Array.from(reasons)
}

/**
 * §7.2 step 1: the attempt-scoped lock with `purpose: 'order'` and, for a storefront cart, the
 * buyer's request. The cart's refusals pass through; its two defect codes answer `500`. A
 * `locked` checkpoint that matches no row means recovery reopened the attempt meanwhile: this
 * caller unlocks with its own pair and answers `409 submit_interrupted` (§6).
 */
async function lockCart(
  container: AwilixContainer,
  cartService: CheckoutLockCartService,
  scope: SubmitScope,
  session: CheckoutSession,
  attempt: number,
  request: Request | null,
): Promise<void> {
  let priceChanges: Array<{ reason?: string }> = []
  try {
    const locked = await cartService.lock({
      cartId: session.cartId,
      ...scope,
      checkoutSessionId: session.id,
      checkoutAttempt: attempt,
      purpose: 'order',
      ...(session.channel === 'storefront' && request ? { request } : {}),
    })
    priceChanges = Array.isArray(locked?.priceChanges) ? locked.priceChanges : []
  } catch (error) {
    const code = readErrorCode(error)
    if (code && CART_LOCK_DEFECT_CODES.has(code)) {
      reportTelemetryError(error, { module: 'checkout', code: 'checkout.cart_lock_defect', attributes: { sessionId: session.id, attempt, cartCode: code } })
      throw submitError(500, null, 'the cart refused the checkout lock input', { atStep: '1', compensate: true })
    }
    throw markSubmitFailure(error, { atStep: '1', compensate: true })
  }
  if (priceChanges.length > 0) {
    throw submitError(409, 'price_changed', 'the cart re-priced on lock', { atStep: '1', compensate: true }, {
      reasons: priceChangeReasons(priceChanges),
      priceChanges,
    })
  }
  const em = (container.resolve('em') as EntityManager).fork()
  const won = await writeCheckpoint(em, scope, {
    sessionId: session.id,
    attempt,
    eligibleStatuses: ['submitting'],
    expectedPrior: [null],
    set: { submitProgress: 'locked' },
  })
  if (!won) {
    try {
      await (tryResolve<{ unlock: (input: Record<string, unknown>) => Promise<unknown> }>(container, 'cartService'))?.unlock({
        cartId: session.cartId,
        ...scope,
        checkoutSessionId: session.id,
        checkoutAttempt: attempt,
      })
    } catch (error) {
      if (!(isCrudHttpError(error) && error.status === 404)) {
        reportTelemetryError(error, { module: 'checkout', code: 'checkout.stale_lock_unlock_failed', attributes: { sessionId: session.id, attempt } })
      }
    }
    throw submitInterruptedError('1')
  }
  await writeSessionEvent(em, {
    ...scope,
    sessionId: session.id,
    kind: 'cart_locked',
    actor: 'system',
    payload: { attempt, cartId: session.cartId, purpose: 'order' },
  })
}

function promotionIdsWithEffect(appliedPromotions: EvaluatedPromotion[], type: string): Set<string> {
  const ids = new Set<string>()
  for (const applied of appliedPromotions) {
    if (applied.effects.some((effect) => effect.type === type)) ids.add(applied.promotionId)
  }
  return ids
}

/**
 * D-CH4-3: the submit-time evaluation must apply the promotions the locked snapshot carries. A
 * cart-level promotion the evaluation applies but the snapshot lacks is newly eligible; one on
 * the snapshot (adjustment or applied code) the evaluation no longer applies has dropped out.
 * Line-level and gift effects are not on the snapshot's adjustments; the lock's re-price owns
 * them, so only cart-level and code-backed ones are compared.
 */
function snapshotPromotionIds(snapshot: SubmitCartSnapshot): Set<string> {
  const ids = new Set<string>()
  for (const adjustment of snapshot.adjustments) if (adjustment.promotionId) ids.add(adjustment.promotionId)
  for (const code of snapshot.appliedCodes) if (code.promotionId) ids.add(code.promotionId)
  return ids
}

function promotionsDiffer(snapshot: SubmitCartSnapshot, appliedPromotions: EvaluatedPromotion[]): boolean {
  const onSnapshot = snapshotPromotionIds(snapshot)
  const evaluated = new Set(appliedPromotions.map((applied) => applied.promotionId))
  for (const applied of appliedPromotions) {
    const cartLevel = applied.effects.some((effect) => effect.type === 'CART_DISCOUNT')
    if (cartLevel && !onSnapshot.has(applied.promotionId)) return true
  }
  for (const promotionId of onSnapshot) if (!evaluated.has(promotionId)) return true
  return false
}

type PricedSubmit = {
  snapshot: SubmitCartSnapshot
  pricing: SubmitLockResult['pricing']
  appliedPromotions: EvaluatedPromotion[]
  codeTypes: SubmitLockResult['codeTypes']
}

function totalsContext(scope: SubmitScope, sessionId: string, currency: Currency) {
  return {
    ...scope,
    currencyCode: currency.code,
    amountDecimalPlaces: currency.decimalPlaces,
    metadata: { source: 'checkout', checkoutSessionId: sessionId },
  }
}

/**
 * §7.2 step 2. (a) The snapshot behind `Cart.totals` must reproduce them through `sales`; a
 * mismatch is `500 totals_mismatch` before any document exists. (b, c) The stored delivery
 * method is priced again over the locked cart, with one promotions evaluation (D-CH4-3). (d) The
 * goods, delivery, discount and payable amounts must equal what the buyer was quoted.
 */
async function priceLockedCart(
  container: AwilixContainer,
  cartService: CheckoutLockCartService,
  scope: SubmitScope,
  session: CheckoutSession,
  attempt: number,
  quoted: ReadableQuotedTotals,
): Promise<PricedSubmit> {
  const snapshot = await cartService.getSalesSnapshot?.({
    cartId: session.cartId,
    ...scope,
    checkoutSessionId: session.id,
    checkoutAttempt: attempt,
  })
  if (!snapshot) throw submitError(503, 'checkout_sessions_unavailable', 'cartService does not offer getSalesSnapshot', { atStep: '2', compensate: true })
  if (snapshot.lines.length === 0) {
    throw submitError(422, 'steps_incomplete', 'the cart is empty', { atStep: '2', compensate: true }, { steps: ['cart'] })
  }
  const currency = await resolveSubmitCurrency(container, session, scope)
  const sales = resolveSalesCalculation(container)
  const recomputed = await sales.calculateDocumentTotals({
    documentKind: 'order',
    lines: snapshot.lines.map((line) => line.snapshot),
    adjustments: snapshot.adjustments,
    context: totalsContext(scope, session.id, currency),
  })
  const selfCheck = findTotalsMismatch(snapshot.totals, recomputed.totals as Record<string, unknown>, currency)
  if (selfCheck.length > 0) {
    logger.error('the cart snapshot does not reproduce the cart totals', { sessionId: session.id, attempt, fields: selfCheck })
    throw submitError(500, 'totals_mismatch', 'the cart snapshot does not reproduce the cart totals', { atStep: '2', compensate: true, notify: true })
  }

  const stored = readStoredShippingMethod(session.shippingMethod)
  const pricingInput = await loadPricingInput(container, scope, session.cartId)
  if (!stored || !pricingInput) {
    throw submitError(409, 'price_changed', 'the delivery cannot be priced again', { atStep: '2', compensate: true }, { reasons: ['review_required'] })
  }
  const price = await priceDelivery(container, {
    pricingInput: { ...pricingInput, lines: snapshot.lines, adjustments: snapshot.adjustments },
    option: toPricedOption(stored, currency),
    currency,
    scope: { ...scope, sessionId: session.id },
  })
  if (!price.quotedTotals || !price.documentTotals) {
    throw submitError(409, 'price_changed', 'the delivery cannot be priced again', { atStep: '2', compensate: true }, { reasons: ['review_required'] })
  }

  const reasons: string[] = []
  if (!moneyEquals(restoreMoney(price.quotedTotals.deliveryCost), quotedMoney(quoted.deliveryCost, currency))) reasons.push('delivery_changed')
  const discountChanged = !moneyEquals(restoreMoney(price.quotedTotals.deliveryDiscount), quotedMoney(quoted.deliveryDiscount, currency))
  const promotionsChanged = price.promotionsStatus === 'evaluated' && promotionsDiffer(snapshot, price.appliedPromotions)
  if (discountChanged || promotionsChanged) reasons.push('promotion_newly_eligible')
  if (price.promotionsStatus === 'failed' && snapshotPromotionIds(snapshot).size > 0 && reasons.length === 0) reasons.push('review_required')
  if (
    !moneyEquals(restoreMoney(price.quotedTotals.goodsGross), quotedMoney(quoted.goodsGross, currency))
    || !moneyEquals(restoreMoney(price.quotedTotals.payableGross), quotedMoney(quoted.payableGross, currency))
  ) {
    if (reasons.length === 0) reasons.push('review_required')
  }
  if (reasons.length > 0) {
    throw submitError(409, 'price_changed', 'the totals differ from the quoted totals', { atStep: '2', compensate: true }, { reasons })
  }

  return {
    snapshot,
    pricing: {
      shippingAdjustment: price.shippingAdjustment,
      deliveryDiscountAdjustment: price.deliveryDiscountAdjustment,
      documentTotals: price.documentTotals,
      payableGross: price.quotedTotals.payableGross,
    },
    appliedPromotions: price.appliedPromotions,
    codeTypes: Object.fromEntries(pricingInput.promotion.codes.map((code) => [code.id, code.type])),
  }
}

/**
 * `checkout.session.lock` (§11): §7.1 preconditions, then §7.2 steps 0–2. Every failure after
 * step 0 is marked for the orchestrator's compensation; step 0 itself rolls back.
 */
const lockSessionCommand: CommandHandler<unknown, SubmitLockResult> = {
  id: 'checkout.session.lock',
  isUndoable: false,
  async execute(rawInput, ctx: CommandRuntimeContext) {
    const input = parseSubmitInput(rawInput)
    const scope: SubmitScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const container = ctx.container as AwilixContainer
    const pre = await checkPreconditions(container, input, scope)
    const cartService = resolveLockCartService(container)

    const attempt = await startAttempt(container, input, scope)
    await emitSubmitted(scope, pre.session, attempt)

    try {
      await lockCart(container, cartService, scope, pre.session, attempt, input.request ?? null)
      const locked = await readCartCheckoutView(container, { cartId: pre.session.cartId, ...scope })
      const priced = await priceLockedCart(container, cartService, scope, pre.session, attempt, pre.quoted)
      return {
        ...scope,
        sessionId: pre.session.id,
        attempt,
        cartId: pre.session.cartId,
        linkId: pre.session.linkId ?? null,
        currencyCode: pre.session.currencyCode,
        documentRef: documentRefFor(pre.session.id, attempt),
        stockReservationKey: stockReservationKeyFor(pre.session.id, attempt),
        statusEntries: pre.statusEntries,
        channelId: pre.channelId,
        paymentMethod: pre.paymentMethod,
        cart: {
          storeId: (locked ?? pre.view).storeId ?? null,
          customerId: (locked ?? pre.view).customerId ?? null,
          companyId: (locked ?? pre.view).companyId ?? null,
        },
        snapshot: { lines: priced.snapshot.lines, adjustments: priced.snapshot.adjustments, appliedCodes: priced.snapshot.appliedCodes },
        pricing: priced.pricing,
        appliedPromotions: priced.appliedPromotions,
        codeTypes: priced.codeTypes,
      }
    } catch (error) {
      throw withFailureAttempt(error, attempt, { atStep: '2', compensate: true })
    }
  },
}

registerCommand(lockSessionCommand)

export type SubmitStepInput = { lock: SubmitLockResult }

/** The §11 step input: the attempt identity (validated) and the facts `checkout.session.lock` returned. */
function readStepInput(rawInput: unknown): SubmitLockResult {
  const lock = (rawInput as Partial<SubmitStepInput> | null)?.lock
  if (!lock) throw new CrudHttpError(400, { error: '[internal] a submit step needs the lock result', code: 'invalid_request' })
  checkoutSubmitStepInputSchema.parse({
    sessionId: lock.sessionId,
    tenantId: lock.tenantId,
    organizationId: lock.organizationId,
    attempt: lock.attempt,
  })
  return lock
}

function scopeOf(lock: SubmitLockResult): SubmitScope {
  return { tenantId: lock.tenantId, organizationId: lock.organizationId }
}

export type ReservationItem = { catalogProductId: string; catalogVariantId: string | null; quantity: number }

/** §7.2 step 3: one item per (product, variant); the quantities of repeated lines are summed. */
export function buildReservationItems(lines: Array<{ snapshot: SalesLineSnapshot }>): ReservationItem[] {
  const byKey = new Map<string, ReservationItem>()
  for (const { snapshot } of lines) {
    if (!snapshot.productId) continue
    const key = `${snapshot.productId}:${snapshot.productVariantId ?? ''}`
    const existing = byKey.get(key)
    const quantity = Number(snapshot.quantity)
    if (existing) existing.quantity = Number((existing.quantity + quantity).toFixed(4))
    else byKey.set(key, { catalogProductId: snapshot.productId, catalogVariantId: snapshot.productVariantId ?? null, quantity })
  }
  return Array.from(byKey.values())
}

export const STOCK_RESERVATION_TTL_SECONDS = 900

type ReserveResult = {
  reserved: boolean
  reservationId: string | null
  status: string
  lines: Array<{ catalogProductId: string; catalogVariantId: string | null; outcome: string }>
  shortfall: Array<{ catalogProductId: string; catalogVariantId: string | null; requested: number; available: number }>
}

export type SubmitStockResult = { reservationId: string | null; status: string; skipped: boolean }

async function writeStepCheckpoint(
  em: EntityManager,
  lock: SubmitLockResult,
  atStep: SubmitStep,
  expectedPrior: SubmitProgress,
  set: Parameters<typeof writeCheckpoint>[2]['set'],
): Promise<void> {
  const won = await writeCheckpoint(em, scopeOf(lock), {
    sessionId: lock.sessionId,
    attempt: lock.attempt,
    eligibleStatuses: ['submitting'],
    expectedPrior: [expectedPrior],
    set,
  })
  if (!won) throw submitInterruptedError(atStep)
}

/**
 * `checkout.session.reserveStock` (§11, §7.2 step 3). The reserve and the `stock_reserved`
 * checkpoint share one transaction: a shortfall, or a checkpoint lost to recovery, rolls the
 * hold back with it. Without `availability` the step is skipped (every line `not_tracked`).
 */
const reserveStockCommand: CommandHandler<unknown, SubmitStockResult> = {
  id: 'checkout.session.reserveStock',
  isUndoable: false,
  async execute(rawInput, ctx: CommandRuntimeContext) {
    const lock = readStepInput(rawInput)
    const scope = scopeOf(lock)
    const container = ctx.container as AwilixContainer
    const em = container.resolve('em') as EntityManager
    const items = buildReservationItems(lock.snapshot.lines)
    const availabilityPresent = Boolean(tryResolve(container, 'policyResolutionService'))
    try {
      return await withSubmitTransaction(em, async (trx) => {
        let outcome: SubmitStockResult = { reservationId: null, status: 'not_tracked', skipped: true }
        if (availabilityPresent && items.length > 0) {
          const reserved = await executeCommand<Record<string, unknown>, ReserveResult>(
            container,
            'availability.reserve',
            {
              ...scope,
              storeId: lock.cart.storeId,
              items,
              sourceType: 'checkout',
              sourceId: lock.sessionId,
              idempotencyKey: lock.stockReservationKey,
              ttlSeconds: STOCK_RESERVATION_TTL_SECONDS,
            },
            joinTransaction(trustedSubmitContext(container, scope, 'checkout.submit'), trx),
          )
          if (reserved.shortfall.length > 0) {
            throw submitError(409, 'stock_shortfall', 'some lines are short of stock', { atStep: '3', compensate: true }, {
              lines: reserved.shortfall,
            })
          }
          outcome = { reservationId: reserved.reservationId, status: reserved.status, skipped: false }
        }
        await writeStepCheckpoint(trx, lock, '3', 'locked', { submitProgress: 'stock_reserved' })
        await writeSessionEvent(trx, {
          ...scope,
          sessionId: lock.sessionId,
          kind: 'stock_reserved',
          actor: 'system',
          payload: { attempt: lock.attempt, ...outcome },
        })
        return outcome
      })
    } catch (error) {
      throw markSubmitFailure(error, { atStep: '3', compensate: true })
    }
  },
}

registerCommand(reserveStockCommand)

type CartUnlockService = {
  unlock?(input: { cartId: string; tenantId: string; organizationId: string; checkoutSessionId: string; checkoutAttempt: number }): Promise<unknown>
}

export type HoldReleaseOutcome = { action: 'release_stock' | 'unlock_cart'; ok: boolean; error?: unknown }

/**
 * §7.3 keyed releases: the attempt's stock hold by its key (a no-op when nothing is held) and the
 * cart lock with this attempt's pair only (`404` means it is already gone). Neither throws.
 */
export async function releaseAttemptHolds(
  container: AwilixContainer,
  lock: Pick<SubmitLockResult, 'tenantId' | 'organizationId' | 'sessionId' | 'attempt' | 'cartId' | 'stockReservationKey'>,
  reason: string,
): Promise<HoldReleaseOutcome[]> {
  const scope = { tenantId: lock.tenantId, organizationId: lock.organizationId }
  const outcomes: HoldReleaseOutcome[] = []
  if (tryResolve(container, 'policyResolutionService')) {
    try {
      await executeCommand(
        container,
        'availability.release',
        { ...scope, idempotencyKey: lock.stockReservationKey, reason },
        trustedSubmitContext(container, scope, 'checkout.submit'),
      )
      outcomes.push({ action: 'release_stock', ok: true })
    } catch (error) {
      reportTelemetryError(error, { module: 'checkout', code: 'checkout.stock_release_failed', attributes: { sessionId: lock.sessionId, attempt: lock.attempt } })
      outcomes.push({ action: 'release_stock', ok: false, error })
    }
  }
  const cartService = tryResolve<CartUnlockService>(container, 'cartService')
  if (cartService && typeof cartService.unlock === 'function') {
    try {
      await cartService.unlock({ cartId: lock.cartId, ...scope, checkoutSessionId: lock.sessionId, checkoutAttempt: lock.attempt })
      outcomes.push({ action: 'unlock_cart', ok: true })
    } catch (error) {
      if (isCrudHttpError(error) && error.status === 404) {
        outcomes.push({ action: 'unlock_cart', ok: true })
      } else {
        reportTelemetryError(error, { module: 'checkout', code: 'checkout.cart_unlock_failed', attributes: { sessionId: lock.sessionId, attempt: lock.attempt } })
        outcomes.push({ action: 'unlock_cart', ok: false, error })
      }
    }
  }
  return outcomes
}

type SalesDocumentLookup = {
  findDocumentByCreationKey(params: SubmitScope & { creationKey: string }): Promise<{
    documentKind: 'order' | 'quote'
    state: 'created' | 'removed' | 'retired'
    document: {
      id: string
      number: string
      totals: Record<string, string | undefined>
      lines: Array<{ id: string; cartLineId: string | null }>
    } | null
  } | null>
}

export type SubmitDocumentResult = {
  salesOrderId: string
  orderNumber: string | null
  duplicate: boolean
  reused: boolean
  lineMap: Array<{ cartLineId: string; salesOrderLineId: string }>
}

type SessionDocumentFields = Pick<
  CheckoutSession,
  'email' | 'phone' | 'shippingAddress' | 'billingAddress' | 'billingSameAsShipping' | 'shippingMethod' | 'paymentMethodCode' | 'currencyCode'
>

function readAddressText(address: Record<string, unknown> | null | undefined, key: 'name' | 'companyName'): string | null {
  const value = address?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** §7.2 field mapping: `customerSnapshot.customer`, the keys `sales` reads for the buyer (#8413). */
export function buildCustomerSnapshot(session: SessionDocumentFields, sessionId: string): { customer: Record<string, string> } {
  const billing = session.billingSameAsShipping ? session.shippingAddress : session.billingAddress
  const customer: Record<string, string> = {}
  const displayName = readAddressText(billing, 'name') ?? readAddressText(billing, 'companyName')
  if (displayName) customer.displayName = displayName
  if (session.email) customer.primaryEmail = session.email
  const phone = session.phone?.trim()
  if (phone && isValidPhoneNumber(phone)) customer.primaryPhone = phone
  else if (phone) logger.warn('the session phone does not pass the sales phone check and is left off the order', { sessionId })
  return { customer }
}

function withCartLineId(line: { cartLineId: string; snapshot: SalesLineSnapshot }): SalesLineSnapshot {
  const metadata = line.snapshot.metadata && typeof line.snapshot.metadata === 'object' ? line.snapshot.metadata : {}
  return { ...line.snapshot, metadata: { ...metadata, cartLineId: line.cartLineId } }
}

const EXACT_SUFFIX = 'Exact'

/**
 * `sales.orders.create` reads an omitted key where it reads no value: its header and adjustment
 * schemas refuse `null`, and its line schema coerces a `null` amount to `0`. It keeps the exact
 * digits of an amount only next to a number copy of the same field (`withExactAmounts`), so an
 * exact-only amount (the delivery drafts) gains its number copy here.
 */
export function toSalesCreatePayload(item: object): Record<string, unknown> {
  const present = Object.entries(item).filter(([, value]) => value !== null && value !== undefined)
  const payload: Record<string, unknown> = Object.fromEntries(present)
  for (const [key, value] of present) {
    if (!key.endsWith(EXACT_SUFFIX) || typeof value !== 'string') continue
    const field = key.slice(0, -EXACT_SUFFIX.length)
    if (payload[field] === undefined) payload[field] = Number(value)
  }
  return payload
}

/** §7.2 step 5b: the `sales.orders.create` input for this attempt. */
export function buildOrderCreateInput(lock: SubmitLockResult, session: SessionDocumentFields): Record<string, unknown> {
  const adjustments = [...lock.snapshot.adjustments, lock.pricing.shippingAdjustment]
  if (lock.pricing.deliveryDiscountAdjustment) adjustments.push(lock.pricing.deliveryDiscountAdjustment)
  const stored = readStoredShippingMethod(session.shippingMethod)
  return toSalesCreatePayload({
    tenantId: lock.tenantId,
    organizationId: lock.organizationId,
    creationKey: lock.documentRef,
    externalReference: lock.documentRef,
    suppressStaffNotification: true,
    statusEntryId: lock.statusEntries.draft,
    channelId: lock.channelId,
    currencyCode: session.currencyCode,
    customerEntityId: lock.cart.companyId ?? lock.cart.customerId,
    customerSnapshot: buildCustomerSnapshot(session, lock.sessionId),
    billingAddressSnapshot: session.billingSameAsShipping ? session.shippingAddress : session.billingAddress,
    shippingAddressSnapshot: session.shippingAddress,
    shippingMethodCode: stored?.deliveryMethodCode,
    shippingMethodSnapshot: session.shippingMethod,
    paymentMethodCode: session.paymentMethodCode,
    paymentMethodSnapshot: lock.paymentMethod,
    metadata: { sourceModule: 'checkout', checkoutSessionId: lock.sessionId, checkoutAttempt: lock.attempt },
    lines: lock.snapshot.lines.map((line) => toSalesCreatePayload(withCartLineId(line))),
    adjustments: adjustments.map(toSalesCreatePayload),
  })
}

function resolveDocumentLookup(container: AwilixContainer): SalesDocumentLookup {
  const lookup = tryResolve<SalesDocumentLookup>(container, 'salesDocumentLookupService')
  if (!lookup || typeof lookup.findDocumentByCreationKey !== 'function') {
    throw submitError(503, 'checkout_sessions_unavailable', 'salesDocumentLookupService is not available', { atStep: '5a', compensate: true })
  }
  return lookup
}

async function readCreatedOrder(lookup: SalesDocumentLookup, lock: SubmitLockResult) {
  const found = await lookup.findDocumentByCreationKey({ ...scopeOf(lock), creationKey: lock.documentRef })
  if (!found || found.documentKind !== 'order' || found.state !== 'created' || !found.document) return null
  return found.document
}

type OrderCreateOutcome = { orderId: string; duplicate: boolean }

/**
 * §7.2 step 5b. `409 document_creation_key_retired`: recovery retired the key and reopened the
 * attempt, so no order exists or can exist for it; the attempt's own holds are released and the
 * buyer is told to resubmit. `409 document_creation_key_conflict` (a quote holds the key) is a
 * defect. Any other failure after the dispatch may have created the order, so compensation
 * retires the key first.
 */
async function createOrder(container: AwilixContainer, lock: SubmitLockResult, session: SessionDocumentFields): Promise<OrderCreateOutcome> {
  const scope = scopeOf(lock)
  try {
    const created = await executeCommand<Record<string, unknown>, { orderId: string; duplicate?: boolean }>(
      container,
      'sales.orders.create',
      buildOrderCreateInput(lock, session),
      trustedSubmitContext(container, scope, 'checkout.submit'),
    )
    return { orderId: created.orderId, duplicate: created.duplicate === true }
  } catch (error) {
    const code = readErrorCode(error)
    if (code === 'document_creation_key_retired') {
      await releaseAttemptHolds(container, lock, 'submit_interrupted')
      throw submitInterruptedError('5b')
    }
    if (code === 'document_creation_key_conflict') {
      reportTelemetryError(error, { module: 'checkout', code: 'checkout.document_creation_key_conflict', attributes: { sessionId: lock.sessionId, attempt: lock.attempt } })
      throw submitError(500, null, 'another document holds this attempt\'s creation key', {
        atStep: '5b',
        compensate: true,
        notify: true,
        failureCode: 'document_creation_key_conflict',
      })
    }
    throw markSubmitFailure(error, { atStep: '5b', compensate: true, createDispatched: true })
  }
}

/** §7.2 step 5c: every amount of the persisted order equals the priced document totals, and the payable. */
function persistedTotalsMismatch(lock: SubmitLockResult, totals: Record<string, string | undefined>): string[] {
  const payable = restoreMoney(lock.pricing.payableGross)
  const mismatched = findTotalsMismatch(lock.pricing.documentTotals as unknown as Record<string, unknown>, totals, payable.currency, SUBMIT_AMOUNT_FIELDS)
  const grandTotal = readExactAmount(totals, 'grandTotalGrossAmount')
  if (grandTotal === null || !moneyEquals(createMoney(grandTotal, payable.currency), payable)) {
    if (!mismatched.includes('grandTotalGrossAmount')) mismatched.push('grandTotalGrossAmount')
  }
  return mismatched
}

/**
 * `checkout.session.createDocument` (§11, §7.2 steps 5a–5e): one order per attempt, decided by
 * the document creation key. The read is a shortcut only; the create's key decides.
 */
const createDocumentCommand: CommandHandler<unknown, SubmitDocumentResult> = {
  id: 'checkout.session.createDocument',
  isUndoable: false,
  async execute(rawInput, ctx: CommandRuntimeContext) {
    const lock = readStepInput(rawInput)
    const scope = scopeOf(lock)
    const container = ctx.container as AwilixContainer
    const em = container.resolve('em') as EntityManager
    const lookup = resolveDocumentLookup(container)

    let order = await readCreatedOrder(lookup, lock)
    let duplicate = false
    const reused = Boolean(order)
    if (!order) {
      const session = await findOneWithDecryption(em.fork(), CheckoutSession, { id: lock.sessionId, ...scope, deletedAt: null }, undefined, scope)
      if (!session) throw submitInterruptedError('5b')
      const created = await createOrder(container, lock, session)
      duplicate = created.duplicate
      order = await readCreatedOrder(lookup, lock)
      if (!order || order.id !== created.orderId) {
        throw submitError(500, null, 'the created order does not read back by its creation key', {
          atStep: '5c',
          compensate: true,
          createDispatched: true,
          salesOrderId: created.orderId,
          notify: true,
          failureCode: 'document_unreadable',
        })
      }
    }
    const salesOrderId = order.id

    const mismatched = persistedTotalsMismatch(lock, order.totals)
    if (mismatched.length > 0) {
      logger.error('the persisted order totals differ from the priced totals', { sessionId: lock.sessionId, attempt: lock.attempt, fields: mismatched })
      throw submitError(500, 'totals_mismatch', 'the persisted order totals differ from the priced totals', {
        atStep: '5c',
        compensate: true,
        notify: true,
        salesOrderId,
      })
    }

    const lineMap: SubmitDocumentResult['lineMap'] = []
    for (const { cartLineId } of lock.snapshot.lines) {
      const documentLine = order.lines.find((entry) => entry.cartLineId === cartLineId)
      if (!documentLine) {
        throw submitError(500, null, 'a cart line has no order line', {
          atStep: '5d',
          compensate: true,
          notify: true,
          salesOrderId,
          failureCode: 'document_line_missing',
        })
      }
      lineMap.push({ cartLineId, salesOrderLineId: documentLine.id })
    }

    try {
      await withSubmitTransaction(em, async (trx) => {
        await writeStepCheckpoint(trx, lock, '5e', 'stock_reserved', { submitProgress: 'document_created', salesOrderId })
        await writeSessionEvent(trx, {
          ...scope,
          sessionId: lock.sessionId,
          kind: 'document_created',
          actor: 'system',
          payload: { attempt: lock.attempt, salesOrderId, duplicate, reused },
        })
      })
    } catch (error) {
      throw markSubmitFailure(error, { atStep: '5e', compensate: true, salesOrderId })
    }
    return { salesOrderId, orderNumber: order.number ?? null, duplicate, reused, lineMap }
  },
}

registerCommand(createDocumentCommand)

export type SubmitFinalizeInput = SubmitStepInput & { stock: SubmitStockResult; document: SubmitDocumentResult }

export type SubmitFinalizeResult = { status: 'finalized'; promotionIds: string[]; codeIds: string[] }

type CommitResult = {
  status: 'committed' | 'recovered' | 'stock_lost'
  shortfall: Array<{ catalogProductId: string; catalogVariantId: string | null; requested: number; available: number }>
}

/** §7.2 step 6c: each distinct applied code once, in ascending `codeId` order (a stable lock order). */
export function distinctAppliedCodes(codes: SubmitLockResult['snapshot']['appliedCodes']) {
  const byId = new Map<string, SubmitLockResult['snapshot']['appliedCodes'][number]>()
  for (const code of codes) if (!byId.has(code.codeId)) byId.set(code.codeId, code)
  return Array.from(byId.values()).sort((left, right) => (left.codeId < right.codeId ? -1 : left.codeId > right.codeId ? 1 : 0))
}

function promotionUnavailable(salesOrderId: string, details?: Record<string, unknown>): CrudHttpError {
  return submitError(409, 'promotion_unavailable', 'a promotion can no longer be applied', {
    atStep: '6c',
    compensate: true,
    salesOrderId,
  }, details)
}

/**
 * `checkout.session.finalize` (§11, §7.2 steps 6a and 6c), the order outcome before payment.
 * 6a commits the stock hold to the order; `stock_lost` cancels the order. 6c is one transaction
 * under the attempt's checkpoint predicate (§7.5): usage for the evaluated promotions first,
 * then each code once, then the `finalized` checkpoint. A refused code or an exceeded budget
 * rolls all of 6c back, so no promotion write survives a cancelled order.
 */
const finalizeCommand: CommandHandler<unknown, SubmitFinalizeResult> = {
  id: 'checkout.session.finalize',
  isUndoable: false,
  async execute(rawInput, ctx: CommandRuntimeContext) {
    const lock = readStepInput(rawInput)
    const { stock, document } = rawInput as SubmitFinalizeInput
    const scope = scopeOf(lock)
    const container = ctx.container as AwilixContainer
    const em = container.resolve('em') as EntityManager
    const salesOrderId = document.salesOrderId
    const trusted = trustedSubmitContext(container, scope, 'checkout.submit')

    if (!stock.skipped && tryResolve(container, 'policyResolutionService')) {
      let committed: CommitResult
      try {
        committed = await executeCommand<Record<string, unknown>, CommitResult>(
          container,
          'availability.commit',
          { ...scope, idempotencyKey: lock.stockReservationKey, orderId: salesOrderId },
          trusted,
        )
      } catch (error) {
        throw markSubmitFailure(error, { atStep: '6a', compensate: true, salesOrderId })
      }
      if (committed.status === 'stock_lost') {
        throw submitError(409, 'stock_shortfall', 'the stock hold lapsed and the stock is gone', {
          atStep: '6a',
          compensate: true,
          notify: true,
          salesOrderId,
        }, { lines: committed.shortfall })
      }
    }

    const promotionsPresent = Boolean(tryResolve(container, 'promotionsService'))
    const promotions = promotionsPresent ? lock.appliedPromotions : []
    const codes = promotionsPresent ? distinctAppliedCodes(lock.snapshot.appliedCodes) : []
    const customerId = lock.cart.customerId ?? null
    try {
      await withSubmitTransaction(em, async (trx) => {
        const promotionsCtx = joinTransaction(trustedPromotionsContext(trusted, scope), trx)
        if (promotions.length > 0) {
          const usage = await executeCommand<Record<string, unknown>, { ok: boolean; budgetExceeded: string[] }>(
            container,
            'promotions.usage.register',
            { orderId: salesOrderId, orderType: 'order', customerId, currency: lock.currencyCode, appliedPromotions: promotions },
            promotionsCtx,
          )
          if (usage.budgetExceeded.length > 0) throw promotionUnavailable(salesOrderId, { promotionIds: usage.budgetExceeded })
        }
        for (const code of codes) {
          try {
            await executeCommand(
              container,
              'promotions.code.use',
              {
                codeId: code.codeId,
                codeString: code.codeString,
                cartId: lock.cartId,
                orderId: salesOrderId,
                customerId,
                type: lock.codeTypes[code.codeId] ?? 'static',
              },
              promotionsCtx,
            )
          } catch (error) {
            if (isCrudHttpError(error) && error.status === 422) throw promotionUnavailable(salesOrderId, { codeIds: [code.codeId] })
            throw error
          }
        }
        await writeStepCheckpoint(trx, lock, '6c', 'document_created', { submitProgress: 'finalized' })
        await writeSessionEvent(trx, {
          ...scope,
          sessionId: lock.sessionId,
          kind: 'promotions_registered',
          actor: 'system',
          payload: {
            attempt: lock.attempt,
            salesOrderId,
            promotionIds: promotions.map((applied) => applied.promotionId),
            codeIds: codes.map((code) => code.codeId),
          },
        })
      })
    } catch (error) {
      throw markSubmitFailure(error, { atStep: '6c', compensate: true, salesOrderId })
    }
    return {
      status: 'finalized',
      promotionIds: promotions.map((applied) => applied.promotionId),
      codeIds: codes.map((code) => code.codeId),
    }
  },
}

registerCommand(finalizeCommand)

export { createDocumentCommand, finalizeCommand, lockSessionCommand, reserveStockCommand }
