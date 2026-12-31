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

import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '@open-mercato/core/modules/sales/lib/types'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { submitCheckoutSession } from '../../lib/submitSaga'
import { createDocumentCommand, finalizeCommand, lockSessionCommand, reserveStockCommand, SUBMIT_AMOUNT_FIELDS } from '../submit'
import { compensateCommand, failCommand } from '../submitCompensation'
import {
  CANCELED_ENTRY,
  CART_ID,
  CONFIRMED_ENTRY,
  DRAFT_ENTRY,
  IDEMPOTENCY_KEY,
  LINK_ID,
  ORDER_ID,
  SESSION_ID,
  UPDATED_AT,
  buildCart,
  cartStub,
  makeContainer,
  makeCtx,
  makeSession,
  makeState,
  quoteFor,
  scope,
  type DbState,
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

type Handler = (input: Row, ctx: CommandRuntimeContext) => unknown

type Order = { id: string; number: string; statusEntryId: string; totals: Record<string, string>; lines: Array<{ id: string; cartLineId: string | null }> }

const STATUS_BY_ENTRY: Record<string, string> = { [DRAFT_ENTRY]: 'draft', [CANCELED_ENTRY]: 'canceled', [CONFIRMED_ENTRY]: 'confirmed' }

function exactTotals(totals: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const field of SUBMIT_AMOUNT_FIELDS) {
    const exact = totals[`${field}Exact`]
    const value = typeof exact === 'string' ? exact : totals[field]
    if (value !== undefined && value !== null) result[field] = String(value)
  }
  return result
}

function salesStub(options: { tamperTotals?: boolean } = {}) {
  const orders = new Map<string, Order>()
  const keys = new Map<string, { state: 'created' | 'retired'; orderId: string | null }>()
  const calculation = new DefaultSalesCalculationService()
  const create = jest.fn(async (input: Row) => {
    const key = input.creationKey as string
    const known = keys.get(key)
    if (known?.state === 'retired') throw new CrudHttpError(409, { error: 'retired', code: 'document_creation_key_retired' })
    if (known?.orderId) return { orderId: known.orderId, duplicate: true }
    const lines = input.lines as SalesLineSnapshot[]
    const result = await calculation.calculateDocumentTotals({
      documentKind: 'order',
      lines,
      adjustments: input.adjustments as SalesAdjustmentDraft[],
      context: { ...scope, currencyCode: 'EUR', amountDecimalPlaces: 2 },
    })
    const totals = exactTotals(result.totals as Record<string, unknown>)
    if (options.tamperTotals) totals.discountTotalAmount = '99'
    const order: Order = {
      id: ORDER_ID,
      number: 'SO-1001',
      statusEntryId: input.statusEntryId as string,
      totals,
      lines: lines.map((line, index) => ({ id: `order-line-${index + 1}`, cartLineId: (line.metadata as Row | null)?.cartLineId as string })),
    }
    orders.set(order.id, order)
    keys.set(key, { state: 'created', orderId: order.id })
    return { orderId: order.id }
  })
  const update = jest.fn(async (input: Row) => {
    const order = orders.get(input.id as string)!
    if (input.expectedStatusEntryId && order.statusEntryId !== input.expectedStatusEntryId) {
      throw new CrudHttpError(409, { error: 'conflict', code: 'order_status_conflict', currentStatus: STATUS_BY_ENTRY[order.statusEntryId], currentStatusEntryId: order.statusEntryId })
    }
    order.statusEntryId = input.statusEntryId as string
    return { orderId: order.id }
  })
  const retire = jest.fn(async (input: Row) => {
    const key = input.creationKey as string
    const known = keys.get(key)
    if (known?.orderId) return { retired: false, documentId: known.orderId }
    keys.set(key, { state: 'retired', orderId: null })
    return { retired: true }
  })
  const lookup = {
    resolveOrderStatusEntryId: jest.fn(async ({ value }: { value: string }) => ({ draft: DRAFT_ENTRY, canceled: CANCELED_ENTRY, confirmed: CONFIRMED_ENTRY })[value] ?? null),
    findDocumentByCreationKey: jest.fn(async ({ creationKey }: { creationKey: string }) => {
      const known = keys.get(creationKey)
      if (!known) return null
      const order = known.orderId ? orders.get(known.orderId) ?? null : null
      return { documentKind: 'order', state: known.state, document: order ? { ...order, statusValue: STATUS_BY_ENTRY[order.statusEntryId], currencyCode: 'EUR' } : null }
    }),
  }
  return { orders, keys, create, update, retire, lookup }
}

