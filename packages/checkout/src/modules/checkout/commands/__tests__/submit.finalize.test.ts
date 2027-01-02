const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readSubmitFailure } from '../../lib/submitSupport'
import { distinctAppliedCodes, finalizeCommand } from '../submit'
import {
  CART_ID,
  ORDER_ID,
  SESSION_ID,
  TENANT_ID,
  ORG_ID,
  lockResult,
  makeContainer,
  makeCtx,
  makeState,
  submittingSession,
  type Row,
} from './submitHarness'

const CODE_A = '00000000-0000-4000-8000-00000000000a'
const CODE_B = '00000000-0000-4000-8000-00000000000b'
const APPLIED = [{ promotionId: 'promo-cart-10', promotionName: 'Ten', effects: [{ type: 'CART_DISCOUNT' }] }]
const CODES = [
  { codeId: CODE_B, codeString: 'BBB', promotionId: 'promo-cart-10' },
  { codeId: CODE_A, codeString: 'AAA', promotionId: 'promo-cart-10' },
  { codeId: CODE_B, codeString: 'BBB', promotionId: 'promo-cart-10' },
]

type Handler = (input: Row, ctx: CommandRuntimeContext) => unknown

function setup(handlers: Partial<Record<string, Handler>> = {}, options: { stockSkipped?: boolean; availability?: boolean; promotions?: boolean } = {}) {
  const db = makeState(submittingSession('document_created', { salesOrderId: ORDER_ID }))
  const order: string[] = []
  const transactions: unknown[] = []
  const liveLifetimes: boolean[] = []
  const record = (id: string, fallback: Handler): Handler => (input, ctx) => {
    order.push(id)
    if (ctx.transactionalEm) {
      transactions.push(ctx.transactionalEm)
      liveLifetimes.push(getTransactionLifetime(ctx.transactionalEm as never) !== null && ctx.transactionLifetime === undefined)
    }
    return (handlers[id] ?? fallback)(input, ctx)
  }
  const { container, calls } = makeContainer(db, {
    policyResolutionService: options.availability === false ? null : {},
    promotionsService: options.promotions === false ? null : { evaluate: jest.fn() },
    commandHandlers: {
      'availability.commit': record('availability.commit', () => ({ reservationId: 'reservation-1', status: 'committed', shortfall: [] })),
      'promotions.usage.register': record('promotions.usage.register', () => ({ ok: true, budgetExceeded: [] })),
      'promotions.code.use': record('promotions.code.use', () => ({ ok: true })),
    },
  })
  const lock = lockResult({
    cart: { storeId: null, customerId: 'person-1', companyId: null },
    appliedPromotions: APPLIED,
    snapshot: { ...(lockResult().snapshot as Row), appliedCodes: CODES },
    codeTypes: { [CODE_A]: 'dynamic' },
  })
  const run = () =>
    finalizeCommand.execute(
      {
        lock,
        stock: { reservationId: 'reservation-1', status: 'active', skipped: options.stockSkipped ?? false },
        document: { salesOrderId: ORDER_ID, orderNumber: 'SO-1', duplicate: false, reused: false, lineMap: [] },
      },
      makeCtx(container),
    )
  return { db, calls, order, transactions, liveLifetimes, run }
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => { throw new Error('expected a failure') }, (caught: unknown) => caught)
  return { status: isCrudHttpError(error) ? error.status : null, body: isCrudHttpError(error) ? (error.body as Row) : null, meta: readSubmitFailure(error) }
}

describe('distinctAppliedCodes', () => {
  it('keeps one entry per code in ascending codeId order', () => {
    expect(distinctAppliedCodes(CODES).map((code) => code.codeId)).toEqual([CODE_A, CODE_B])
  })
})

