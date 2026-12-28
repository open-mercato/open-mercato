jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitCartEvent: jest.fn((...args: unknown[]) => actual.emitCartEvent(...args)) }
})

import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import { resolveAmountDecimalPlaces } from '@open-mercato/shared/lib/decimal'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { DefaultSalesCalculationService } from '@open-mercato/core/modules/sales/services/salesCalculationService'
import { emitCartEvent } from '../../events'
import { CartServiceImpl } from '../../lib/cartService'
import type { CartServiceContainer } from '../../lib/cartService'
import { releaseStaleCartLocks } from '../../lib/sweepers'
import type { CartCreateCommandInput, CartCreateResult } from '../cart'
import type { CartLinesAddInput } from '../lines'
import type { CartPromotionsApplyInput } from '../promotions'
import type {
  CartLockInput,
  CartLockResult,
  CartMarkConvertedInput,
  CartMarkConvertedResult,
  CartUnlockInput,
  CartUnlockResult,
} from '../lock'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededCart,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip
const emitCartEventMock = emitCartEvent as jest.MockedFunction<typeof emitCartEvent>
const PAY_LINK_REASON = 'checkout.pay_link:link-lock-06'

/**
 * Cart spec §9.1, slice CA3, on real PostgreSQL with the real `cart.lock`, `cart.unlock`,
 * `cart.markConverted` and `cart.promotions.apply` commands and the real sweep:
 * `TC-CART-LOCK-13` (attempt fence, D-R5-CA14), `TC-CART-CONC-09` (different attempts of one
 * session), `TC-CART-LOCK-11` (conversion replay after a restart, D-R5-CA12) and
 * `TC-CART-LOCK-06` (the sales snapshot reproduces `Cart.totals`, D-R5-CA6, D-R5-CA18).
 */
