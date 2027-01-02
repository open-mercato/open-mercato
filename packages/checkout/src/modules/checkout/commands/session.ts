import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLockWithGuards,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CheckoutLink,
  CheckoutSession,
  type CheckoutSessionChannel,
  type CheckoutSessionStatus,
  type CheckoutSessionStep,
} from '../data/entities'
import type { CheckoutSessionUpdateInput } from '../data/validators'
import {
  assertCartCheckoutViewAvailable,
  canBuyerAccessCart,
  readCartCheckoutView,
  type CartCheckoutView,
} from '../lib/cartCheckoutView'
import { assertCartReadyForCheckout, SALES_CHANNEL_UNRESOLVED_CODE } from '../lib/cartSessionConsistency'
import { readCheckoutSessionToken } from '../lib/currentSessionRoute'
import {
  assertCheckoutLinkOpenable,
  checkoutLinkNotFoundError,
  loadCheckoutLinkCartTemplate,
  probeCheckoutLinkCapacity,
  resolveCheckoutLinkCartBuyer,
  seedCartFromCheckoutLink,
} from '../lib/payLinkCartSeed'
import { emitAfterCommit, writeSessionEvent, type PendingCheckoutEvent } from '../lib/sessionEvents'
import { releaseStaleCartHolder } from '../lib/staleCartHolder'
import { assertValidCheckoutSessionTransition } from '../lib/session-status-machine'
import type { StoredQuotedTotals, StoredShippingMethod } from '../lib/sessionView'
import { CHECKOUT_SESSION_STEPS, validateStepMove } from '../lib/sessionSteps'
import { generateCheckoutSessionToken, hashCheckoutSessionToken } from '../lib/sessionToken'

/** Optimistic-lock resource kind every mutating session command pairs with the session id (C20). */
export const CHECKOUT_SESSION_RESOURCE_KIND = 'checkout.session'

export const DEFAULT_SESSION_OPEN_TTL_MS = 60 * 60 * 1000

const LIVE_SESSION_STATUSES: CheckoutSessionStatus[] = ['open', 'awaiting_approval', 'submitting', 'awaiting_payment']
const SUPERSEDABLE_STATUSES = new Set<CheckoutSessionStatus>(['open', 'awaiting_approval'])
const CANCELLABLE_STATUSES = new Set<CheckoutSessionStatus>(['open', 'awaiting_approval'])
const RESUMABLE_STATUSES = new Set<CheckoutSessionStatus>(['open', 'awaiting_approval'])
const PROCEEDING_CART_STATUSES = new Set<string>(['active', 'abandoned', 'locked'])

type SessionScope = { tenantId: string; organizationId: string }
type CartSessionScope = SessionScope & { cartId: string }

/** §3.4 soft-dependency gate: no `cartService`, or none offering `getCheckoutView`, is `503`. */
export function assertCartPeerAvailable(ctx: CommandRuntimeContext): void {
  assertCartCheckoutViewAvailable(ctx.container)
}

function cartNotFoundError(): CrudHttpError {
  return new CrudHttpError(404, { error: '[internal] cart not found' })
}

function sessionNotFoundError(): CrudHttpError {
  return new CrudHttpError(404, { error: '[internal] checkout session not found' })
}

function sessionNotOpenError(): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] checkout session is not open', code: 'session_not_open' })
}

function submitInProgressError(): CrudHttpError {
  return new CrudHttpError(409, {
    error: '[internal] a submit attempt or an order cancellation is still in flight for this cart',
    code: 'submit_in_progress',
  })
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; name?: unknown; cause?: { code?: unknown } }
  return candidate.code === '23505'
    || candidate.cause?.code === '23505'
    || candidate.name === 'UniqueConstraintViolationException'
}

