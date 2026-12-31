const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.find(entity, where),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.findOne(entity, where),
}))

const mockNotify = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../lib/opsNotification', () => ({
  ...jest.requireActual('../../lib/opsNotification'),
  notifyCheckoutAttentionRequired: (...args: unknown[]) => mockNotify(...args),
}))

import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createMoney } from '@open-mercato/shared/lib/money'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { priceDelivery, toPricedOption } from '../../lib/deliveryPricing'
import { readStoredShippingMethod } from '../../lib/sessionView'
import { readSubmitFailure } from '../../lib/submitSupport'
import { lockSessionCommand, type SubmitLockResult } from '../submit'
import {
  CART_ID,
  CART_UPDATED_AT,
  CHANNEL_ID,
  IDEMPOTENCY_KEY,
  LINK_ID,
  SESSION_ID,
  UPDATED_AT,
  cartTotals,
  cartView,
  discountDraft,
  line,
  makeContainer,
  makeCtx,
  makeSession,
  makeState,
  scope,
  type DbState,
  type Peers,
  type Row,
} from './submitHarness'

const mockReportError = jest.fn()
const stopReporting = registerTelemetryRuntime({
  canUseGlobalTracePropagation: () => false,
  captureTraceContext: () => ({}),
  continueTrace: (_carrier, _name, work) => work(),
  recordHttpDuration: () => undefined,
  reportError: mockReportError,
  shutdown: async () => undefined,
})
afterAll(stopReporting)

const EUR = { code: 'EUR', decimalPlaces: 2 } as const

type Fixture = {
  lines: SalesLineSnapshot[]
  adjustments: SalesAdjustmentDraft[]
  snapshotAdjustments?: SalesAdjustmentDraft[]
  appliedCodes?: Array<{ codeId: string; codeString: string; promotionId: string }>
  totals?: Record<string, unknown>
}

async function buildCart(fixture: Partial<Fixture> = {}) {
  const lines = fixture.lines ?? [line()]
  const adjustments = fixture.adjustments ?? [discountDraft()]
  const totals = fixture.totals ?? (await cartTotals(lines, adjustments))
  const snapshot = {
    lines: lines.map((snapshotLine, index) => ({ cartLineId: `line-${index + 1}`, snapshot: snapshotLine })),
    adjustments: fixture.snapshotAdjustments ?? adjustments,
    appliedCodes: fixture.appliedCodes ?? [],
    totals,
    currencyCode: 'EUR',
    updatedAt: CART_UPDATED_AT,
  }
  const pricingInput = {
    lines: snapshot.lines,
    adjustments,
    totals,
    currencyCode: 'EUR',
    updatedAt: CART_UPDATED_AT,
    promotion: { items: [], buyer: null, codes: [] },
  }
  return { snapshot, pricingInput }
}

type CartStubOptions = {
  view?: Row
  lock?: jest.Mock
  snapshot?: Row
  pricingInput?: Row
}

function cartStub(state: { locked: boolean }, built: Awaited<ReturnType<typeof buildCart>>, options: CartStubOptions = {}) {
  return {
    getCheckoutView: jest.fn(async () => cartView({
      ...(state.locked ? { status: 'locked', checkoutSessionId: SESSION_ID, checkoutAttempt: 1 } : {}),
      ...(options.view ?? {}),
    })),
    lock: options.lock ?? jest.fn(async () => { state.locked = true; return { cart: {}, priceChanges: [] } }),
    unlock: jest.fn(async () => { state.locked = false; return { ok: true } }),
    getSalesSnapshot: jest.fn(async () => options.snapshot ?? built.snapshot),
    getCheckoutPricingInput: jest.fn(async () => options.pricingInput ?? built.pricingInput),
  }
}

