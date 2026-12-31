const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.find(entity, where),
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) => em.findOne(entity, where),
}))

import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { readSubmitFailure } from '../../lib/submitSupport'
import { SUBMIT_AMOUNT_FIELDS, createDocumentCommand } from '../submit'
import {
  CART_ID,
  CHANNEL_ID,
  DRAFT_ENTRY,
  ORDER_ID,
  SESSION_ID,
  discountDraft,
  eur,
  line,
  lockResult,
  makeContainer,
  makeCtx,
  makeState,
  scope,
  submittingSession,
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

const DOCUMENT_REF = `checkout:${SESSION_ID}:1`

function withoutNullKeys(item: object): Row {
  return Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null))
}

function totals(grandTotalGross = '36.90'): Record<string, string> {
  const result: Record<string, string> = {}
  for (const field of SUBMIT_AMOUNT_FIELDS) result[field] = '0'
  result.subtotalGrossAmount = '24.60'
  result.subtotalNetAmount = '20'
  result.shippingNetAmount = '10'
  result.shippingGrossAmount = '12.30'
  result.grandTotalGrossAmount = grandTotalGross
  result.grandTotalNetAmount = '30'
  result.taxTotalAmount = '6.90'
  result.outstandingAmount = grandTotalGross
  return result
}

function orderDocument(overrides: Row = {}) {
  return { id: ORDER_ID, number: 'SO-1001', statusValue: 'draft', currencyCode: 'EUR', totals: totals(), lines: [{ id: 'order-line-1', cartLineId: 'line-1' }], ...overrides }
}

function setup(options: {
  lookups?: Array<Row | null>
  create?: (input: Row) => unknown
  session?: Row
  lock?: Row
} = {}) {
  const db = makeState(submittingSession('stock_reserved', options.session as never))
  const lookups = [...(options.lookups ?? [null, { documentKind: 'order', state: 'created', document: orderDocument() }])]
  const findDocumentByCreationKey = jest.fn(async () => (lookups.length > 1 ? lookups.shift() : lookups[0]) ?? null)
  const cartService = { unlock: jest.fn(async () => ({ ok: true })) }
  const release = jest.fn(async () => ({ released: true }))
  const { container, calls } = makeContainer(db, {
    cartService,
    policyResolutionService: {},
    salesDocumentLookupService: { resolveOrderStatusEntryId: jest.fn(), findDocumentByCreationKey },
    commandHandlers: {
      'sales.orders.create': (input) => (options.create ? options.create(input) : { orderId: ORDER_ID }),
      'availability.release': release as never,
    },
  })
  const lock = lockResult({ pricing: { ...(lockResult().pricing as Row), documentTotals: totals() }, ...options.lock })
  const run = () => createDocumentCommand.execute({ lock }, makeCtx(container))
  return { db, calls, run, findDocumentByCreationKey, cartService, release }
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error('expected a failure') }, (caught: unknown) => caught)
  return { error, status: isCrudHttpError(error) ? error.status : null, body: isCrudHttpError(error) ? (error.body as Row) : null, meta: readSubmitFailure(error) }
}

beforeEach(() => {
  mockReportError.mockClear()
})