function availabilityStub() {
  const holds = new Map<string, string>()
  return {
    holds,
    reserve: jest.fn(async (input: Row) => {
      holds.set(input.idempotencyKey as string, 'active')
      return { reserved: true, reservationId: 'reservation-1', status: 'active', lines: [], shortfall: [] }
    }),
    release: jest.fn(async (input: Row) => {
      if (holds.get(input.idempotencyKey as string) === 'active') holds.set(input.idempotencyKey as string, 'released')
      return { released: true }
    }),
    commit: jest.fn(async (input: Row) => {
      holds.set(input.idempotencyKey as string, 'committed')
      return { reservationId: 'reservation-1', status: 'committed', shortfall: [] }
    }),
  }
}

const APPLIED = [{ promotionId: 'promo-cart-10', promotionName: 'Ten', effects: [{ type: 'CART_DISCOUNT' }] }]

async function scenario(options: {
  handlers?: Partial<Record<string, Handler>>
  cart?: Parameters<typeof cartStub>[2]
  sales?: Parameters<typeof salesStub>[0]
  link?: boolean
  fixture?: Parameters<typeof buildCart>[0]
} = {}) {
  const db: DbState = makeState(
    makeSession(options.link ? { linkId: LINK_ID } : {}),
    options.link ? { id: LINK_ID, activeReservationCount: 0, completionCount: 0, isLocked: false, maxCompletions: 1, salesChannelId: null, gatewayProviderKey: 'stripe' } : null,
  )
  const built = await buildCart(options.fixture)
  const cartState = { locked: false }
  const cart = cartStub(cartState, built, options.cart)
  const sales = salesStub(options.sales)
  const availability = availabilityStub()
  const usage = jest.fn(async () => ({ ok: true, budgetExceeded: [] }))
  const real = (handler: { execute: (input: unknown, ctx: CommandRuntimeContext) => Promise<unknown> }): Handler => (input, ctx) => handler.execute(input, ctx)
  const { container, calls } = makeContainer(db, {
    cartService: cart,
    policyResolutionService: {},
    promotionsService: { evaluate: jest.fn(async () => ({ appliedPromotions: APPLIED })) },
    salesDocumentLookupService: sales.lookup,
    commandHandlers: {
      'checkout.session.lock': real(lockSessionCommand),
      'checkout.session.reserveStock': real(reserveStockCommand),
      'checkout.session.createDocument': real(createDocumentCommand),
      'checkout.session.finalize': real(finalizeCommand),
      'checkout.session.compensate': real(compensateCommand),
      'checkout.session.fail': real(failCommand),
      'availability.reserve': availability.reserve,
      'availability.release': availability.release,
      'availability.commit': availability.commit,
      'sales.orders.create': sales.create,
      'sales.orders.update': sales.update,
      'sales.documents.retire_creation_key': sales.retire,
      'promotions.usage.register': usage,
      'promotions.code.use': jest.fn(async () => ({ ok: true })),
      ...options.handlers,
    } as Record<string, Handler>,
  })
  db.session.quotedTotals = await quoteFor(container, db)
  const ctx = makeCtx(container)
  const submit = () =>
    submitCheckoutSession(ctx, { sessionId: SESSION_ID, ...scope, idempotencyKey: IDEMPOTENCY_KEY, expectedUpdatedAt: UPDATED_AT.toISOString() })
  const compensate = (failure: Row) =>
    compensateCommand.execute({ sessionId: SESSION_ID, ...scope, attempt: 1, failure }, ctx)
  return { db, cart, cartState, sales, availability, usage, calls, submit, compensate }
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error('expected a failure') }, (caught: unknown) => caught)
  return { error, status: isCrudHttpError(error) ? error.status : null, body: isCrudHttpError(error) ? (error.body as Row) : null }
}