describe('checkout.session.finalize (§7.2 steps 6a and 6c)', () => {
  it('commits stock, registers usage first, uses each code once and writes finalized in one transaction', async () => {
    const { db, calls, order, transactions, liveLifetimes, run } = setup()
    await expect(run()).resolves.toEqual({ status: 'finalized', promotionIds: ['promo-cart-10'], codeIds: [CODE_A, CODE_B] })
    expect(order).toEqual(['availability.commit', 'promotions.usage.register', 'promotions.code.use', 'promotions.code.use'])
    const commit = calls.find((call) => call.id === 'availability.commit')!
    expect(commit.input).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID, idempotencyKey: `checkout:${SESSION_ID}:1:stock`, orderId: ORDER_ID })
    expect(commit.ctx.transactionalEm).toBeUndefined()
    const usage = calls.find((call) => call.id === 'promotions.usage.register')!
    expect(usage.input).toEqual({ orderId: ORDER_ID, orderType: 'order', customerId: 'person-1', currency: 'EUR', appliedPromotions: APPLIED })
    expect(usage.ctx.auth).toEqual({ tenantId: TENANT_ID, orgId: ORG_ID })
    expect(liveLifetimes).toEqual([true, true, true])
    const uses = calls.filter((call) => call.id === 'promotions.code.use')
    expect(uses.map((call) => call.input)).toEqual([
      { codeId: CODE_A, codeString: 'AAA', cartId: CART_ID, orderId: ORDER_ID, customerId: 'person-1', type: 'dynamic' },
      { codeId: CODE_B, codeString: 'BBB', cartId: CART_ID, orderId: ORDER_ID, customerId: 'person-1', type: 'static' },
    ])
    expect(new Set(transactions).size).toBe(1)
    expect(db.session.submitProgress).toBe('finalized')
    expect(db.events).toEqual([expect.objectContaining({ kind: 'promotions_registered', payload: { attempt: 1, salesOrderId: ORDER_ID, promotionIds: ['promo-cart-10'], codeIds: [CODE_A, CODE_B] } })])
  })

  it('answers 409 stock_shortfall for compensation when the hold was lost', async () => {
    const shortfall = [{ catalogProductId: 'p', catalogVariantId: null, requested: 2, available: 0 }]
    const { db, order, run } = setup({ 'availability.commit': () => ({ status: 'stock_lost', shortfall }) })
    const outcome = await failure(run())
    expect(outcome.status).toBe(409)
    expect(outcome.body).toMatchObject({ code: 'stock_shortfall', details: { lines: shortfall } })
    expect(outcome.meta).toMatchObject({ atStep: '6a', compensate: true, notify: true, salesOrderId: ORDER_ID })
    expect(order).toEqual(['availability.commit'])
    expect(db.session.submitProgress).toBe('document_created')
  })

  it('rolls back all of 6c and answers promotion_unavailable on an exceeded budget', async () => {
    const { db, order, run } = setup({ 'promotions.usage.register': () => ({ ok: true, budgetExceeded: ['promo-cart-10'] }) })
    const outcome = await failure(run())
    expect(outcome.status).toBe(409)
    expect(outcome.body).toMatchObject({ code: 'promotion_unavailable', details: { promotionIds: ['promo-cart-10'] } })
    expect(outcome.meta).toMatchObject({ atStep: '6c', compensate: true, salesOrderId: ORDER_ID })
    expect(order).not.toContain('promotions.code.use')
    expect(db.session.submitProgress).toBe('document_created')
    expect(db.events).toHaveLength(0)
  })

  it('rolls back the usage it registered when a code is refused', async () => {
    const used: string[] = []
    const { db, transactions, run } = setup({
      'promotions.code.use': (input) => {
        if (input.codeId === CODE_B) throw new CrudHttpError(422, { error: 'code used up' })
        used.push(input.codeId as string)
        return { ok: true }
      },
    })
    const outcome = await failure(run())
    expect(outcome.body).toMatchObject({ code: 'promotion_unavailable', details: { codeIds: [CODE_B] } })
    expect(used).toEqual([CODE_A])
    expect(new Set(transactions).size).toBe(1)
    expect(db.session.submitProgress).toBe('document_created')
    expect(db.events).toHaveLength(0)
  })

  it('skips the commit for a skipped reservation and promotions without the module', async () => {
    const { db, order, run } = setup({}, { stockSkipped: true, promotions: false })
    await expect(run()).resolves.toEqual({ status: 'finalized', promotionIds: [], codeIds: [] })
    expect(order).toEqual([])
    expect(db.session.submitProgress).toBe('finalized')
  })

  it('answers submit_interrupted and writes no promotion when recovery moved the attempt', async () => {
    const { db, run } = setup({
      'promotions.usage.register': () => {
        db.session.submitProgress = 'reopening'
        return { ok: true, budgetExceeded: [] }
      },
    })
    const outcome = await failure(run())
    expect(outcome.body?.code).toBe('submit_interrupted')
    expect(outcome.meta).toMatchObject({ compensate: false })
  })
})
