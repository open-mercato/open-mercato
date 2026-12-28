import { randomUUID } from 'node:crypto'
import { Cart } from '../../data/entities'
import { computeGoodsGrossExact } from '../../lib/approvalGate'
import type { CartLinesAddInput, CartLinesRemoveInput, CartLinesUpdateInput } from '../lines'
import type { CartLockInput, CartLockResult } from '../lock'
import '../lines'
import '../lock'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  reachedBy,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededCart,
  type SeededProduct,
  type Settled,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

/**
 * #9183 scenario 1 and `TC-CART-CONC-09` with the approval gate (spec §9a.3, slice CA6): a
 * buyer's line write racing the checkout `cart.lock` on the same cart, through the real
 * commands with the real customer_groups and currencies registrations. Whichever takes
 * `cart:lines:<cartId>` first commits; the gate in the lock always judges the lines it re-reads
 * under that lock, so a cart is never locked above its threshold without a covering approval.
 *
 * Every seeded line is priced at the base tier: 12.00 gross per unit.
 */
describeWithPostgres('cart.lock vs line writes with the approval gate (real commands, PostgreSQL) — TC-CART-CONC-09', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-lock-vs-line-mutation')
  }, 120_000)

  afterEach(async () => {
    expect(await h().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; cart: SeededCart; products: SeededProduct[] }

  async function seedGatedCart(lines: number, approvalRequiredAbove: string): Promise<Fixture> {
    const scope = h().newTenant()
    const products: SeededProduct[] = []
    for (let index = 0; index < 3; index += 1) products.push(await h().seedPricedProduct(scope))
    const cart = await h().seedBasketCart(scope, products.slice(0, lines))
    const customerId = randomUUID()
    const identity = { customerId, customerIds: [customerId], customerUserId: randomUUID() }
    await h().orm.em.fork().nativeUpdate(Cart, { id: cart.cartId }, identity)
    cart.routeContext = { ...cart.routeContext, ...identity }
    await h().seedGroupTerms(scope, { approvalRequiredAbove, termsCurrencyCode: 'USD', customerIds: [customerId] })
    return { scope, cart, products }
  }

  function run<TInput, TResult>(fixture: Fixture, commandId: string, input: TInput): Promise<TResult> {
    return h().runInContext<TInput, TResult>(commandId, input, h().requestContext(fixture.scope, { customerGroups: true }))
  }

  const base = (fixture: Fixture) => ({ ...fixture.scope, cartId: fixture.cart.cartId, routeContext: fixture.cart.routeContext })
  const checkoutSessionId = (fixture: Fixture) => `session-${fixture.cart.cartId}`

  const runLock = (fixture: Fixture) =>
    run<CartLockInput, CartLockResult>(fixture, 'cart.lock', { ...base(fixture), checkoutSessionId: checkoutSessionId(fixture) })
  const runAdd = (fixture: Fixture, product: SeededProduct) =>
    run<CartLinesAddInput, unknown>(fixture, 'cart.lines.add', { ...base(fixture), productId: product.productId, quantity: '1' })
  const runUpdate = (fixture: Fixture, lineId: string, quantity: string) =>
    run<CartLinesUpdateInput, unknown>(fixture, 'cart.lines.update', { ...base(fixture), lineId, quantity })
  const runRemove = (fixture: Fixture, lineId: string) =>
    run<CartLinesRemoveInput, unknown>(fixture, 'cart.lines.remove', { ...base(fixture), lineId })

  /**
   * Pauses `first` inside its locked transaction, starts `second`, waits until `second` has
   * been refused the cart lock at least once, then lets `first` commit.
   */
  async function race<TFirst, TSecond>(cartId: string, first: () => Promise<TFirst>, second: () => Promise<TSecond>) {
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

  function expectRefusedBecauseLocked(outcome: Settled<unknown>, fixture: Fixture): void {
    const refusal = expectHttpRejection(outcome)
    if (refusal.status === 423) {
      expect(refusal.body).toMatchObject({ code: 'cart_locked', checkoutSessionId: checkoutSessionId(fixture) })
      return
    }
    expect(refusal).toEqual({ status: 409, body: expect.objectContaining({ code: 'cart_not_active', status: 'locked' }) })
  }

  async function readGross(fixture: Fixture): Promise<{ cart: Cart; gross: string }> {
    const cart = await h().readCart(fixture.cart.cartId)
    return { cart, gross: computeGoodsGrossExact(cart.totals) }
  }

  it('add first: the add crosses the threshold, and the lock that waited for it is refused', async () => {
    const fixture = await seedGatedCart(1, '20.00')

    const outcome = await race(fixture.cart.cartId, () => runAdd(fixture, fixture.products[1]), () => runLock(fixture))

    expectFulfilled(outcome.first)
    expect(expectHttpRejection(outcome.second)).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'cart_requires_approval', approval: null, amountGross: '24' }),
    })
    const { cart, gross } = await readGross(fixture)
    expect(cart.status).toBe('active')
    expect(cart.requiresApproval).toBe(true)
    expect(gross).toBe('24')
    expect(cart.checkoutSessionId ?? null).toBeNull()
  })

  it('lock first: the cart locks under the threshold, and the add that waited is refused without a line', async () => {
    const fixture = await seedGatedCart(1, '20.00')

    const outcome = await race(fixture.cart.cartId, () => runLock(fixture), () => runAdd(fixture, fixture.products[1]))

    expect(expectFulfilled(outcome.first).cart.status).toBe('locked')
    expectRefusedBecauseLocked(outcome.second, fixture)
    const { cart, gross } = await readGross(fixture)
    expect(cart.status).toBe('locked')
    expect(cart.requiresApproval).toBe(false)
    expect(gross).toBe('12')
    expect(await h().readActiveLines(fixture.cart.cartId)).toHaveLength(1)
  })

  it('update first: a quantity raised past the approved amount refuses the lock that waited', async () => {
    const fixture = await seedGatedCart(2, '20.00')
    const approvalId = await h().seedApproval(fixture.scope, {
      cartId: fixture.cart.cartId,
      status: 'approved',
      amount: '24.00',
      currencyCode: 'USD',
    })
    await h().setCartApprovalId(fixture.cart.cartId, approvalId)

    const outcome = await race(
      fixture.cart.cartId,
      () => runUpdate(fixture, fixture.cart.lineIds[0], '2'),
      () => runLock(fixture),
    )

    expectFulfilled(outcome.first)
    expect(expectHttpRejection(outcome.second).body).toMatchObject({
      code: 'cart_requires_approval',
      approval: { id: approvalId, status: 'approved', amountGross: '24' },
      amountGross: '36',
    })
    expect((await h().readCart(fixture.cart.cartId)).status).toBe('active')
  })

  it('remove first: the cart falls under the threshold, and the lock that waited locks it', async () => {
    const fixture = await seedGatedCart(2, '20.00')

    const outcome = await race(fixture.cart.cartId, () => runRemove(fixture, fixture.cart.lineIds[1]), () => runLock(fixture))

    expectFulfilled(outcome.first)
    expect(expectFulfilled(outcome.second).cart.status).toBe('locked')
    const { cart, gross } = await readGross(fixture)
    expect(cart.requiresApproval).toBe(false)
    expect(gross).toBe('12')
  })

  it('run together without checkpoints, a cart is never locked above its threshold without an approval', async () => {
    for (let round = 0; round < 5; round += 1) {
      const fixture = await seedGatedCart(1, '20.00')

      const [add, lock] = await Promise.all([
        track(runAdd(fixture, fixture.products[1])).settled,
        track(runLock(fixture)).settled,
      ])

      const { cart, gross } = await readGross(fixture)
      if (lock.ok) {
        expect(cart.status).toBe('locked')
        expect(cart.requiresApproval).toBe(false)
        expect(gross).toBe('12')
        expectRefusedBecauseLocked(add, fixture)
      } else {
        expectFulfilled(add)
        expect(expectHttpRejection(lock).body).toMatchObject({ code: 'cart_requires_approval', amountGross: '24' })
        expect(cart.status).toBe('active')
        expect(cart.requiresApproval).toBe(true)
      }
    }
  })
})
