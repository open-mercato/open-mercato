jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitCartEvent: jest.fn((...args: unknown[]) => actual.emitCartEvent(...args)) }
})

import type { EntityManager } from '@mikro-orm/postgresql'
import { emitCartEvent } from '../../events'
import { releaseStaleCartLocks } from '../../lib/sweepers'
import type { CartLockInput, CartLockResult } from '../lock'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  reachedBy,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededCart,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip
const emitCartEventMock = emitCartEvent as jest.MockedFunction<typeof emitCartEvent>

/**
 * Spec §9.1 and §12 (rev 10.1 — D-R5-CA11; rev 10 — #9691), slice CA1: the lock contract on
 * real PostgreSQL with the real `cart.lock` command and the real `release-stale-locks` sweep.
 *
 * - `TC-CART-LOCK-09`: a sweep and `lock({ extendOnly: true })` at the expiry instant
 *   serialize on `cart:lines:<cartId>`. Either the extend wins and the sweep, re-reading the
 *   expiry under the cart lock, skips the row; or the sweep wins and the extend answers
 *   `409 cart_lock_lost`. Never both.
 * - `TC-CART-LOCK-12`: two sessions racing a fresh lock on one priced cart leave exactly one
 *   holder; after the committed expiry the sweeper releases once and emits one
 *   `cart.lock.timed_out`.
 *
 * The sweep runs with an explicit `now` one millisecond past the stored expiry, so it selects
 * a row the extend still sees as live on the wall clock: that is the expiry instant.
 */