async function quoteFor(container: Parameters<typeof priceDelivery>[0], db: DbState) {
  const stored = readStoredShippingMethod(db.session.shippingMethod)!
  const cartService = container.resolve('cartService') as { getCheckoutPricingInput: () => Promise<unknown> }
  const price = await priceDelivery(container, {
    pricingInput: (await cartService.getCheckoutPricingInput()) as never,
    option: toPricedOption(stored, EUR as never),
    currency: EUR as never,
    scope: { ...scope, sessionId: SESSION_ID },
  })
  return price.quotedTotals as unknown as Row
}

type Setup = {
  db: DbState
  container: ReturnType<typeof makeContainer>['container']
  cart: ReturnType<typeof cartStub>
  run: (overrides?: Row) => Promise<SubmitLockResult>
}

async function setup(options: {
  fixture?: Partial<Fixture>
  cart?: CartStubOptions
  session?: Parameters<typeof makeSession>[0]
  link?: DbState['link']
  peers?: Peers
  quoted?: (quoted: Row) => Row | null
} = {}): Promise<Setup> {
  const db = makeState(makeSession(options.session), options.link ?? null)
  const built = await buildCart(options.fixture)
  const cartState = { locked: false }
  const cart = cartStub(cartState, built, options.cart)
  const { container } = makeContainer(db, { cartService: cart, ...options.peers })
  const quoted = await quoteFor(container, db)
  db.session.quotedTotals = options.quoted ? options.quoted(quoted) : quoted
  const run = (overrides: Row = {}) =>
    lockSessionCommand.execute(
      { sessionId: SESSION_ID, ...scope, idempotencyKey: IDEMPOTENCY_KEY, expectedUpdatedAt: UPDATED_AT.toISOString(), ...overrides },
      makeCtx(container),
    )
  return { db, container, cart, run }
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise
  } catch (error) {
    return {
      error,
      status: isCrudHttpError(error) ? error.status : null,
      body: isCrudHttpError(error) ? (error.body as Row) : null,
      meta: readSubmitFailure(error),
    }
  }
  throw new Error('expected the command to fail')
}

function expectNoSideEffect(setupResult: Setup, status = 'open') {
  expect(setupResult.db.session.status).toBe(status)
  expect(setupResult.db.session.submitAttempt).toBe(0)
  expect(setupResult.db.attempts).toHaveLength(0)
  expect(setupResult.cart.lock).not.toHaveBeenCalled()
}

beforeEach(() => {
  mockEmitCheckoutEvent.mockClear()
  mockNotify.mockClear()
  mockReportError.mockClear()
})