/** The cart's sessions that §9.0 decides on: the live ones, the unresolved cancellation, the pending conversion. */
async function findCartSessionsBlockingOrSupersedable(
  em: EntityManager,
  scope: CartSessionScope,
): Promise<CheckoutSession[]> {
  return findWithDecryption(
    em,
    CheckoutSession,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      cartId: scope.cartId,
      $or: [
        { status: { $in: LIVE_SESSION_STATUSES } },
        { status: 'failed', submitProgress: 'compensating' },
        { status: 'completed', submitProgress: 'order_confirmed' },
      ],
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
}

/**
 * §9.0: a completed session left at `order_confirmed` (a pending conversion) answers
 * `409 cart_already_ordered`; a session `submitting`, `awaiting_payment`, or `failed` while its
 * order cancellation is unresolved answers `409 submit_in_progress`.
 */
function assertNoBlockingSession(sessions: CheckoutSession[]): void {
  if (sessions.some((row) => row.status === 'completed' && row.submitProgress === 'order_confirmed')) {
    throw new CrudHttpError(409, {
      error: '[internal] this cart already produced an order whose cart conversion is pending',
      code: 'cart_already_ordered',
    })
  }
  const inFlight = sessions.some((row) =>
    row.status === 'submitting'
    || row.status === 'awaiting_payment'
    || (row.status === 'failed' && row.submitProgress === 'compensating'))
  if (inFlight) throw submitInProgressError()
}

/** §7.1 check 3: submit refuses with the same create-time guards (`cart_already_ordered`, `submit_in_progress`). */
export async function assertCartSessionsAllowSubmit(em: EntityManager, scope: CartSessionScope): Promise<void> {
  assertNoBlockingSession(await findCartSessionsBlockingOrSupersedable(em, scope))
}

/**
 * §9.0 "One live session per cart": cancels the cart's earlier `open` or `awaiting_approval`
 * sessions. The conditional write is pinned to the observed status and writes only `status` and
 * `updated_at`; a row a concurrent writer already moved is skipped, and only the winner of a
 * write records the audit row and owes the `checkout.session.cancelled` event.
 */
export async function supersedeOpenSessionsForCart(
  em: EntityManager,
  scope: CartSessionScope,
  sessions: CheckoutSession[],
): Promise<PendingCheckoutEvent[]> {
  const events: PendingCheckoutEvent[] = []
  for (const row of sessions) {
    const fromStatus = row.status
    if (!SUPERSEDABLE_STATUSES.has(fromStatus)) continue
    assertValidCheckoutSessionTransition(fromStatus, 'canceled')
    const affected = await em.nativeUpdate(
      CheckoutSession,
      { id: row.id, tenantId: scope.tenantId, organizationId: scope.organizationId, status: fromStatus },
      { status: 'canceled', updatedAt: new Date() },
    )
    if (affected === 0) continue
    await writeSessionEvent(em, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      sessionId: row.id,
      kind: 'session_canceled',
      actor: 'system',
      payload: { reason: 'superseded', fromStatus },
    })
    events.push({
      eventId: 'checkout.session.cancelled',
      payload: {
        sessionId: row.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        cartId: scope.cartId,
        reason: 'superseded',
      },
    })
  }
  return events
}

export type CheckoutSessionCreateCommandInput =
  | {
      source: 'cart'
      cartId: string
      tenantId: string
      organizationId: string
      request?: Request | null
    }
  | {
      source: 'link'
      linkId: string
      tenantId: string
      organizationId: string
      request?: Request | null
    }

export type CheckoutSessionCreateResult = {
  /** The plaintext session token, returned only here (C4). */
  token: string
  session: CheckoutSession
}

type ResolvedSessionCart = CartSessionScope & {
  storeId: string | null
  channel: string
  salesChannelId: string | null
  currencyCode: string
  locale: string
  customerId: string | null
  customerUserId: string | null
  locked: boolean
}

function toResolvedSessionCart(cartId: string, scope: SessionScope, view: CartCheckoutView): ResolvedSessionCart {
  return {
    ...scope,
    cartId,
    storeId: view.storeId,
    channel: view.channel,
    salesChannelId: view.salesChannelId,
    currencyCode: view.currencyCode,
    locale: view.locale,
    customerId: view.customerId,
    customerUserId: view.customerUserId,
    locked: view.status === 'locked',
  }
}

async function insertSessionSupersedingOpen(
  em: EntityManager,
  cart: ResolvedSessionCart,
  tokenHash: string,
  linkId: string | null,
): Promise<{ session: CheckoutSession; events: PendingCheckoutEvent[] }> {
  const scope = { tenantId: cart.tenantId, organizationId: cart.organizationId }
  const existing = await findCartSessionsBlockingOrSupersedable(em, cart)
  assertNoBlockingSession(existing)
  if (cart.locked) {
    throw new CrudHttpError(423, { error: '[internal] the cart is locked by another checkout', code: 'cart_locked' })
  }
  const events = await supersedeOpenSessionsForCart(em, cart, existing)

  const session = em.create(CheckoutSession, {
    ...scope,
    tokenHash,
    cartId: cart.cartId,
    storeId: cart.storeId,
    linkId,
    channel: cart.channel as CheckoutSessionChannel,
    status: 'open',
    step: 'contact',
    currencyCode: cart.currencyCode,
    locale: cart.locale,
    customerId: cart.customerId,
    customerUserId: cart.customerUserId,
    expiresAt: new Date(Date.now() + DEFAULT_SESSION_OPEN_TTL_MS),
  })
  em.persist(session)
  await em.flush()

  await writeSessionEvent(em, {
    ...scope,
    sessionId: session.id,
    kind: 'session_created',
    actor: 'buyer',
    payload: { cartId: session.cartId, channel: session.channel, status: session.status },
  })
  events.push({
    eventId: 'checkout.session.created',
    payload: {
      sessionId: session.id,
      ...scope,
      cartId: session.cartId,
      channel: session.channel,
      storeId: session.storeId ?? null,
      linkId: session.linkId ?? null,
      customerId: session.customerId ?? null,
    },
  })
  return { session, events }
}

