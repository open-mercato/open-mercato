const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readSubmitFailure } from '../../lib/submitSupport'
import { buildReservationItems, reserveStockCommand } from '../submit'
import {
  PRODUCT_ID,
  SESSION_ID,
  line,
  lockResult,
  makeContainer,
  makeCtx,
  makeState,
  scope,
  submittingSession,
  type Row,
} from './submitHarness'

const VARIANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function reserveAnswer(overrides: Row = {}) {
  return {
    reserved: true,
    reservationId: 'reservation-1',
    status: 'active',
    expiresAt: '2026-12-31T10:15:00.000Z',
    lines: [{ key: `${PRODUCT_ID}:`, catalogProductId: PRODUCT_ID, catalogVariantId: null, requested: 2, outcome: 'held', heldQuantity: 2, backorderQuantity: 0, available: 5 }],
    shortfall: [],
    ...overrides,
  }
}

function setup(reserve: (input: Row, ctx: Row) => unknown, options: { availability?: boolean; lock?: Row } = {}) {
  const db = makeState(submittingSession('locked'))
  const { container, calls } = makeContainer(db, {
    policyResolutionService: options.availability === false ? null : {},
    commandHandlers: { 'availability.reserve': reserve as never },
  })
  const run = () => reserveStockCommand.execute({ lock: lockResult(options.lock) }, makeCtx(container))
  return { db, calls, run }
}

describe('buildReservationItems', () => {
  it('sums repeated (product, variant) lines and keeps variants apart', () => {
    expect(
      buildReservationItems([
        { snapshot: line({ quantity: 1.1 }) },
        { snapshot: line({ quantity: 2.2 }) },
        { snapshot: line({ productVariantId: VARIANT_ID, quantity: 1 }) },
        { snapshot: line({ productId: null, quantity: 9 } as never) },
      ]),
    ).toEqual([
      { catalogProductId: PRODUCT_ID, catalogVariantId: null, quantity: 3.3 },
      { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1 },
    ])
  })
})

describe('checkout.session.reserveStock (§7.2 step 3)', () => {
  it('reserves with the attempt key in the checkpoint transaction and writes stock_reserved', async () => {
    let lifetimeSeen = false
    const { db, calls, run } = setup(async (_input, ctx) => {
      lifetimeSeen = Boolean(getTransactionLifetime(ctx.transactionalEm as never))
      return reserveAnswer()
    })
    await expect(run()).resolves.toEqual({ reservationId: 'reservation-1', status: 'active', skipped: false })
    expect(calls[0].input).toEqual({
      ...scope,
      storeId: null,
      items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: null, quantity: 2 }],
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      idempotencyKey: `checkout:${SESSION_ID}:1:stock`,
      ttlSeconds: 900,
    })
    expect(lifetimeSeen).toBe(true)
    expect(calls[0].ctx.transactionalEm).toBeDefined()
    expect(calls[0].ctx.transactionLifetime).toBeUndefined()
    expect(db.session.submitProgress).toBe('stock_reserved')
    expect(db.events).toEqual([expect.objectContaining({ kind: 'stock_reserved', payload: expect.objectContaining({ attempt: 1, reservationId: 'reservation-1' }) })])
  })

  it('passes the cart store so a store policy applies', async () => {
    const { calls, run } = setup(async () => reserveAnswer(), { lock: { cart: { storeId: 'store-1', customerId: null, companyId: null } } })
    await run()
    expect(calls[0].input.storeId).toBe('store-1')
  })

  it('answers 409 stock_shortfall with only the short lines and rolls the checkpoint back', async () => {
    const shortfall = [{ catalogProductId: PRODUCT_ID, catalogVariantId: null, requested: 2, available: 1 }]
    const { db, run } = setup(async () => reserveAnswer({ reserved: false, shortfall }))
    const error = await run().catch((caught: unknown) => caught)
    expect(isCrudHttpError(error) && error.status).toBe(409)
    expect(isCrudHttpError(error) && error.body).toMatchObject({ code: 'stock_shortfall', details: { lines: shortfall } })
    expect(readSubmitFailure(error)).toMatchObject({ atStep: '3', compensate: true })
    expect(db.session.submitProgress).toBe('locked')
    expect(db.events).toHaveLength(0)
  })

  it('continues past a backorder line', async () => {
    const { db, run } = setup(async () =>
      reserveAnswer({ lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: null, requested: 2, outcome: 'backorder', heldQuantity: 1, backorderQuantity: 1, available: 1 }] }),
    )
    await run()
    expect(db.session.submitProgress).toBe('stock_reserved')
  })

  it('skips the reserve without availability and still checkpoints', async () => {
    const reserve = jest.fn()
    const { db, run } = setup(reserve, { availability: false })
    await expect(run()).resolves.toEqual({ reservationId: null, status: 'not_tracked', skipped: true })
    expect(reserve).not.toHaveBeenCalled()
    expect(db.session.submitProgress).toBe('stock_reserved')
  })

  it('answers submit_interrupted, rolling the hold back, when recovery reopened the attempt', async () => {
    const { db, run } = setup(async () => {
      db.session.status = 'open'
      return reserveAnswer()
    })
    const error = await run().catch((caught: unknown) => caught)
    expect(isCrudHttpError(error) && error.body).toMatchObject({ code: 'submit_interrupted' })
    expect(readSubmitFailure(error)).toMatchObject({ compensate: false })
  })
})
