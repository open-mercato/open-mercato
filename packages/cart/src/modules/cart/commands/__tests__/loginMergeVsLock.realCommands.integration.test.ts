const mockSession: { customerUserId: string | null } = { customerUserId: null }

jest.mock('../../lib/customerSession', () => {
  const actual = jest.requireActual('../../lib/customerSession')
  return { ...actual, resolveCustomerSessionUserId: async () => mockSession.customerUserId }
})

import { randomUUID } from 'node:crypto'
import { Cart, CartMergeLog } from '../../data/entities'
import { computeGoodsGrossExact } from '../../lib/approvalGate'
import { hashCartToken } from '../../lib/token'
import type { CartLockInput, CartLockResult } from '../lock'
import type { CartMergeInput, CartMergeResult } from '../merge'
import '../lock'
import '../merge'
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

/**
 * The login-merge sibling of #9183 scenario 2 with the approval gate (spec §7.3, §9a.3, slice
 * CA6): a guest cart merged into the buyer's basket racing the checkout `cart.lock` on that
 * basket, through the real commands with the real customer_groups and currencies
 * registrations. The merge takes `cart:lines` for both carts and re-prices in the same
 * transaction; the lock re-reads the lines under the same key, so an approval that covered
 * the basket before the merge never locks the merged basket.
 *
 * The harness context carries no HTTP request; the customer session lookup is replaced by the
 * buyer of the basket, as the storefront route would have resolved it.
 *
 * Buyer basket: 1 x 12.00 gross over a 10.00 threshold, approved at 12.00. The guest cart adds
 * one more of the same product, which the merge sums into the basket (24.00).
 */
describeWithPostgres('cart.merge (login) vs cart.lock with the approval gate (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-login-merge-vs-lock')
  }, 120_000)

  afterEach(async () => {
    mockSession.customerUserId = null
    expect(await h().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; target: SeededCart; guest: SeededCart; guestToken: string; approvalId: string }

  async function seedBuyerAndGuestCarts(): Promise<Fixture> {
    const scope = h().newTenant()
    const product = await h().seedPricedProduct(scope)
    const target = await h().seedBasketCart(scope, [product])
    const customerId = randomUUID()
    const identity = { customerId, customerIds: [customerId], customerUserId: randomUUID() }
    await h().orm.em.fork().nativeUpdate(Cart, { id: target.cartId }, identity)
    target.routeContext = { ...target.routeContext, ...identity }
    mockSession.customerUserId = identity.customerUserId

    const guest = await h().seedBasketCart(scope, [product])
    const guestToken = `guest-${randomUUID()}`
    await h().orm.em.fork().nativeUpdate(
      Cart,
      { id: guest.cartId },
      { storeId: target.routeContext.storeId, tokenHash: hashCartToken(guestToken) },
    )

    await h().seedGroupTerms(scope, { approvalRequiredAbove: '10.00', termsCurrencyCode: 'USD', customerIds: [customerId] })
    const approvalId = await h().seedApproval(scope, {
      cartId: target.cartId,
      status: 'approved',
      amount: '12.00',
      currencyCode: 'USD',
      customerId,
    })
    await h().setCartApprovalId(target.cartId, approvalId)
    return { scope, target, guest, guestToken, approvalId }
  }

  function run<TInput, TResult>(fixture: Fixture, commandId: string, input: TInput): Promise<TResult> {
    return h().runInContext<TInput, TResult>(commandId, input, h().requestContext(fixture.scope, { customerGroups: true }))
  }

  const checkoutSessionId = (fixture: Fixture) => `session-${fixture.target.cartId}`

  const runLock = (fixture: Fixture) =>
    run<CartLockInput, CartLockResult>(fixture, 'cart.lock', {
      cartId: fixture.target.cartId,
      ...fixture.scope,
      checkoutSessionId: checkoutSessionId(fixture),
      routeContext: fixture.target.routeContext,
    })

  const runMerge = async (fixture: Fixture) =>
    run<CartMergeInput, CartMergeResult>(fixture, 'cart.merge', {
      targetCartId: fixture.target.cartId,
      ...fixture.scope,
      sourceToken: fixture.guestToken,
      targetTokenHash: (await h().readCart(fixture.target.cartId)).tokenHash,
      routeContext: fixture.target.routeContext,
    })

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

  async function countMergeLogs(cartId: string): Promise<number> {
    return h().orm.em.fork().count(CartMergeLog, { $or: [{ targetCartId: cartId }, { sourceCartId: cartId }] })
  }

  it('lock first: the approved basket locks, and the merge that waited is refused with nothing merged', async () => {
    const fixture = await seedBuyerAndGuestCarts()

    const outcome = await race(fixture.target.cartId, () => runLock(fixture), () => runMerge(fixture))

    expect(expectFulfilled(outcome.first).cart.status).toBe('locked')
    const refusal = expectHttpRejection(outcome.second)
    expect(refusal.status).toBe(423)
    expect(refusal.body).toMatchObject({ code: 'cart_locked', checkoutSessionId: checkoutSessionId(fixture) })

    const target = await h().readCart(fixture.target.cartId)
    expect(target.status).toBe('locked')
    expect(computeGoodsGrossExact(target.totals)).toBe('12')
    expect((await h().readActiveLines(fixture.target.cartId)).map((line) => Number(line.quantity))).toEqual([1])
    const guest = await h().readCart(fixture.guest.cartId)
    expect(guest.status).toBe('active')
    expect(guest.mergedIntoCartId ?? null).toBeNull()
    expect(await countMergeLogs(fixture.target.cartId)).toBe(0)
  })

  it('merge first: the merged basket exceeds its approval, and the lock that waited is refused', async () => {
    const fixture = await seedBuyerAndGuestCarts()

    const outcome = await race(fixture.target.cartId, () => runMerge(fixture), () => runLock(fixture))

    expect(expectFulfilled(outcome.first).mergeSummary.counts).toMatchObject({ summed: 1 })
    expect(expectHttpRejection(outcome.second)).toEqual({
      status: 409,
      body: expect.objectContaining({
        code: 'cart_requires_approval',
        approval: { id: fixture.approvalId, status: 'approved', amountGross: '12', currencyCode: 'USD' },
        amountGross: '24',
      }),
    })
    const target = await h().readCart(fixture.target.cartId)
    expect(target.status).toBe('active')
    expect(target.requiresApproval).toBe(true)
    expect(computeGoodsGrossExact(target.totals)).toBe('24')
    expect((await h().readCart(fixture.guest.cartId)).status).toBe('merged')
  })
})