/**
 * Supersede and insert run in one transaction. Two concurrent creates on one cart meet at the
 * live-session unique index: the loser re-runs supersede and insert once (superseding the winner
 * if it is still `open`), and a second conflict answers `409 submit_in_progress`.
 */
async function persistNewSession(
  em: EntityManager,
  cart: ResolvedSessionCart,
  tokenHash: string,
  linkId: string | null,
): Promise<{ session: CheckoutSession; events: PendingCheckoutEvent[] }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await em.fork().transactional((tx) => insertSessionSupersedingOpen(tx, cart, tokenHash, linkId))
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      if (attempt >= 1) throw submitInProgressError()
    }
  }
}

/**
 * §4.3 step 1: the `X-Checkout-Session-Token` of a live, unexpired session of this link whose live
 * cart passes the §9.0 binding gets that session back; anything else seeds a new cart.
 */
async function findResumableLinkSession(
  container: CommandRuntimeContext['container'],
  em: EntityManager,
  link: CheckoutLink,
  request: Request | null,
): Promise<CheckoutSessionCreateResult | null> {
  const token = request ? readCheckoutSessionToken(request) : null
  if (!token) return null
  const scope = { tenantId: link.tenantId, organizationId: link.organizationId }
  const session = await findOneWithDecryption(
    em,
    CheckoutSession,
    { tokenHash: hashCheckoutSessionToken(token), linkId: link.id, ...scope, deletedAt: null },
    undefined,
    scope,
  )
  if (!session || !RESUMABLE_STATUSES.has(session.status)) return null
  if (!session.expiresAt || session.expiresAt.getTime() <= Date.now()) return null
  const view = await readCartCheckoutView(container, { cartId: session.cartId, ...scope })
  if (!view || !(await canBuyerAccessCart(view, scope, request))) return null
  await releaseStaleCartHolder(container, { cartId: session.cartId, view }, scope)
  return { token, session }
}

/**
 * Merchant-initiated create (§9.0, §4.3): a resumable session first, then the link checks, the
 * template, the link's sales channel and the capacity probe before any cart exists.
 */
async function prepareLinkSessionCart(
  ctx: CommandRuntimeContext,
  input: Extract<CheckoutSessionCreateCommandInput, { source: 'link' }>,
  request: Request | null,
): Promise<{ resumed: CheckoutSessionCreateResult } | { cart: ResolvedSessionCart }> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const link = await findOneWithDecryption(em, CheckoutLink, { id: input.linkId, ...scope, deletedAt: null }, undefined, scope)
  if (!link) throw checkoutLinkNotFoundError()

  const resumed = await findResumableLinkSession(ctx.container, em, link, request)
  if (resumed) return { resumed }

  assertCheckoutLinkOpenable(link, request)
  const lines = await loadCheckoutLinkCartTemplate(em, link)
  if (!link.salesChannelId) {
    throw new CrudHttpError(422, {
      error: '[internal] the checkout link has no sales channel',
      code: SALES_CHANNEL_UNRESOLVED_CODE,
    })
  }
  probeCheckoutLinkCapacity(link)

  const buyer = await resolveCheckoutLinkCartBuyer(link, request)
  const { cartId } = await seedCartFromCheckoutLink({
    container: ctx.container,
    commandBus: ctx.container.resolve('commandBus') as CommandBus,
    link,
    lines,
    ...buyer,
  })
  const view = await readCartCheckoutView(ctx.container, { cartId, ...scope })
  if (!view) throw cartNotFoundError()
  return { cart: toResolvedSessionCart(cartId, scope, view) }
}