function emitted(eventId: string) {
  return mockEmitCheckoutEvent.mock.calls.filter(([id]) => id === eventId).map(([, payload]) => payload as Row)
}

function expectReopened(setup: Awaited<ReturnType<typeof scenario>>, code: string) {
  expect(setup.db.session).toMatchObject({ status: 'open', submitProgress: null, submitAttempt: 1, salesOrderId: null })
  expect(setup.cartState.locked).toBe(false)
  expect([...setup.availability.holds.values()].every((state) => state !== 'active')).toBe(true)
  expect(setup.db.attempts).toEqual([expect.objectContaining({ attempt: 1, outcome: 'failed', terminalResult: expect.objectContaining({ code }) })])
  expect(setup.db.events.map((event) => event.kind)).toContain('compensation')
  expect(emitted('checkout.compensation.executed')).toEqual([expect.objectContaining({ attempt: 1 })])
  expect(setup.sales.orders.size).toBe(0)
}

function expectCompensated(setup: Awaited<ReturnType<typeof scenario>>, failureCode: string) {
  expect(setup.db.session).toMatchObject({ status: 'failed', submitProgress: 'compensated', failureCode, salesOrderId: ORDER_ID })
  expect(setup.sales.orders.get(ORDER_ID)?.statusEntryId).toBe(CANCELED_ENTRY)
  expect(setup.cartState.locked).toBe(false)
  expect(setup.db.attempts).toEqual([expect.objectContaining({ attempt: 1, outcome: 'failed', salesOrderId: ORDER_ID })])
  expect(emitted('checkout.session.failed')).toEqual([expect.objectContaining({ attempt: 1, failureCode })])
  expect(setup.db.session.pendingEvents).toBeNull()
  expect(emitted('checkout.compensation.executed')).toEqual([expect.objectContaining({ attempt: 1, actions: expect.arrayContaining(['cancel_order', 'unlock_cart']) })])
}

beforeEach(() => {
  mockEmitCheckoutEvent.mockClear()
  mockNotify.mockClear()
  mockReportError.mockClear()
})

