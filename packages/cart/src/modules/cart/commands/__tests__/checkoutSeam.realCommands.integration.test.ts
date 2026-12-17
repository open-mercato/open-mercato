import type { EntityManager } from '@mikro-orm/postgresql'
import { CartServiceImpl } from '../../lib/cartService'
import type { CartServiceContainer } from '../../lib/cartService'
import { releaseStaleCartLocks } from '../../lib/sweepers'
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

/**
 * Cart spec §9.1 attempt fence (rev 10.2 — D-R5-CA14), slice CA3, on real PostgreSQL with the
 * real `cart.lock`, `cart.unlock` and `cart.markConverted` commands and the real sweep.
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
})
