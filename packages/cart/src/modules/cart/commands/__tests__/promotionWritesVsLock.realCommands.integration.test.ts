import { isCartLineMutationLockTimeoutError } from '../../lib/lineMutationLock'
import type { CartLockInput, CartLockResult } from '../lock'
import type { CartRepriceInput, CartRepriceResult } from '../cart'
import type { CartPromotionsApplyInput, CartPromotionsCommandResult, CartPromotionsRemoveInput } from '../promotions'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  reachedBy,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededCart,
  type SeededGiftPromotion,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

/**
 * `TC-CART-CONC-12` (spec §8.1 rev 10.7, §14; slice CA0b): promotion writes and `cart.reprice`
 * racing a fresh `cart.lock` on real PostgreSQL with the real commands. Whichever call takes
 * `cart:lines:<cartId>` first commits first; the other one runs from a cart re-read under
 * that lock. A promotion write or reprice that loses to `cart.lock` answers
 * `409 cart_not_active` and writes nothing, so the lock never snapshots totals that a
 * promotion write then changes.
 *
 * Each race pauses the first call inside its locked transaction (the promotions `evaluate`
 * call every one of these writes makes), starts the second call, waits until the second call
 * has been refused the cart lock at least once, then lets the first call finish.
 */
describeWithPostgres('TC-CART-CONC-12 promotion writes and reprice vs cart.lock (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-promotion-writes-vs-lock')
  }, 120_000)

  afterEach(async () => {
    const unreached = await h().releaseAll()
    expect(unreached).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; cart: SeededCart; promotion: SeededGiftPromotion }

  async function seedCartWithGiftCode(): Promise<Fixture> {
    const scope = h().newTenant()
    const product = await h().seedPricedProduct(scope)
    const giftProduct = await h().seedPricedProduct(scope)
    const cart = await h().seedBasketCart(scope, [product])
    const promotion = await h().seedGiftCodePromotion(scope, giftProduct)
    return { scope, cart, promotion }
  }

  function lockInput({ scope, cart }: Fixture): CartLockInput {
    return { cartId: cart.cartId, ...scope, checkoutSessionId: `session-${cart.cartId}`, routeContext: cart.routeContext }
  }

  function applyInput({ scope, cart, promotion }: Fixture): CartPromotionsApplyInput {
    return { cartId: cart.cartId, ...scope, routeContext: cart.routeContext, codeString: promotion.codeString }
  }

  function removeInput({ scope, cart, promotion }: Fixture): CartPromotionsRemoveInput {
    return { cartId: cart.cartId, ...scope, routeContext: cart.routeContext, promotionId: promotion.promotionId }
  }

  function repriceInput({ scope, cart }: Fixture): CartRepriceInput {
    return { cartId: cart.cartId, ...scope, trigger: 'stale_snapshot', routeContext: cart.routeContext }
  }

  const runLock = (fixture: Fixture) => h().run<CartLockInput, CartLockResult>('cart.lock', lockInput(fixture), fixture.scope)
  const runApply = (fixture: Fixture) =>
    h().run<CartPromotionsApplyInput, CartPromotionsCommandResult>('cart.promotions.apply', applyInput(fixture), fixture.scope)
  const runRemove = (fixture: Fixture) =>
    h().run<CartPromotionsRemoveInput, CartPromotionsCommandResult>('cart.promotions.remove', removeInput(fixture), fixture.scope)
  const runReprice = (fixture: Fixture) =>
    h().run<CartRepriceInput, CartRepriceResult>('cart.reprice', repriceInput(fixture), fixture.scope)

  async function seedCartWithAppliedGift(): Promise<Fixture> {
    const fixture = await seedCartWithGiftCode()
    await runApply(fixture)
    const giftLines = (await h().readActiveLines(fixture.cart.cartId)).filter((line) => line.origin === 'promotion')
    expect(giftLines).toHaveLength(1)
    return fixture
  }

  /**
   * Pauses `first` inside its locked transaction, starts `second`, waits until `second` has
   * been refused the cart lock, then lets `first` commit. Returns both outcomes.
   */
  async function race<TFirst, TSecond>(
    cartId: string,
    first: () => Promise<TFirst>,
    second: () => Promise<TSecond>,
  ) {
    const firstPaused = h().checkpoints.arm('promotions.evaluate')
    const firstCall = track(first())
    await reachedBy(firstPaused, firstCall)
    const attemptsWhileHeld = h().countLockAttempts(cartId)
    const secondCall = track(second())
    await h().waitForLockAttempts(cartId, attemptsWhileHeld + 1, secondCall)
    expect(secondCall.isSettled()).toBe(false)
    firstPaused.release()
    return { first: await firstCall.settled, second: await secondCall.settled }
  }

  describe('cart.promotions.remove vs cart.lock on a cart with a gift line', () => {
    it('lock first: the removal answers 409 cart_not_active, and the gift line and its reservation stay', async () => {
      const fixture = await seedCartWithAppliedGift()
      const { cartId } = fixture.cart

      const outcome = await race(cartId, () => runLock(fixture), () => runRemove(fixture))

      const locked = expectFulfilled(outcome.first)
      expect(locked.cart.status).toBe('locked')
      const refusal = expectHttpRejection(outcome.second)
      expect(refusal.status).toBe(409)
      expect(refusal.body).toMatchObject({ code: 'cart_not_active', status: 'locked' })

      const stored = await h().readCart(cartId)
      expect(stored.status).toBe('locked')
      expect(stored.totals).toEqual(locked.cart.totals)
      const giftLines = (await h().readActiveLines(cartId)).filter((line) => line.origin === 'promotion')
      expect(giftLines).toHaveLength(1)
      expect(giftLines[0].deletedAt ?? null).toBeNull()
      expect(await h().countReservations(cartId)).toBe(1)
    })

    it('removal first: the lock prices the cart from the committed removal, without the code or the gift line', async () => {
      const fixture = await seedCartWithAppliedGift()
      const { cartId } = fixture.cart
      const evaluationsBefore = h().evaluations.length

      const outcome = await race(cartId, () => runRemove(fixture), () => runLock(fixture))

      expectFulfilled(outcome.first)
      const locked = expectFulfilled(outcome.second)
      expect(locked.cart.status).toBe('locked')
      const evaluations = h().evaluations.slice(evaluationsBefore)
      expect(evaluations.map((evaluation) => evaluation.codeIds)).toEqual([[], []])

      const activeLines = await h().readActiveLines(cartId)
      expect(activeLines.map((line) => line.origin)).toEqual(['customer'])
      expect(await h().countApplications(cartId)).toBe(0)
      expect(await h().countReservations(cartId)).toBe(0)
      expect((await h().readCart(cartId)).totals).toEqual(locked.cart.totals)
    })
  })

  describe('cart.promotions.apply vs cart.lock', () => {
    it('lock first: the apply answers 409 cart_not_active, writes no application or gift line, and releases the reservation it took', async () => {
      const fixture = await seedCartWithGiftCode()
      const { cartId } = fixture.cart

      const outcome = await race(cartId, () => runLock(fixture), () => runApply(fixture))

      const locked = expectFulfilled(outcome.first)
      const refusal = expectHttpRejection(outcome.second)
      expect(refusal.status).toBe(409)
      expect(refusal.body).toMatchObject({ code: 'cart_not_active', status: 'locked' })

      expect((await h().readActiveLines(cartId)).map((line) => line.origin)).toEqual(['customer'])
      expect(await h().countApplications(cartId)).toBe(0)
      expect(await h().countReservations(cartId)).toBe(0)
      expect((await h().readCart(cartId)).totals).toEqual(locked.cart.totals)
    })

    it('apply first: the lock prices the cart with the committed code and its gift line', async () => {
      const fixture = await seedCartWithGiftCode()
      const { cartId } = fixture.cart
      const evaluationsBefore = h().evaluations.length

      const outcome = await race(cartId, () => runApply(fixture), () => runLock(fixture))

      expectFulfilled(outcome.first)
      const locked = expectFulfilled(outcome.second)
      expect(locked.cart.status).toBe('locked')
      const evaluations = h().evaluations.slice(evaluationsBefore)
      expect(evaluations.map((evaluation) => evaluation.codeIds)).toEqual([
        [fixture.promotion.codeId],
        [fixture.promotion.codeId],
      ])
      expect((await h().readActiveLines(cartId)).map((line) => line.origin)).toEqual(['customer', 'promotion'])
      expect(await h().countReservations(cartId)).toBe(1)
    })
  })

  describe('cart.reprice vs cart.lock', () => {
    it('lock first: the reprice answers 409 cart_not_active and leaves the locked snapshot untouched', async () => {
      const fixture = await seedCartWithGiftCode()
      const { cartId } = fixture.cart

      const outcome = await race(cartId, () => runLock(fixture), () => runReprice(fixture))

      const locked = expectFulfilled(outcome.first)
      const refusal = expectHttpRejection(outcome.second)
      expect(refusal.status).toBe(409)
      expect(refusal.body).toMatchObject({ code: 'cart_not_active', status: 'locked' })
      const stored = await h().readCart(cartId)
      expect(stored.totals).toEqual(locked.cart.totals)
      expect(stored.totalsComputedAt.getTime()).toBe(locked.cart.totalsComputedAt.getTime())
    })

    it('reprice first: the lock runs after the reprice committed and locks the cart', async () => {
      const fixture = await seedCartWithGiftCode()
      const { cartId } = fixture.cart

      const outcome = await race(cartId, () => runReprice(fixture), () => runLock(fixture))

      const repriced = expectFulfilled(outcome.first)
      const locked = expectFulfilled(outcome.second)
      expect(repriced.cart.status).toBe('active')
      expect(locked.cart.status).toBe('locked')
      expect(locked.cart.totalsComputedAt.getTime()).toBeGreaterThanOrEqual(repriced.cart.totalsComputedAt.getTime())
    })
  })

  it('cart_busy: an apply that cannot take the cart lock within 15 seconds writes nothing and releases its reservation', async () => {
    const fixture = await seedCartWithGiftCode()
    const { cartId } = fixture.cart
    const before = await h().readCart(cartId)
    const held = await h().holdCartLock(cartId)

    const outcome = await track(runApply(fixture)).settled
    await held.release()

    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(isCartLineMutationLockTimeoutError(outcome.error)).toBe(true)
    expect(h().countLockAttempts(cartId)).toBeGreaterThan(1)
    expect(await h().countApplications(cartId)).toBe(0)
    expect(await h().countReservations(cartId)).toBe(0)
    expect((await h().readActiveLines(cartId)).map((line) => line.origin)).toEqual(['customer'])
    const after = await h().readCart(cartId)
    expect(after.status).toBe('active')
    expect(after.totals).toEqual(before.totals)
    expect(after.totalsComputedAt.getTime()).toBe(before.totalsComputedAt.getTime())
  }, 40_000)
})