describe('submitCheckoutSession — the B.4 saga I', () => {
  it('locks, reserves, creates a draft order and finalizes', async () => {
    const setup = await scenario()
    await expect(setup.submit()).resolves.toEqual({ status: 'finalized', sessionId: SESSION_ID, attempt: 1, salesOrderId: ORDER_ID })
    expect(setup.db.session).toMatchObject({ status: 'submitting', submitProgress: 'finalized', salesOrderId: ORDER_ID })
    expect(setup.availability.holds.get(`checkout:${SESSION_ID}:1:stock`)).toBe('committed')
    expect(setup.usage).toHaveBeenCalledTimes(1)
    expect(setup.calls.map((call) => call.id).filter((id) => id.startsWith('checkout.'))).toEqual([
      'checkout.session.lock',
      'checkout.session.reserveStock',
      'checkout.session.createDocument',
      'checkout.session.finalize',
    ])
    expect(setup.calls.find((call) => call.id === 'checkout.session.reserveStock')?.input).not.toHaveProperty('request')
  })

  it('step 1: a lock re-price unlocks and returns the session to open', async () => {
    const setup = await scenario({ cart: { lock: jest.fn(async () => ({ cart: {}, priceChanges: [{ reason: 'price_changed' }] })) } })
    const outcome = await failure(setup.submit())
    expect(outcome.body?.code).toBe('price_changed')
    expectReopened(setup, 'price_changed')
    expect(setup.cart.unlock).toHaveBeenCalledWith(expect.objectContaining({ checkoutSessionId: SESSION_ID, checkoutAttempt: 1 }))
  })

  it('step 2: a snapshot that does not reproduce the cart totals reopens with 500 and notifies', async () => {
    const setup = await scenario()
    setup.cart.getSalesSnapshot.mockImplementation(async () => {
      const built = await buildCart()
      return { ...built.snapshot, totals: { ...built.snapshot.totals, discountTotalAmount: 50, discountTotalAmountExact: '50' } }
    })
    const outcome = await failure(setup.submit())
    expect(outcome.status).toBe(500)
    expect(outcome.body?.code).toBe('totals_mismatch')
    expectReopened(setup, 'totals_mismatch')
    expect(setup.sales.create).not.toHaveBeenCalled()
    expect(mockNotify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ failureCode: 'totals_mismatch' }))
  })

  it('step 3: a shortfall releases, unlocks, frees the pay-link slot and reopens', async () => {
    const setup = await scenario({
      link: true,
      cart: { view: { salesChannelId: 'channel-link' } },
      handlers: { 'availability.reserve': async () => ({ reserved: false, reservationId: null, status: 'released', lines: [], shortfall: [{ catalogProductId: 'p', catalogVariantId: null, requested: 2, available: 1 }] }) },
    })
    const outcome = await failure(setup.submit())
    expect(outcome.body).toMatchObject({ code: 'stock_shortfall', details: { lines: [expect.objectContaining({ catalogProductId: 'p' })] } })
    expectReopened(setup, 'stock_shortfall')
    expect(setup.db.link).toMatchObject({ activeReservationCount: 0, isLocked: false, completionCount: 0 })
    expect(setup.db.session.linkSlotAttempt).toBeNull()
  })

  it('step 5a: a failing creation-key read is compensated (key retired, holds released, open)', async () => {
    const setup = await scenario()
    setup.sales.lookup.findDocumentByCreationKey.mockRejectedValueOnce(new Error('sales read failed'))
    const outcome = await failure(setup.submit())
    expect(outcome.status).toBe(500)
    expect(setup.sales.retire).toHaveBeenCalledWith(expect.objectContaining({ creationKey: `checkout:${SESSION_ID}:1`, documentKind: 'order' }), expect.anything())
    expectReopened(setup, 'submit_failed')
  })

  it('step 5b: a failed create retires the key first and reopens when no order exists', async () => {
    const setup = await scenario({ handlers: { 'sales.orders.create': async () => { throw new Error('connection reset') } } })
    const outcome = await failure(setup.submit())
    expect(outcome.status).toBe(500)
    expect(setup.sales.retire).toHaveBeenCalledTimes(1)
    expect(setup.sales.retire.mock.invocationCallOrder[0]).toBeLessThan(setup.availability.release.mock.invocationCallOrder[0])
    expectReopened(setup, 'submit_failed')
  })

  it('step 5b: a create that failed after committing resumes at 5c instead of releasing', async () => {
    const setup = await scenario()
    const realCreate = setup.sales.create.getMockImplementation()!
    setup.sales.create.mockImplementationOnce(async (input: Row) => {
      await realCreate(input)
      throw new Error('socket hang up after commit')
    })
    await expect(setup.submit()).resolves.toMatchObject({ status: 'finalized', salesOrderId: ORDER_ID })
    expect(setup.availability.release).not.toHaveBeenCalled()
    expect(setup.db.session.submitProgress).toBe('finalized')
  })

  it('step 5b: an order found under the key after the one resume is cancelled, not left holding the attempt', async () => {
    const setup = await scenario()
    const realCreate = setup.sales.create.getMockImplementation()!
    setup.sales.create.mockImplementationOnce(async (input: Row) => {
      await realCreate(input)
      setup.sales.lookup.findDocumentByCreationKey.mockRejectedValueOnce(new Error('sales read failed'))
      throw new Error('socket hang up after commit')
    })
    const outcome = await failure(setup.submit())
    expect(outcome.status).toBe(500)
    expect(setup.sales.retire).toHaveBeenCalledTimes(2)
    expectCompensated(setup, 'submit_failed')
    expect(setup.availability.release).toHaveBeenCalled()
  })

  it('step 5c: a persisted totals mismatch cancels the order and fails the session compensated', async () => {
    const setup = await scenario({ sales: { tamperTotals: true } })
    const outcome = await failure(setup.submit())
    expect(outcome.status).toBe(500)
    expect(outcome.body?.code).toBe('totals_mismatch')
    expectCompensated(setup, 'totals_mismatch')
    expect(setup.sales.update).toHaveBeenCalledWith({ id: ORDER_ID, statusEntryId: CANCELED_ENTRY, expectedStatusEntryId: DRAFT_ENTRY }, expect.anything())
    expect(mockNotify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ failureCode: 'totals_mismatch', salesOrderId: ORDER_ID }))
  })

  it('step 6a: a lost stock hold cancels the order and answers stock_shortfall', async () => {
    const setup = await scenario({ handlers: { 'availability.commit': async () => ({ reservationId: 'reservation-1', status: 'stock_lost', shortfall: [] }) } })
    const outcome = await failure(setup.submit())
    expect(outcome.body?.code).toBe('stock_shortfall')
    expectCompensated(setup, 'stock_shortfall')
    expect(mockNotify).toHaveBeenCalled()
  })

  it('step 6c: an exceeded budget cancels the order with no checkpoint and answers promotion_unavailable', async () => {
    const setup = await scenario({ handlers: { 'promotions.usage.register': async () => ({ ok: true, budgetExceeded: ['promo-cart-10'] }) } })
    const outcome = await failure(setup.submit())
    expect(outcome.body?.code).toBe('promotion_unavailable')
    expectCompensated(setup, 'promotion_unavailable')
    expect(setup.db.events.map((event) => event.kind)).not.toContain('promotions_registered')
  })

  it('keeps the session failed at compensating with compensation.failed when the cancel fails three times', async () => {
    const update = jest.fn(async () => { throw new Error('sales down') })
    const setup = await scenario({ link: true, cart: { view: { salesChannelId: 'channel-link' } }, sales: { tamperTotals: true }, handlers: { 'sales.orders.update': update } })
    const outcome = await failure(setup.submit())
    expect(outcome.body?.code).toBe('totals_mismatch')
    expect(update).toHaveBeenCalledTimes(3)
    expect(setup.db.session).toMatchObject({ status: 'failed', submitProgress: 'compensating', salesOrderId: ORDER_ID })
    expect(emitted('checkout.compensation.failed')).toEqual([expect.objectContaining({ attempt: 1, action: 'cancel_order', retryCount: 3 })])
    expect(setup.db.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'failure', payload: expect.objectContaining({ action: 'cancel_order', retryCount: 3 }) })]))
    expect(setup.db.link).toMatchObject({ activeReservationCount: 1, isLocked: true })
    expect(setup.availability.release).not.toHaveBeenCalled()
    expect(mockReportError).toHaveBeenCalled()
    expect(mockNotify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ salesOrderId: ORDER_ID }))
  })

  it('retries a 503 order_event_not_enqueued cancel and completes the compensation', async () => {
    const setup = await scenario({ sales: { tamperTotals: true } })
    const realUpdate = setup.sales.update.getMockImplementation()!
    setup.sales.update.mockImplementationOnce(async () => { throw new CrudHttpError(503, { error: 'queue', code: 'order_event_not_enqueued' }) })
    setup.sales.update.mockImplementation(realUpdate)
    await failure(setup.submit())
    expect(setup.sales.update).toHaveBeenCalledTimes(2)
    expectCompensated(setup, 'totals_mismatch')
  })
})