describeWithPostgres('TC-CART-LOCK-09 / TC-CART-LOCK-12 lock contract (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-lock-contract')
  }, 120_000)

  beforeEach(() => {
    emitCartEventMock.mockClear()
  })

  afterEach(async () => {
    const unreached = await h().releaseAll()
    expect(unreached).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; cart: SeededCart }

  async function seedPricedCart(): Promise<Fixture> {
    const scope = h().newTenant()
    const product = await h().seedPricedProduct(scope)
    const cart = await h().seedBasketCart(scope, [product])
    return { scope, cart }
  }

  const sessionOf = (fixture: Fixture, label: string) => `session-${label}-${fixture.cart.cartId}`

  function runLock(fixture: Fixture, checkoutSessionId: string, input: Partial<CartLockInput> = {}) {
    return h().run<CartLockInput, CartLockResult>(
      'cart.lock',
      { cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId, routeContext: fixture.cart.routeContext, ...input },
      fixture.scope,
    )
  }

  const runExtendOnly = (fixture: Fixture, checkoutSessionId: string) =>
    runLock(fixture, checkoutSessionId, { extendOnly: true, lockTtlMs: 120_000 })

  async function lockedFixture(): Promise<Fixture & { session: string; expiry: Date }> {
    const fixture = await seedPricedCart()
    const session = sessionOf(fixture, 'a')
    await runLock(fixture, session, { lockTtlMs: 60_000 })
    const row = await h().readCart(fixture.cart.cartId)
    expect(row.status).toBe('locked')
    return { ...fixture, session, expiry: row.lockExpiresAt as Date }
  }

  function sweepEm(): EntityManager {
    return h().orm.em.fork() as EntityManager
  }

  function sweepAt(fixture: Fixture, now: Date, em: EntityManager = sweepEm()) {
    return releaseStaleCartLocks(em, { tenantId: fixture.scope.tenantId }, now)
  }

  const justPast = (expiry: Date) => new Date(expiry.getTime() + 1)

  function eventsFor(eventId: string, cartId: string): unknown[][] {
    return emitCartEventMock.mock.calls.filter(
      ([id, payload]) => id === eventId && (payload as { cartId?: string }).cartId === cartId,
    )
  }

  /** Pauses the sweep after it selected its candidates, at its first cart-lock attempt. */
  function sweepPausedAtCartLock(em: EntityManager) {
    let signalReached: () => void = () => undefined
    let release: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      signalReached = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const original = em.execute.bind(em)
    let paused = false
    jest.spyOn(em, 'execute').mockImplementation((async (...args: Parameters<EntityManager['execute']>) => {
      if (!paused && String(args[0]).includes('pg_try_advisory_xact_lock')) {
        paused = true
        signalReached()
        await released
      }
      return original(...args)
    }) as EntityManager['execute'])
    return { reached, release }
  }

  describe('TC-CART-LOCK-09 sweep vs extendOnly at the expiry instant', () => {
    it('extend wins: the sweep selected the row, re-reads the renewed expiry under the cart lock and skips it', async () => {
      const fixture = await lockedFixture()
      const em = sweepEm()
      const gate = sweepPausedAtCartLock(em)

      const sweep = track(sweepAt(fixture, justPast(fixture.expiry), em))
      await Promise.race([gate.reached, sweep.settled])
      expect(sweep.isSettled()).toBe(false)

      const extended = await runExtendOnly(fixture, fixture.session)
      expect(extended.extended).toBe(true)
      gate.release()

      expect(expectFulfilled(await sweep.settled)).toEqual({ transitioned: 0 })
      const row = await h().readCart(fixture.cart.cartId)
      expect(row.status).toBe('locked')
      expect(row.checkoutSessionId).toBe(fixture.session)
      expect((row.lockExpiresAt as Date).getTime()).toBeGreaterThan(fixture.expiry.getTime())
      expect(eventsFor('cart.lock.extended', fixture.cart.cartId)).toHaveLength(1)
      expect(eventsFor('cart.lock.timed_out', fixture.cart.cartId)).toHaveLength(0)
    })

    it('sweep wins: the extend that follows answers 409 cart_lock_lost and changes nothing', async () => {
      const fixture = await lockedFixture()

      expect(await sweepAt(fixture, justPast(fixture.expiry))).toEqual({ transitioned: 1 })
      const swept = await h().readCart(fixture.cart.cartId)
      expect(swept.status).toBe('active')

      const refusal = expectHttpRejection(await track(runExtendOnly(fixture, fixture.session)).settled)
      expect(refusal.status).toBe(409)
      expect(refusal.body).toMatchObject({ code: 'cart_lock_lost' })

      const row = await h().readCart(fixture.cart.cartId)
      expect(row.status).toBe('active')
      expect(row.checkoutSessionId).toBeNull()
      expect(row.lockExpiresAt).toBeNull()
      expect(row.lockPurpose).toBeNull()
      expect(row.updatedAt.getTime()).toBe(swept.updatedAt.getTime())
      expect(eventsFor('cart.lock.timed_out', fixture.cart.cartId)).toHaveLength(1)
      expect(eventsFor('cart.lock.extended', fixture.cart.cartId)).toHaveLength(0)
    })

    it('run together, exactly one of the extend and the sweep takes effect on every cart', async () => {
      const fixtures = await Promise.all(Array.from({ length: 6 }, () => lockedFixture()))

      for (const fixture of fixtures) {
        const [extend, sweep] = await Promise.all([
          track(runExtendOnly(fixture, fixture.session)).settled,
          track(sweepAt(fixture, justPast(fixture.expiry))).settled,
        ])
        const released = expectFulfilled(sweep).transitioned === 1
        const row = await h().readCart(fixture.cart.cartId)
        if (released) {
          expect(expectHttpRejection(extend).body).toMatchObject({ code: 'cart_lock_lost' })
          expect(row.status).toBe('active')
        } else {
          expect(expectFulfilled(extend).extended).toBe(true)
          expect(row.status).toBe('locked')
          expect((row.lockExpiresAt as Date).getTime()).toBeGreaterThan(fixture.expiry.getTime())
        }
        expect(eventsFor('cart.lock.timed_out', fixture.cart.cartId)).toHaveLength(released ? 1 : 0)
        expect(eventsFor('cart.lock.extended', fixture.cart.cartId)).toHaveLength(released ? 0 : 1)
      }
    })
  })

  describe('TC-CART-LOCK-12 two sessions and the sweeper', () => {
    it('two sessions racing a fresh lock leave exactly one holder; the other is refused with 423 cart_locked', async () => {
      const fixture = await seedPricedCart()
      const first = sessionOf(fixture, 'first')
      const second = sessionOf(fixture, 'second')

      const firstPaused = h().checkpoints.arm('promotions.evaluate')
      const firstCall = track(runLock(fixture, first))
      await reachedBy(firstPaused, firstCall)
      const attemptsWhileHeld = h().countLockAttempts(fixture.cart.cartId)
      const secondCall = track(runLock(fixture, second))
      await h().waitForLockAttempts(fixture.cart.cartId, attemptsWhileHeld + 1, secondCall)
      expect(secondCall.isSettled()).toBe(false)
      firstPaused.release()

      expect(expectFulfilled(await firstCall.settled).extended).toBe(false)
      const refusal = expectHttpRejection(await secondCall.settled)
      expect(refusal.status).toBe(423)
      expect(refusal.body).toMatchObject({ code: 'cart_locked' })

      const row = await h().readCart(fixture.cart.cartId)
      expect(row.status).toBe('locked')
      expect(row.checkoutSessionId).toBe(first)
      expect(row.lockPurpose).toBe('order')
      expect(eventsFor('cart.lock.acquired', fixture.cart.cartId)).toHaveLength(1)
    })

    it('the sweeper cannot clear a renewed expiry, and after the committed expiry releases once with one cart.lock.timed_out', async () => {
      const fixture = await lockedFixture()

      const renewed = await runExtendOnly(fixture, fixture.session)
      expect(renewed.extended).toBe(true)
      expect(await sweepAt(fixture, justPast(fixture.expiry))).toEqual({ transitioned: 0 })
      const live = await h().readCart(fixture.cart.cartId)
      expect(live.status).toBe('locked')

      const pastRenewal = justPast(live.lockExpiresAt as Date)
      expect(await sweepAt(fixture, pastRenewal)).toEqual({ transitioned: 1 })
      expect(await sweepAt(fixture, pastRenewal)).toEqual({ transitioned: 0 })

      const row = await h().readCart(fixture.cart.cartId)
      expect(row.status).toBe('active')
      expect(row.checkoutSessionId).toBeNull()
      expect(row.lockPurpose).toBeNull()
      const timedOut = eventsFor('cart.lock.timed_out', fixture.cart.cartId)
      expect(timedOut).toHaveLength(1)
      expect(timedOut[0][1]).toEqual({
        cartId: fixture.cart.cartId,
        tenantId: fixture.scope.tenantId,
        organizationId: fixture.scope.organizationId,
        checkoutSessionId: fixture.session,
      })
    })

    it('a sweep skips a cart whose lock another transaction holds, and releases it on the next tick', async () => {
      const fixture = await lockedFixture()
      const held = await h().holdCartLock(fixture.cart.cartId)

      expect(await sweepAt(fixture, justPast(fixture.expiry))).toEqual({ transitioned: 0 })
      expect((await h().readCart(fixture.cart.cartId)).status).toBe('locked')

      await held.release()
      expect(await sweepAt(fixture, justPast(fixture.expiry))).toEqual({ transitioned: 1 })
      expect(eventsFor('cart.lock.timed_out', fixture.cart.cartId)).toHaveLength(1)
    })
  })
})