const createSessionCommand: CommandHandler<CheckoutSessionCreateCommandInput, CheckoutSessionCreateResult> = {
  id: 'checkout.session.create',
  isUndoable: false,
  async execute(input, ctx) {
    assertCartPeerAvailable(ctx)
    const request = input.request ?? ctx.request ?? null

    let cart: ResolvedSessionCart
    let linkId: string | null = null
    if (input.source === 'cart') {
      const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
      const read = await readCartCheckoutView(ctx.container, { cartId: input.cartId, ...scope })
      if (!read) throw cartNotFoundError()
      if (!(await canBuyerAccessCart(read, scope, request))) throw cartNotFoundError()
      const view = await releaseStaleCartHolder(ctx.container, { cartId: input.cartId, view: read }, scope)
      if (!PROCEEDING_CART_STATUSES.has(view.status)) {
        throw new CrudHttpError(409, { error: '[internal] the cart is not active', code: 'cart_not_active' })
      }
      cart = toResolvedSessionCart(input.cartId, scope, view)
    } else {
      const prepared = await prepareLinkSessionCart(ctx, input, request)
      if ('resumed' in prepared) return prepared.resumed
      cart = prepared.cart
      linkId = input.linkId
    }

    await assertCartReadyForCheckout({
      container: ctx.container,
      cart,
      session: {
        channel: cart.channel,
        currencyCode: cart.currencyCode,
        tenantId: cart.tenantId,
        organizationId: cart.organizationId,
      },
      request,
    })

    const { token, tokenHash } = generateCheckoutSessionToken()
    const { session, events } = await persistNewSession(ctx.container.resolve('em') as EntityManager, cart, tokenHash, linkId)
    await emitAfterCommit(events)
    return { token, session }
  },
}

/** A delivery selection priced by the route before the row lock (§5.3, §5.4). */
export type CheckoutSessionDeliverySelection = {
  shippingMethod: StoredShippingMethod
  quotedTotals: StoredQuotedTotals | null
  /** The session `updatedAt` the route priced against; another write in between answers `409`. */
  pricedAgainstUpdatedAt: string
}

export type CheckoutSessionUpdateCommandInput = SessionScope & {
  sessionId: string
  patch: CheckoutSessionUpdateInput
  /** Navigation of `POST /sessions/current/step` (§5.2); not part of the PATCH body. */
  step?: CheckoutSessionStep
  /** `POST /sessions/current/delivery`: the selected method and its quoted totals. */
  delivery?: CheckoutSessionDeliverySelection
  /** `POST /sessions/current/step` to `review`: totals re-priced from the stored method (§5.2). */
  quotedTotals?: { value: StoredQuotedTotals; pricedAgainstUpdatedAt: string }
  /** `POST /sessions/current/payment`: a code the route found in the session's listing (§5.5). */
  paymentMethodCode?: string
}

export type CheckoutSessionUpdateResult = { session: CheckoutSession }

function applySessionPatch(session: CheckoutSession, patch: CheckoutSessionUpdateInput): string[] {
  const changedKeys: string[] = []
  if (patch.email !== undefined) {
    session.email = patch.email ?? null
    changedKeys.push('email')
  }
  if (patch.phone !== undefined) {
    session.phone = patch.phone ?? null
    changedKeys.push('phone')
  }
  if (patch.shippingAddress !== undefined) {
    session.shippingAddress = patch.shippingAddress ?? null
    changedKeys.push('shippingAddress')
  }
  if (patch.billingAddress !== undefined) {
    session.billingAddress = patch.billingAddress ?? null
    changedKeys.push('billingAddress')
  }
  if (patch.billingSameAsShipping !== undefined) {
    session.billingSameAsShipping = patch.billingSameAsShipping
    changedKeys.push('billingSameAsShipping')
  }
  if (patch.locale !== undefined) {
    session.locale = patch.locale
    changedKeys.push('locale')
  }
  if (patch.consentFlags !== undefined) {
    session.consentFlags = patch.consentFlags
    changedKeys.push('consentFlags')
  }
  if (patch.termsAccepted !== undefined) {
    session.termsAcceptedAt = patch.termsAccepted ? new Date() : null
    changedKeys.push('termsAcceptedAt')
  }
  return changedKeys
}