describe('checkout.session.compensate — resume and concurrency', () => {
  async function stalled() {
    const setup = await scenario()
    await setup.submit()
    Object.assign(setup.db.session, { submitProgress: 'compensating', failureCode: 'totals_mismatch' })
    return setup
  }

  it('treats a 409 order_status_conflict with canceled as done (the resume after the cancel committed)', async () => {
    const setup = await stalled()
    setup.sales.orders.get(ORDER_ID)!.statusEntryId = CANCELED_ENTRY
    await expect(setup.compensate({ code: 'submit_recovery_failed', httpStatus: 500, atStep: '5c' })).resolves.toEqual({ outcome: 'compensated', salesOrderId: ORDER_ID })
    expect(setup.db.session).toMatchObject({ status: 'failed', submitProgress: 'compensated', failureCode: 'totals_mismatch' })
  })

  it('treats the cancelled spelling as done and stops retrying a conflict with any other status', async () => {
    const conflict = (currentStatus: string) => async () => {
      throw new CrudHttpError(409, { error: 'conflict', code: 'order_status_conflict', currentStatus })
    }
    const cancelled = await stalled()
    cancelled.sales.update.mockClear()
    cancelled.sales.update.mockImplementation(conflict('cancelled'))
    await expect(cancelled.compensate({ code: 'submit_recovery_failed', httpStatus: 500, atStep: '5c' })).resolves.toEqual({ outcome: 'compensated', salesOrderId: ORDER_ID })
    expect(cancelled.sales.update).toHaveBeenCalledTimes(1)

    const moved = await stalled()
    moved.sales.update.mockClear()
    moved.sales.update.mockImplementation(conflict('in_fulfillment'))
    await moved.compensate({ code: 'submit_recovery_failed', httpStatus: 500, atStep: '5c' })
    expect(moved.sales.update).toHaveBeenCalledTimes(1)
    expect(moved.db.session).toMatchObject({ status: 'failed', submitProgress: 'compensating' })
  })

  it('resumes a compensation that crashed after its compensating checkpoint', async () => {
    const setup = await stalled()
    await expect(setup.compensate({ code: 'submit_recovery_failed', httpStatus: 500, atStep: '5c' })).resolves.toMatchObject({ outcome: 'compensated' })
    expectCompensated(setup, 'totals_mismatch')
  })

  it('lets exactly one of two concurrent compensations write the terminal state', async () => {
    const setup = await stalled()
    const results = await Promise.all([
      setup.compensate({ code: 'submit_recovery_failed', httpStatus: 500, atStep: '5c' }),
      setup.compensate({ code: 'submit_recovery_failed', httpStatus: 500, atStep: '5c' }),
    ])
    expect(results.map((result) => result.outcome).sort()).toEqual(['compensated', 'interrupted'])
    expect(emitted('checkout.session.failed')).toHaveLength(1)
    expect(setup.db.session).toMatchObject({ status: 'failed', submitProgress: 'compensated' })
  })

  it('releases nothing and moves to order_confirmed when a confirm won the order', async () => {
    const setup = await stalled()
    setup.sales.orders.get(ORDER_ID)!.statusEntryId = CONFIRMED_ENTRY
    setup.availability.release.mockClear()
    await expect(setup.compensate({ code: 'totals_mismatch', httpStatus: 500, atStep: '5c' })).resolves.toEqual({ outcome: 'order_confirmed', salesOrderId: ORDER_ID })
    expect(setup.db.session).toMatchObject({ status: 'submitting', submitProgress: 'order_confirmed', failureCode: null })
    expect(setup.availability.release).not.toHaveBeenCalled()
    expect(mockNotify).toHaveBeenCalled()
  })

  it('answers interrupted for an attempt that is no longer live', async () => {
    const setup = await stalled()
    setup.db.session.submitAttempt = 2
    await expect(setup.compensate({ code: 'totals_mismatch', httpStatus: 500, atStep: '5c' })).resolves.toMatchObject({ outcome: 'interrupted' })
    expect(setup.sales.update).not.toHaveBeenCalled()
  })
})