describeWithPostgres('checkout seam attempt fence (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-checkout-seam')
  }, 120_000)

  beforeEach(() => {
    emitCartEventMock.mockClear()
  })

  afterEach(async () => {
    expect(await h().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; cart: SeededCart; session: string }

  async function seedFixture(): Promise<Fixture> {
    const scope = h().newTenant()
    const product = await h().seedPricedProduct(scope)
    const cart = await h().seedBasketCart(scope, [product])
    return { scope, cart, session: `session-s-${cart.cartId}` }
  }

  function lock(fixture: Fixture, input: Partial<CartLockInput> = {}) {
    return h().run<CartLockInput, CartLockResult>(
      'cart.lock',
      { cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId: fixture.session, routeContext: fixture.cart.routeContext, ...input },
      fixture.scope,
    )
  }

  function unlock(fixture: Fixture, input: Partial<CartUnlockInput> = {}) {
    return h().run<CartUnlockInput, CartUnlockResult>('cart.unlock', { cartId: fixture.cart.cartId, ...fixture.scope, ...input }, fixture.scope)
  }

  function convert(fixture: Fixture, input: Partial<CartMarkConvertedInput> = {}) {
    return h().run<CartMarkConvertedInput, CartMarkConvertedResult>(
      'cart.markConverted',
      { cartId: fixture.cart.cartId, ...fixture.scope, ...input },
      fixture.scope,
    )
  }

  function service(): CartServiceImpl {
    const container: CartServiceContainer = {
      resolve: <T,>(name: string): T => {
        if (name === 'em') return h().orm.em as T
        throw new Error(`[internal] not registered: ${name}`)
      },
    }
    return new CartServiceImpl(container)
  }

  async function lockRow(cartId: string) {
    const row = await h().readCart(cartId)
    return {
      status: row.status,
      checkoutSessionId: row.checkoutSessionId,
      checkoutAttempt: row.checkoutAttempt,
      lockExpiresAt: row.lockExpiresAt?.getTime(),
      updatedAt: row.updatedAt.getTime(),
    }
  }

  async function fixtureLockedByAttemptTwo(): Promise<Fixture> {
    const fixture = await seedFixture()
    await lock(fixture, { checkoutAttempt: 1 })
    await unlock(fixture, { checkoutSessionId: fixture.session, checkoutAttempt: 1 })
    const relocked = await lock(fixture, { checkoutAttempt: 2 })
    expect(relocked.extended).toBe(false)
    return fixture
  }

  describe('TC-CART-LOCK-13 cross-attempt fence (fence half)', () => {
    it("attempt 1 cannot unlock, extend, convert or re-lock attempt 2's live lock, and the lock stays intact", async () => {
      const fixture = await fixtureLockedByAttemptTwo()
      const before = await lockRow(fixture.cart.cartId)
      expect(before).toMatchObject({ status: 'locked', checkoutSessionId: fixture.session, checkoutAttempt: 2 })
      const stale = { checkoutSessionId: fixture.session, checkoutAttempt: 1 }

      expect(expectHttpRejection(await track(unlock(fixture, stale)).settled).status).toBe(404)
      const extend = expectHttpRejection(await track(lock(fixture, { ...stale, extendOnly: true })).settled)
      expect(extend.status).toBe(409)
      expect(extend.body).toMatchObject({ code: 'cart_lock_lost' })
      expect(expectHttpRejection(await track(convert(fixture, { ...stale, salesOrderId: crypto.randomUUID() })).settled).status).toBe(404)
      const fresh = expectHttpRejection(await track(lock(fixture, stale)).settled)
      expect(fresh.status).toBe(423)
      expect(fresh.body).toMatchObject({ code: 'cart_locked', checkoutSessionId: fixture.session })

      expect(await lockRow(fixture.cart.cartId)).toEqual(before)
    })

    it('a call that omits the attempt matches none of the four on an attempt-scoped lock, and omitting both is the uniform 404', async () => {
      const fixture = await fixtureLockedByAttemptTwo()
      const before = await lockRow(fixture.cart.cartId)
      const sessionOnly = { checkoutSessionId: fixture.session }

      expect(expectHttpRejection(await track(unlock(fixture, sessionOnly)).settled).status).toBe(404)
      expect(expectHttpRejection(await track(lock(fixture, { extendOnly: true })).settled).body).toMatchObject({ code: 'cart_lock_lost' })
      expect(expectHttpRejection(await track(convert(fixture, sessionOnly)).settled).status).toBe(404)
      expect(expectHttpRejection(await track(lock(fixture)).settled).status).toBe(423)
      expect(expectHttpRejection(await track(unlock(fixture)).settled).status).toBe(404)
      expect(expectHttpRejection(await track(convert(fixture)).settled).status).toBe(404)

      expect(await lockRow(fixture.cart.cartId)).toEqual(before)
    })

    it('keeps the session-only behaviour and the omitted-session bridge on unversioned locks', async () => {
      const unlocked = await seedFixture()
      await lock(unlocked)
      expect((await lock(unlocked, { extendOnly: true })).extended).toBe(true)
      expect((await unlock(unlocked)).cart.status).toBe('active')

      const converted = await seedFixture()
      await lock(converted)
      expect((await convert(converted)).cart.status).toBe('converted')
      expect((await h().readCart(converted.cart.cartId)).convertedCheckoutAttempt ?? null).toBeNull()
    })

    it('getCheckoutView reports the holder pair, and attempt 2 converts once, storing converted_checkout_attempt = 2', async () => {
      const fixture = await fixtureLockedByAttemptTwo()
      const view = await service().getCheckoutView({ cartId: fixture.cart.cartId, ...fixture.scope })
      expect(view).toMatchObject({ status: 'locked', checkoutSessionId: fixture.session, checkoutAttempt: 2 })

      const result = await convert(fixture, { checkoutSessionId: fixture.session, checkoutAttempt: 2, salesOrderId: crypto.randomUUID() })
      expect(result.cart.status).toBe('converted')
      const row = await h().readCart(fixture.cart.cartId)
      expect(row.checkoutAttempt ?? null).toBeNull()
      expect(row.convertedCheckoutAttempt).toBe(2)
      expect(row.checkoutSessionId).toBe(fixture.session)
    })

    it('release-stale-locks past expiry clears checkout_attempt with the session id', async () => {
      const fixture = await seedFixture()
      await lock(fixture, { checkoutAttempt: 3, lockTtlMs: 60_000 })
      const locked = await h().readCart(fixture.cart.cartId)
      const sweepNow = new Date((locked.lockExpiresAt as Date).getTime() + 1)
      const result = await releaseStaleCartLocks(h().orm.em.fork() as EntityManager, { tenantId: fixture.scope.tenantId }, sweepNow)
      expect(result).toEqual({ transitioned: 1 })
      const row = await h().readCart(fixture.cart.cartId)
      expect(row).toMatchObject({ status: 'active', checkoutSessionId: null, checkoutAttempt: null })
    })
  })

  describe('TC-CART-CONC-09 different attempts of one session', () => {
    it('two concurrent fresh locks by different attempts of one session yield one locked cart and one 423 cart_locked', async () => {
      const fixture = await seedFixture()
      const [first, second] = await Promise.all([
        track(lock(fixture, { checkoutAttempt: 1 })).settled,
        track(lock(fixture, { checkoutAttempt: 2 })).settled,
      ])
      const outcomes = [first, second]
      const winners = outcomes.filter((outcome) => outcome.ok)
      const losers = outcomes.filter((outcome) => !outcome.ok)
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      expect(expectFulfilled(winners[0]).cart.status).toBe('locked')
      const refusal = expectHttpRejection(losers[0])
      expect(refusal.status).toBe(423)
      expect(refusal.body).toMatchObject({ code: 'cart_locked', checkoutSessionId: fixture.session })
      const winningAttempt = first.ok ? 1 : 2
      expect(await lockRow(fixture.cart.cartId)).toMatchObject({ status: 'locked', checkoutAttempt: winningAttempt })
    })
  })
  function convertedEvents(cartId: string): unknown[][] {
    return emitCartEventMock.mock.calls.filter(
      ([id, payload]) => id === 'cart.cart.converted' && (payload as { cartId?: string }).cartId === cartId,
    )
  }

  /** A new command bus and request container: the command process after a restart. */
  function restartedService(): CartServiceImpl {
    const container = createContainer()
    container.register({
      em: asValue(h().orm.em.fork()),
      commandBus: asValue(new CommandBus()),
      dataEngine: asValue({
        markOrmEntityChange: (): void => undefined,
        flushOrmEntityChanges: async (): Promise<void> => undefined,
      }),
    })
    return new CartServiceImpl(container)
  }

  async function orderLineMap(cartId: string) {
    const lines = await h().readActiveLines(cartId)
    return lines.map((line, index) => ({ cartLineId: line.id, salesOrderLineId: `order-line-${index + 1}` }))
  }

  describe('TC-CART-LOCK-13 cross-attempt fence (conversion half)', () => {
    it("attempt 1 cannot read attempt 2's snapshot; attempt 2 converts once and replays, attempt 1's replay is 404", async () => {
      const fixture = await fixtureLockedByAttemptTwo()
      const before = await lockRow(fixture.cart.cartId)
      const stale = { cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId: fixture.session, checkoutAttempt: 1 }

      await expect(service().getSalesSnapshot(stale)).rejects.toMatchObject({ status: 404 })
      expect(await lockRow(fixture.cart.cartId)).toEqual(before)

      const snapshot = await service().getSalesSnapshot({ ...stale, checkoutAttempt: 2 })
      expect(snapshot.lines).toHaveLength(1)

      const salesOrderId = crypto.randomUUID()
      const lineMap = await orderLineMap(fixture.cart.cartId)
      const holder = { checkoutSessionId: fixture.session, checkoutAttempt: 2, salesOrderId, lineMap }
      const converted = await convert(fixture, holder)
      expect(converted.alreadyConverted).toBeUndefined()

      const replay = await restartedService().markConverted({ cartId: fixture.cart.cartId, ...fixture.scope, ...holder })
      expect(replay).toEqual({ cart: expect.objectContaining({ status: 'converted' }), alreadyConverted: true })
      const staleReplay = expectHttpRejection(
        await track(restartedService().markConverted({ cartId: fixture.cart.cartId, ...fixture.scope, ...holder, checkoutAttempt: 1 })).settled,
      )
      expect(staleReplay.status).toBe(404)
      expect(convertedEvents(fixture.cart.cartId)).toHaveLength(1)
    })
  })

  describe('TC-CART-LOCK-11 conversion replay after a restart', () => {
    it('replays the same session and order with alreadyConverted, writing and emitting nothing; anything else is 404', async () => {
      const fixture = await seedFixture()
      await lock(fixture, { checkoutAttempt: 1 })
      const salesOrderId = crypto.randomUUID()
      const lineMap = await orderLineMap(fixture.cart.cartId)
      const holder = { checkoutSessionId: fixture.session, checkoutAttempt: 1, salesOrderId, lineMap }
      await convert(fixture, holder)
      const converted = await h().readCart(fixture.cart.cartId)
      expect(converted).toMatchObject({ status: 'converted', convertedDocumentId: salesOrderId, convertedDocumentKind: 'order', convertedCheckoutAttempt: 1 })
      expect(convertedEvents(fixture.cart.cartId)).toHaveLength(1)
      expect(convertedEvents(fixture.cart.cartId)[0][1]).toMatchObject({
        checkoutSessionId: fixture.session,
        salesOrderId,
        salesQuoteId: null,
        lineMap,
      })

      const replay = await restartedService().markConverted({ cartId: fixture.cart.cartId, ...fixture.scope, ...holder })
      expect(replay.alreadyConverted).toBe(true)
      const afterReplay = await h().readCart(fixture.cart.cartId)
      expect(afterReplay.updatedAt.getTime()).toBe(converted.updatedAt.getTime())
      expect(convertedEvents(fixture.cart.cartId)).toHaveLength(1)

      const refusals = [
        { ...holder, salesOrderId: crypto.randomUUID() },
        { checkoutSessionId: fixture.session, checkoutAttempt: 1, salesQuoteId: salesOrderId },
        { ...holder, checkoutSessionId: `session-other-${fixture.cart.cartId}` },
      ]
      for (const refusal of refusals) {
        const outcome = await track(restartedService().markConverted({ cartId: fixture.cart.cartId, ...fixture.scope, ...refusal })).settled
        expect(expectHttpRejection(outcome).status).toBe(404)
      }
      expect((await h().readCart(fixture.cart.cartId)).updatedAt.getTime()).toBe(converted.updatedAt.getTime())
    })

    it('a legacy conversion without a recorded identity answers a later replay with 404', async () => {
      const fixture = await seedFixture()
      await lock(fixture)
      await convert(fixture)
      const row = await h().readCart(fixture.cart.cartId)
      expect(row.convertedDocumentId ?? null).toBeNull()
      const outcome = await track(
        restartedService().markConverted({ cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId: fixture.session, salesOrderId: crypto.randomUUID() }),
      ).settled
      expect(expectHttpRejection(outcome).status).toBe(404)
    })
  })

  describe('TC-CART-LOCK-06 the sales snapshot reproduces Cart.totals', () => {
    function runSystem<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope): Promise<TResult> {
      const trusted = h().systemContext(scope, PAY_LINK_REASON)
      return h().runInContext<TInput, TResult>(commandId, input, trusted.ctx, trusted.metadata)
    }

    it('an order-scope percentage code on a taxed line, an override line and a gift code: totals equal per key at 4 dp', async () => {
      const scope = h().newTenant()
      const taxed = await h().seedPricedProduct(scope)
      const overridden = await h().seedPricedProduct(scope)
      const giftProduct = await h().seedPricedProduct(scope)
      const gift = await h().seedGiftCodePromotion(scope, giftProduct)
      const orderCode = await h().seedOrderPercentCodePromotion(scope, 15)

      const created = await runSystem<CartCreateCommandInput, CartCreateResult>('cart.create', {
        channel: 'pay_link', storeId: null, salesChannelId: null, currencyCode: 'USD', locale: 'en-US', taxMode: 'net',
        customerId: null, customerUserId: null, email: null,
      } as CartCreateCommandInput, scope)
      const cartId = created.cartId
      const addLine = (productId: string, quantity: string, extra: Partial<CartLinesAddInput> = {}) =>
        runSystem<CartLinesAddInput, unknown>('cart.lines.add', { ...scope, cartId, productId, quantity, addedByActorType: 'system', ...extra }, scope)
      await addLine(taxed.productId, '3')
      await addLine(overridden.productId, '1', {
        unitPriceOverride: { amount: restoreMoney({ amount: '25.00', currencyCode: 'USD', currencyDecimalPlaces: 2 }), basis: 'gross' },
      })
      for (const codeString of [gift.codeString, orderCode.codeString]) {
        await runSystem<CartPromotionsApplyInput, unknown>('cart.promotions.apply', { cartId, ...scope, codeString }, scope)
      }

      const session = `session-lock-06-${cartId}`
      await runSystem<CartLockInput, CartLockResult>('cart.lock', { cartId, ...scope, checkoutSessionId: session, checkoutAttempt: 1 }, scope)
      const cart = await h().readCart(cartId)
      expect(cart.status).toBe('locked')

      const snapshot = await service().getSalesSnapshot({ cartId, ...scope, checkoutSessionId: session, checkoutAttempt: 1 })
      expect(snapshot.lines).toHaveLength(3)
      expect(snapshot.adjustments).toHaveLength(1)
      expect(snapshot.adjustments[0]).toMatchObject({ scope: 'order', kind: 'discount', promotionId: orderCode.promotionId, metadata: { taxRate: expect.any(Number) } })
      expect(snapshot.appliedCodes).toHaveLength(2)
      expect(snapshot.appliedCodes).toEqual(expect.arrayContaining([
        { codeId: gift.codeId, codeString: gift.codeString, promotionId: gift.promotionId },
        { codeId: orderCode.codeId, codeString: orderCode.codeString, promotionId: orderCode.promotionId },
      ]))
      const overrideLine = (await h().readActiveLines(cartId)).find((line) => line.productId === overridden.productId)!
      expect(snapshot.lines.find((line) => line.cartLineId === overrideLine.id)!.snapshot).toMatchObject({ unitPriceGross: null, unitPriceNet: null, unitPriceGrossExact: '25' })

      const recomputed = await new DefaultSalesCalculationService(null).calculateDocumentTotals({
        documentKind: 'order',
        lines: snapshot.lines.map((line) => line.snapshot),
        adjustments: snapshot.adjustments,
        context: {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          currencyCode: snapshot.currencyCode,
          amountDecimalPlaces: resolveAmountDecimalPlaces(null),
        },
      })
      const stored = cart.totals as Record<string, unknown>
      const recomputedTotals = recomputed.totals as unknown as Record<string, unknown>
      const amountKeys = Object.keys(stored).filter((key) => typeof stored[key] === 'number')
      expect(amountKeys).toEqual(expect.arrayContaining(['subtotalNetAmount', 'taxTotalAmount', 'grandTotalGrossAmount', 'discountTotalAmount']))
      for (const key of amountKeys) {
        expect([key, Number(recomputedTotals[key]).toFixed(4)]).toEqual([key, Number(stored[key]).toFixed(4)])
      }
      expect(Number(stored.discountTotalAmount)).not.toBe(0)
    })
  })
})