describe('checkout.session.lock — §7.1 preconditions', () => {
  it('locks, prices and returns the attempt facts for the next steps', async () => {
    const setupResult = await setup()
    const result = await setupResult.run()
    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      attempt: 1,
      cartId: CART_ID,
      documentRef: `checkout:${SESSION_ID}:1`,
      stockReservationKey: `checkout:${SESSION_ID}:1:stock`,
      channelId: CHANNEL_ID,
      paymentMethod: { kind: 'gateway', providerKey: 'stripe', label: 'Stripe' },
    })
    expect(result.pricing.documentTotals.grandTotalGrossAmount).toBeDefined()
    expect(setupResult.db.session).toMatchObject({ status: 'submitting', submitAttempt: 1, submitProgress: 'locked' })
    expect(setupResult.db.attempts).toEqual([expect.objectContaining({ attempt: 1, idempotencyKey: IDEMPOTENCY_KEY, outcome: 'in_flight' })])
    expect(setupResult.cart.lock).toHaveBeenCalledWith(expect.objectContaining({ checkoutSessionId: SESSION_ID, checkoutAttempt: 1, purpose: 'order' }))
    expect(setupResult.db.events.map((event) => event.kind)).toEqual(['cart_locked'])
    expect(mockEmitCheckoutEvent).toHaveBeenCalledWith('checkout.session.submitted', expect.objectContaining({ attempt: 1, paymentMethodCode: 'stripe' }))
  })

  it.each([
    ['a session that is not open', { session: { status: 'awaiting_payment' } }, 409, 'session_not_open'],
    ['an expired session', { session: { expiresAt: new Date(Date.now() - 1000) } }, 409, 'session_not_open'],
    ['an incomplete contact step', { session: { email: null } }, 422, 'steps_incomplete'],
    ['a payment method no longer offered', { session: { paymentMethodCode: 'paypal' } }, 422, 'payment_method_unavailable'],
    ['a locked cart', { cart: { view: { status: 'locked', checkoutSessionId: 'other', checkoutAttempt: null } } }, 423, 'cart_locked'],
    ['a converted cart', { cart: { view: { status: 'converted' } } }, 409, 'cart_not_active'],
    ['quoted totals for an older cart', { quoted: (quoted: Row) => ({ ...quoted, cartUpdatedAt: '2026-12-30T00:00:00.000Z' }) }, 409, 'price_changed'],
    ['no quoted totals', { quoted: () => null }, 409, 'price_changed'],
  ])('refuses %s before any side effect', async (_label, options, status, code) => {
    const setupResult = await setup(options as Parameters<typeof setup>[0])
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(status)
    expect(outcome.body?.code).toBe(code)
    expect(outcome.meta).toMatchObject({ atStep: '0', compensate: false })
    expectNoSideEffect(setupResult, (options as { session?: { status?: string } }).session?.status ?? 'open')
  })

  it('refuses an empty cart with steps_incomplete for the cart step', async () => {
    const setupResult = await setup()
    setupResult.cart.getCheckoutPricingInput.mockResolvedValue({ lines: [], adjustments: [], totals: {}, currencyCode: 'EUR', updatedAt: CART_UPDATED_AT, promotion: { items: [], buyer: null, codes: [] } })
    const outcome = await failure(setupResult.run())
    expect(outcome.body).toMatchObject({ code: 'steps_incomplete', details: { steps: ['cart'] } })
    expectNoSideEffect(setupResult)
  })

  it('refuses a short or missing Idempotency-Key with 400 idempotency_key_required', async () => {
    const setupResult = await setup()
    const outcome = await failure(setupResult.run({ idempotencyKey: 'short' }))
    expect(outcome.status).toBe(400)
    expect(outcome.body?.code).toBe('idempotency_key_required')
    expectNoSideEffect(setupResult)
  })

  it('refuses a stale expectedUpdatedAt with the optimistic-lock 409', async () => {
    const setupResult = await setup()
    const outcome = await failure(setupResult.run({ expectedUpdatedAt: '2026-12-31T09:00:00.000Z' }))
    expect(outcome.status).toBe(409)
    expectNoSideEffect(setupResult)
  })

  it('answers 503 and notifies ops without a draft or canceled order status', async () => {
    const setupResult = await setup({
      peers: {
        salesDocumentLookupService: {
          resolveOrderStatusEntryId: jest.fn(async ({ value }: { value: string }) => (value === 'draft' ? 'draft-entry' : null)),
          findDocumentByCreationKey: jest.fn(async () => null),
        },
      },
    })
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(503)
    expect(outcome.body?.code).toBe('checkout_sessions_unavailable')
    expect(mockNotify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ failureCode: 'order_status_entry_missing' }))
    expectNoSideEffect(setupResult)
  })

  it('refuses while an earlier session of the cart awaits its order with cart_already_ordered', async () => {
    const setupResult = await setup()
    setupResult.db.cartSessions = [{ id: 'earlier', status: 'completed', submitProgress: 'order_confirmed' }]
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(409)
    expect(outcome.body?.code).toBe('cart_already_ordered')
    expectNoSideEffect(setupResult)
  })
})