function toIsoVersion(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** A figure computed outside the row lock is stored only when no write landed since (§5.4, C20). */
function assertPricedAgainstCurrent(row: CheckoutSession, pricedAgainstUpdatedAt: string | undefined): void {
  if (pricedAgainstUpdatedAt === undefined) return
  const current = toIsoVersion(row.updatedAt)
  const expected = toIsoVersion(pricedAgainstUpdatedAt)
  if (current === null || current === expected) return
  throw new CrudHttpError(409, buildOptimisticLockConflictBody(current, expected ?? pricedAgainstUpdatedAt))
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

/**
 * §5.2 address change: a different shipping address drops the method and the totals priced for
 * the old one, and a session past `delivery` goes back to it. Billing changes do not count.
 */
function invalidateDeliveryOnAddressChange(
  row: CheckoutSession,
  patch: CheckoutSessionUpdateInput,
  previousShippingAddress: unknown,
): string[] {
  if (patch.shippingAddress === undefined || !row.shippingMethod) return []
  if (canonicalJson(previousShippingAddress) === canonicalJson(row.shippingAddress)) return []
  row.shippingMethod = null
  row.quotedTotals = null
  row.invalidationReason = 'address_changed'
  return ['shippingMethod', 'quotedTotals']
}

function stepAfterAddressChange(row: CheckoutSession): CheckoutSessionStep | undefined {
  const deliveryIndex = CHECKOUT_SESSION_STEPS.indexOf('delivery')
  return CHECKOUT_SESSION_STEPS.indexOf(row.step) > deliveryIndex ? 'delivery' : undefined
}

/** §5.2 payment method change: a different code clears the totals; the same code is a no-op. */
function applyPaymentMethod(row: CheckoutSession, code: string | undefined): string[] {
  if (code === undefined || code === row.paymentMethodCode) return []
  row.paymentMethodCode = code
  if (!row.quotedTotals) return ['paymentMethodCode']
  row.quotedTotals = null
  return ['paymentMethodCode', 'quotedTotals']
}

function applyDeliverySelection(row: CheckoutSession, delivery: CheckoutSessionDeliverySelection): void {
  row.shippingMethod = delivery.shippingMethod
  row.quotedTotals = delivery.quotedTotals
  row.invalidationReason = null
}

function stepsIncompleteError(steps: CheckoutSessionStep[]): CrudHttpError {
  return new CrudHttpError(422, {
    error: '[internal] a checkout step before the target is incomplete',
    code: 'steps_incomplete',
    details: { steps },
  })
}

/**
 * Contact, addresses, consent and terms of an `open` session (§9.3 `PATCH /sessions/current`),
 * step navigation (`POST /sessions/current/step`, §5.2), the delivery selection
 * (`POST /sessions/current/delivery`, §5.3) and the payment method (`POST …/payment`, §5.5). Token resolution and the live-cart
 * binding (§9.0) run in the route before this command.
 */
const updateSessionCommand: CommandHandler<CheckoutSessionUpdateCommandInput, CheckoutSessionUpdateResult> = {
  id: 'checkout.session.update',
  isUndoable: false,
  async execute(input, ctx) {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    // A clean identity map: the row is read under its row lock inside this transaction only.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const events: PendingCheckoutEvent[] = []
    const session = await em.transactional(async (tx) => {
      const row = await findOneWithDecryption(
        tx,
        CheckoutSession,
        { id: input.sessionId, ...scope },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (!row) throw sessionNotFoundError()
      if (row.status !== 'open') throw sessionNotOpenError()
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: CHECKOUT_SESSION_RESOURCE_KIND,
        resourceId: row.id,
        current: row.updatedAt ?? null,
        request: ctx.request ?? null,
      })
      assertPricedAgainstCurrent(row, input.delivery?.pricedAgainstUpdatedAt)
      assertPricedAgainstCurrent(row, input.quotedTotals?.pricedAgainstUpdatedAt)
      const previousShippingAddress = row.shippingAddress ?? null
      const changedKeys = applySessionPatch(row, input.patch)
      const invalidatedKeys = invalidateDeliveryOnAddressChange(row, input.patch, previousShippingAddress)
      changedKeys.push(...invalidatedKeys)
      changedKeys.push(...applyPaymentMethod(row, input.paymentMethodCode))
      if (input.delivery) applyDeliverySelection(row, input.delivery)
      const fromStep = row.step
      const toStep = input.step ?? (invalidatedKeys.length > 0 ? stepAfterAddressChange(row) : undefined)
      if (toStep !== undefined) {
        const { incomplete } = validateStepMove(row, toStep)
        if (incomplete.length > 0) throw stepsIncompleteError(incomplete)
      }
      const stepChanged = toStep !== undefined && toStep !== fromStep
      if (stepChanged) row.step = toStep
      if (input.quotedTotals) {
        row.quotedTotals = input.quotedTotals.value
        row.invalidationReason = null
      }
      if (changedKeys.length === 0 && !stepChanged && !input.delivery && !input.quotedTotals) return row
      await tx.flush()
      const repricedPromotionIds = input.quotedTotals?.value.appliedPromotionIds ?? []
      if (repricedPromotionIds.length > 0) {
        await writeSessionEvent(tx, {
          ...scope,
          sessionId: row.id,
          kind: 'promotions_evaluated',
          actor: 'system',
          payload: { promotionIds: repricedPromotionIds },
        })
      }
      if (input.delivery) {
        await writeSessionEvent(tx, {
          ...scope,
          sessionId: row.id,
          kind: 'rate_quoted',
          actor: 'buyer',
          payload: {
            deliveryMethodCode: input.delivery.shippingMethod.deliveryMethodCode,
            source: input.delivery.shippingMethod.source,
          },
        })
        const promotionIds = input.delivery.quotedTotals?.appliedPromotionIds ?? []
        if (promotionIds.length > 0) {
          await writeSessionEvent(tx, {
            ...scope,
            sessionId: row.id,
            kind: 'promotions_evaluated',
            actor: 'system',
            payload: { promotionIds },
          })
        }
      }
      if (changedKeys.length > 0) {
        await writeSessionEvent(tx, {
          ...scope,
          sessionId: row.id,
          kind: 'field_updated',
          actor: 'buyer',
          payload: { changedKeys },
        })
      }
      if (stepChanged) {
        await writeSessionEvent(tx, {
          ...scope,
          sessionId: row.id,
          kind: 'step_entered',
          actor: 'buyer',
          payload: { fromStep, toStep },
        })
        events.push({
          eventId: 'checkout.session.stepChanged',
          payload: { sessionId: row.id, ...scope, fromStep, toStep },
        })
      }
      return row
    })
    await emitAfterCommit(events)
    return { session }
  },
}

export type CheckoutSessionCancelReason = 'buyer' | 'merchant'

export type CheckoutSessionCancelCommandInput = SessionScope & {
  sessionId: string
  reason: CheckoutSessionCancelReason
}

export type CheckoutSessionCancelResult = { session: CheckoutSession }

/**
 * Cancels an `open` or `awaiting_approval` session (§9.3 `/cancel`). Nothing is held at those
 * statuses, so nothing is released, and the cart keeps its approval (X6).
 */
const cancelSessionCommand: CommandHandler<CheckoutSessionCancelCommandInput, CheckoutSessionCancelResult> = {
  id: 'checkout.session.cancel',
  isUndoable: false,
  async execute(input, ctx) {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    // A clean identity map: the row is read under its row lock inside this transaction only.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const cartId = await em.transactional(async (tx) => {
      const row = await findOneWithDecryption(
        tx,
        CheckoutSession,
        { id: input.sessionId, ...scope },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (!row) throw sessionNotFoundError()
      if (!CANCELLABLE_STATUSES.has(row.status)) throw sessionNotOpenError()
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: CHECKOUT_SESSION_RESOURCE_KIND,
        resourceId: row.id,
        current: row.updatedAt ?? null,
        request: ctx.request ?? null,
      })
      const fromStatus = row.status
      assertValidCheckoutSessionTransition(fromStatus, 'canceled')
      const affected = await tx.nativeUpdate(
        CheckoutSession,
        { id: row.id, ...scope, status: fromStatus },
        { status: 'canceled', updatedAt: new Date() },
      )
      if (affected === 0) throw sessionNotOpenError()
      await writeSessionEvent(tx, {
        ...scope,
        sessionId: row.id,
        kind: 'session_canceled',
        actor: input.reason,
        payload: { reason: input.reason, fromStatus },
      })
      return row.cartId
    })

    await emitAfterCommit([
      {
        eventId: 'checkout.session.cancelled',
        payload: { sessionId: input.sessionId, ...scope, cartId, reason: input.reason },
      },
    ])
    // The transaction's entity predates the conditional write; read the committed row afresh.
    const session = await findOneWithDecryption(em.fork(), CheckoutSession, { id: input.sessionId, ...scope }, undefined, scope)
    if (!session) throw sessionNotFoundError()
    return { session }
  },
}

registerCommand(createSessionCommand)
registerCommand(updateSessionCommand)
registerCommand(cancelSessionCommand)

export { createSessionCommand, updateSessionCommand, cancelSessionCommand }