describe('checkout.session.createDocument (§7.2 step 5)', () => {
  it('creates the order with the full field mapping and writes document_created', async () => {
    const snapshotLine = line({ metadata: { gift: false } } as never)
    const discount = discountDraft()
    const lock = {
      cart: { storeId: null, customerId: 'person-1', companyId: 'company-1' },
      snapshot: { lines: [{ cartLineId: 'line-1', snapshot: snapshotLine }], adjustments: [discount], appliedCodes: [] },
    }
    const { db, calls, run } = setup({
      lock,
      session: { billingSameAsShipping: false, billingAddress: { companyName: 'Acme', addressLine1: 'B 1', city: 'Krakow', postalCode: '30-001', country: 'PL' } },
    })
    const result = await run()
    expect(result).toEqual({ salesOrderId: ORDER_ID, orderNumber: 'SO-1001', duplicate: false, reused: false, lineMap: [{ cartLineId: 'line-1', salesOrderLineId: 'order-line-1' }] })
    const create = calls.find((call) => call.id === 'sales.orders.create')!
    expect(create.input).toEqual({
      ...scope,
      creationKey: DOCUMENT_REF,
      externalReference: DOCUMENT_REF,
      suppressStaffNotification: true,
      statusEntryId: DRAFT_ENTRY,
      channelId: CHANNEL_ID,
      currencyCode: 'EUR',
      customerEntityId: 'company-1',
      customerSnapshot: { customer: { displayName: 'Acme', primaryEmail: 'buyer@example.com', primaryPhone: '+48 600 100 200' } },
      billingAddressSnapshot: { companyName: 'Acme', addressLine1: 'B 1', city: 'Krakow', postalCode: '30-001', country: 'PL' },
      shippingAddressSnapshot: db.session.shippingAddress,
      shippingMethodCode: 'courier',
      shippingMethodSnapshot: db.session.shippingMethod,
      paymentMethodCode: 'stripe',
      paymentMethodSnapshot: { kind: 'gateway', providerKey: 'stripe', label: 'Stripe' },
      metadata: { sourceModule: 'checkout', checkoutSessionId: SESSION_ID, checkoutAttempt: 1 },
      lines: [{ ...withoutNullKeys(snapshotLine), metadata: { gift: false, cartLineId: 'line-1' } }],
      adjustments: [discount, { ...((lockResult().pricing as Row).shippingAdjustment as Row), amountNet: 10 }],
    })
    expect(create.input).not.toHaveProperty('customerReference')
    expect(calls.some((call) => call.id.startsWith('sales.quotes.'))).toBe(false)
    expect(db.session).toMatchObject({ submitProgress: 'document_created', salesOrderId: ORDER_ID })
    expect(db.events).toEqual([expect.objectContaining({ kind: 'document_created', payload: { attempt: 1, salesOrderId: ORDER_ID, duplicate: false, reused: false } })])
  })

  it('names the buyer from the shipping address and drops an invalid phone', async () => {
    const { calls, run } = setup({ session: { phone: 'call me maybe' } })
    await run()
    const create = calls.find((call) => call.id === 'sales.orders.create')!
    expect(create.input.customerSnapshot).toEqual({ customer: { displayName: 'Ada Buyer', primaryEmail: 'buyer@example.com' } })
    expect(create.input).not.toHaveProperty('customerEntityId')
  })

  it('appends the delivery-discount draft after the shipping adjustment', async () => {
    const deliveryDiscount = { scope: 'order', kind: 'discount', code: 'delivery_discount', promotionId: 'promo-ship', amountGrossExact: '2', currencyCode: 'EUR' }
    const base = lockResult().pricing as Row
    const { calls, run } = setup({ lock: { pricing: { ...base, documentTotals: totals(), deliveryDiscountAdjustment: deliveryDiscount } } })
    await run()
    const create = calls.find((call) => call.id === 'sales.orders.create')!
    expect(create.input.adjustments).toEqual([
      { ...(base.shippingAdjustment as Row), amountNet: 10 },
      { ...deliveryDiscount, amountGross: 2 },
    ])
  })

  it('takes over the order another caller of the attempt created (duplicate)', async () => {
    const { db, run } = setup({ create: () => ({ orderId: ORDER_ID, duplicate: true }) })
    await expect(run()).resolves.toMatchObject({ salesOrderId: ORDER_ID, duplicate: true, reused: false })
    expect(db.session.salesOrderId).toBe(ORDER_ID)
  })

  it('reuses an order found by its creation key without a create', async () => {
    const { calls, run } = setup({ lookups: [{ documentKind: 'order', state: 'created', document: orderDocument() }] })
    await expect(run()).resolves.toMatchObject({ salesOrderId: ORDER_ID, reused: true })
    expect(calls.some((call) => call.id === 'sales.orders.create')).toBe(false)
  })

  it('answers submit_interrupted after the keyed releases when the key was retired', async () => {
    const { db, run, cartService, release } = setup({
      create: () => { throw new CrudHttpError(409, { error: 'retired', code: 'document_creation_key_retired' }) },
    })
    const outcome = await failure(run())
    expect(outcome.status).toBe(409)
    expect(outcome.body?.code).toBe('submit_interrupted')
    expect(outcome.meta).toMatchObject({ compensate: false })
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `checkout:${SESSION_ID}:1:stock` }), expect.anything())
    expect(cartService.unlock).toHaveBeenCalledWith({ cartId: CART_ID, ...scope, checkoutSessionId: SESSION_ID, checkoutAttempt: 1 })
    expect(db.session.submitProgress).toBe('stock_reserved')
    expect(db.events).toHaveLength(0)
  })

  it('reports a creation-key conflict as a defect for compensation without retirement', async () => {
    const { run } = setup({
      create: () => { throw new CrudHttpError(409, { error: 'conflict', code: 'document_creation_key_conflict' }) },
    })
    const outcome = await failure(run())
    expect(outcome.status).toBe(500)
    expect(outcome.meta).toMatchObject({ atStep: '5b', compensate: true, notify: true, failureCode: 'document_creation_key_conflict' })
    expect(outcome.meta?.createDispatched).toBeFalsy()
    expect(mockReportError).toHaveBeenCalled()
  })

  it('marks an unexpected create failure as dispatched so compensation retires the key', async () => {
    const { run } = setup({ create: () => { throw new Error('connection reset') } })
    const outcome = await failure(run())
    expect(outcome.meta).toMatchObject({ atStep: '5b', compensate: true, createDispatched: true })
  })

  it('answers 500 totals_mismatch with the order for compensation when a persisted total differs', async () => {
    const { db, run } = setup({ lookups: [null, { documentKind: 'order', state: 'created', document: orderDocument({ totals: { ...totals(), discountTotalAmount: '0.01' } }) }] })
    const outcome = await failure(run())
    expect(outcome.status).toBe(500)
    expect(outcome.body?.code).toBe('totals_mismatch')
    expect(outcome.meta).toMatchObject({ atStep: '5c', compensate: true, notify: true, salesOrderId: ORDER_ID })
    expect(db.session.submitProgress).toBe('stock_reserved')
  })

  it('treats a missing persisted total key as a mismatch', async () => {
    const partial = totals()
    delete (partial as Record<string, string | undefined>).refundedTotalAmount
    const { run } = setup({ lookups: [null, { documentKind: 'order', state: 'created', document: orderDocument({ totals: partial }) }] })
    const outcome = await failure(run())
    expect(outcome.body?.code).toBe('totals_mismatch')
  })

  it('compares the grand total gross with the payable', async () => {
    const { run } = setup({ lock: { pricing: { ...(lockResult().pricing as Row), documentTotals: totals(), payableGross: eur('36.91') } } })
    const outcome = await failure(run())
    expect(outcome.body?.code).toBe('totals_mismatch')
  })

  it('answers 500 for compensation when a cart line has no order line', async () => {
    const { run } = setup({ lookups: [null, { documentKind: 'order', state: 'created', document: orderDocument({ lines: [] }) }] })
    const outcome = await failure(run())
    expect(outcome.status).toBe(500)
    expect(outcome.meta).toMatchObject({ atStep: '5d', compensate: true, salesOrderId: ORDER_ID, failureCode: 'document_line_missing' })
  })
})