describe('checkout.session.lock — step 0', () => {
  it('rolls step 0 back when the pay link has no slot left', async () => {
    const setupResult = await setup({
      session: { linkId: LINK_ID },
      link: { id: LINK_ID, activeReservationCount: 1, completionCount: 0, isLocked: true, maxCompletions: 1, salesChannelId: CHANNEL_ID, gatewayProviderKey: 'stripe' },
    })
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(409)
    expect(outcome.body?.code).toBe('link_usage_limit_reached')
    expect(outcome.meta).toMatchObject({ atStep: '0', compensate: false })
    expectNoSideEffect(setupResult)
    expect(setupResult.db.link?.activeReservationCount).toBe(1)
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('holds a pay-link slot with the attempt and falls back to the link sales channel', async () => {
    const setupResult = await setup({
      session: { linkId: LINK_ID },
      link: { id: LINK_ID, activeReservationCount: 0, completionCount: 0, isLocked: false, maxCompletions: 1, salesChannelId: CHANNEL_ID, gatewayProviderKey: 'stripe' },
      cart: { view: { salesChannelId: null } },
    })
    const result = await setupResult.run()
    expect(result.channelId).toBe(CHANNEL_ID)
    expect(setupResult.db.link).toMatchObject({ activeReservationCount: 1, isLocked: true })
    expect(setupResult.db.session.linkSlotAttempt).toBe(1)
  })

  it('answers 409 submit_in_progress when the Idempotency-Key already started an attempt', async () => {
    const setupResult = await setup()
    setupResult.db.attempts.push({ attempt: 7, idempotencyKey: IDEMPOTENCY_KEY, outcome: 'failed', terminalResult: null, salesOrderId: null })
    const outcome = await failure(setupResult.run())
    expect(outcome.body?.code).toBe('submit_in_progress')
    expect(setupResult.db.session.status).toBe('open')
    expect(setupResult.db.session.submitAttempt).toBe(0)
    expect(setupResult.cart.lock).not.toHaveBeenCalled()
  })
})

describe('checkout.session.lock — step 1', () => {
  it('passes a cart refusal through, marked for compensation at step 1', async () => {
    const { CrudHttpError } = jest.requireActual('@open-mercato/shared/lib/crud/errors')
    const lock = jest.fn(async () => { throw new CrudHttpError(409, { error: 'cart is not active', code: 'cart_not_active' }) })
    const setupResult = await setup({ cart: { lock } })
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(409)
    expect(outcome.body?.code).toBe('cart_not_active')
    expect(outcome.meta).toMatchObject({ atStep: '1', compensate: true })
    expect(setupResult.db.session.status).toBe('submitting')
  })

  it('answers 500 for the cart lock defect codes', async () => {
    const { CrudHttpError } = jest.requireActual('@open-mercato/shared/lib/crud/errors')
    const lock = jest.fn(async () => { throw new CrudHttpError(409, { error: 'mismatch', code: 'cart_lock_purpose_mismatch' }) })
    const setupResult = await setup({ cart: { lock } })
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(500)
    expect(outcome.meta).toMatchObject({ atStep: '1', compensate: true })
    expect(mockReportError).toHaveBeenCalled()
  })

  it('answers 409 price_changed with the lock re-price reasons', async () => {
    const lock = jest.fn(async () => ({ cart: {}, priceChanges: [{ lineId: 'line-1', reason: 'price_changed' }] }))
    const setupResult = await setup({ cart: { lock } })
    const outcome = await failure(setupResult.run())
    expect(outcome.body).toMatchObject({ code: 'price_changed', details: { reasons: ['price_changed'] } })
    expect(outcome.meta).toMatchObject({ atStep: '1', compensate: true })
  })

  it('unlocks with its own pair and answers submit_interrupted when recovery reopened the attempt', async () => {
    const setupResult = await setup()
    setupResult.cart.lock.mockImplementation(async () => {
      setupResult.db.session.status = 'open'
      return { cart: {}, priceChanges: [] }
    })
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(409)
    expect(outcome.body?.code).toBe('submit_interrupted')
    expect(outcome.meta).toMatchObject({ compensate: false })
    expect(setupResult.cart.unlock).toHaveBeenCalledWith(expect.objectContaining({ checkoutSessionId: SESSION_ID, checkoutAttempt: 1 }))
    expect(setupResult.cart.getSalesSnapshot).not.toHaveBeenCalled()
  })
})

describe('checkout.session.lock — step 2 (#9389)', () => {
  it('passes the self-check with the real sales calculation over a CA3-shaped snapshot', async () => {
    const setupResult = await setup()
    await expect(setupResult.run()).resolves.toMatchObject({ attempt: 1 })
  })

  it('answers 500 totals_mismatch, marked to notify, when the snapshot loses the discount tax rate', async () => {
    const lines = [line()]
    const taxed = [discountDraft({ amountNet: undefined, amountNetExact: undefined } as never)]
    const totals = await cartTotals(lines, taxed)
    const setupResult = await setup({
      fixture: {
        lines,
        adjustments: taxed,
        totals,
        snapshotAdjustments: [discountDraft({ amountNet: undefined, amountNetExact: undefined, metadata: null } as never)],
      },
    })
    const outcome = await failure(setupResult.run())
    expect(outcome.status).toBe(500)
    expect(outcome.body?.code).toBe('totals_mismatch')
    expect(outcome.meta).toMatchObject({ atStep: '2', compensate: true, notify: true })
  })

  it('answers 409 price_changed when the delivery cost changed since the quote', async () => {
    const setupResult = await setup({
      quoted: (quoted) => ({ ...quoted, deliveryCost: { amount: '9.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 } }),
    })
    const outcome = await failure(setupResult.run())
    expect(outcome.body).toMatchObject({ code: 'price_changed', details: { reasons: ['delivery_changed'] } })
    expect(outcome.meta).toMatchObject({ atStep: '2', compensate: true })
  })

  it('answers 409 price_changed when the payable differs from the quote', async () => {
    const setupResult = await setup({
      quoted: (quoted) => ({ ...quoted, payableGross: { amount: '1.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 } }),
    })
    const outcome = await failure(setupResult.run())
    expect(outcome.body).toMatchObject({ code: 'price_changed', details: { reasons: ['review_required'] } })
  })

  it('answers 409 price_changed when a failed evaluation drops a quoted delivery discount', async () => {
    const promotionsService = {
      evaluate: jest.fn(async () => ({
        appliedPromotions: [{ promotionId: 'promo-ship', promotionName: 'Ship', effects: [{ type: 'DELIVERY_DISCOUNT', deliveryMethodCode: 'courier', amountGross: '2.00' }] }],
      })),
    }
    const setupResult = await setup({ peers: { promotionsService } })
    expect((setupResult.db.session.quotedTotals as Row).deliveryDiscount).toMatchObject({ amount: '2' })
    promotionsService.evaluate.mockRejectedValue(new Error('promotions down'))
    const outcome = await failure(setupResult.run())
    expect(outcome.body).toMatchObject({ code: 'price_changed', details: { reasons: ['promotion_newly_eligible'] } })
  })

  it('answers 409 price_changed when the evaluation applies a cart promotion the snapshot lacks (D-CH4-3)', async () => {
    const promotionsService = {
      evaluate: jest.fn(async () => ({
        appliedPromotions: [
          { promotionId: 'promo-cart-10', promotionName: 'Ten', effects: [{ type: 'CART_DISCOUNT' }] },
          { promotionId: 'promo-new', promotionName: 'New', effects: [{ type: 'CART_DISCOUNT' }] },
        ],
      })),
    }
    const setupResult = await setup({ peers: { promotionsService } })
    const outcome = await failure(setupResult.run())
    expect(outcome.body).toMatchObject({ code: 'price_changed', details: { reasons: ['promotion_newly_eligible'] } })
  })

  it('returns the evaluated promotions for usage registration when they match the snapshot', async () => {
    const applied = [{ promotionId: 'promo-cart-10', promotionName: 'Ten', effects: [{ type: 'CART_DISCOUNT' }] }]
    const promotionsService = { evaluate: jest.fn(async () => ({ appliedPromotions: applied })) }
    const setupResult = await setup({ peers: { promotionsService } })
    const result = await setupResult.run()
    expect(result.appliedPromotions).toEqual(applied)
    expect(createMoney(result.pricing.payableGross.amount, EUR as never).amount.gt(0)).toBe(true)
  })
})
