let mockSessionCustomerUserId: string | null = null

jest.mock('../../lib/customerSession', () => {
  const actual = jest.requireActual('../../lib/customerSession')
  return { ...actual, resolveCustomerSessionUserId: jest.fn(async () => mockSessionCustomerUserId) }
})

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitCartEvent: jest.fn((...args: unknown[]) => actual.emitCartEvent(...args)) }
})

import { randomUUID } from 'node:crypto'
import { createContainer } from 'awilix'
import { PromotionCodeService } from '@open-mercato/promotions/modules/promotions/lib/code-service'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Cart } from '../../data/entities'
import { emitCartEvent } from '../../events'
import type { CartApprovalService } from '../../lib/approvalGate'
import { createCartApprovalDecidedHandler } from '../../lib/approvalDecidedSubscriber'
import { sweepAbandonedCarts, sweepExpiredCarts } from '../../lib/sweepers'
import type { CartCodeServiceLike } from '../../lib/sweepers'
import { hashCartToken } from '../../lib/token'
import type { CartRepriceInput } from '../cart'
import type { CartRequestApprovalInput, CartRequestApprovalResult } from '../approval'
import type { CartLockInput, CartLockResult, CartMarkConvertedInput, CartMarkConvertedResult } from '../lock'
import type { CartMergeInput, CartMergeResult } from '../merge'
import type { CartPromotionsApplyInput } from '../promotions'
import '../approval'
import '../cart'
import '../lock'
import '../merge'
import '../promotions'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type SeededBuyer,
  type SeededCart,
  type SeededProduct,
  type Settled,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip
const emitCartEventMock = emitCartEvent as jest.MockedFunction<typeof emitCartEvent>

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/**
 * Spec §9a.4, §9a.5, §10 (slice CA7) on real PostgreSQL, with the real `cart.approval.request`,
 * `cart.lock`, `cart.merge` and `cart.markConverted` commands, the real sweeps and customer
 * groups' real approval service (`customerGroups: true`). The buyer is judged by customer groups
 * from `customer_entities` / `customer_users` (minimal harness tables). Every seeded line is
 * 12.00 gross; two lines are 24.00 against a 20.00 threshold.
 */
describeWithPostgres('cart request approval (real commands, PostgreSQL) — TC-CART-APR-03/07/08/12/13', () => {
  let harness: CartRaceHarness | undefined
  let codeService: CartCodeServiceLike

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-request-approval')
    codeService = new PromotionCodeService(createContainer())
  }, 120_000)

  beforeEach(() => {
    emitCartEventMock.mockClear()
    mockSessionCustomerUserId = null
  })

  afterEach(async () => {
    expect(await h().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Fixture = { scope: TenantScope; cart: SeededCart; products: SeededProduct[]; buyer: SeededBuyer }
  const currencyTenants = new Set<string>()

  function gated(scope: TenantScope) {
    return h().requestContext(scope, { customerGroups: true })
  }

  function runGated<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope) {
    return h().runInContext<TInput, TResult>(commandId, input, gated(scope))
  }

  function approvalService(scope: TenantScope): CartApprovalService {
    return gated(scope).container.resolve<CartApprovalService>('customerPurchaseApprovalService')
  }

  async function reprice(fixture: Pick<Fixture, 'scope' | 'cart'>) {
    await runGated<CartRepriceInput, unknown>(
      'cart.reprice',
      { cartId: fixture.cart.cartId, ...fixture.scope, trigger: 'stale_snapshot', routeContext: fixture.cart.routeContext },
      fixture.scope,
    )
  }

  async function seedFixture(options: { kind?: 'company' | 'person'; threshold?: string; scope?: TenantScope; buyer?: SeededBuyer } = {}): Promise<Fixture> {
    const scope = options.scope ?? h().newTenant()
    if (!currencyTenants.has(scope.tenantId)) {
      currencyTenants.add(scope.tenantId)
      await h().seedBaseCurrency(scope, 'USD')
    }
    const products = [await h().seedPricedProduct(scope), await h().seedPricedProduct(scope)]
    const cart = await h().seedBasketCart(scope, products)
    const buyer = options.buyer ?? (await h().seedBuyer(scope, options.kind ?? 'company'))
    await h().identifyCart(cart, buyer)
    if (!options.buyer) {
      await h().seedGroupTerms(scope, {
        approvalRequiredAbove: options.threshold ?? '20.00',
        termsCurrencyCode: 'USD',
        customerIds: buyer.customerIds,
        approvalPolicy: 'merchant',
      })
    }
    await reprice({ scope, cart })
    return { scope, cart, products, buyer }
  }

  function requestInput(fixture: Fixture): CartRequestApprovalInput {
    return { cartId: fixture.cart.cartId, ...fixture.scope, routeContext: fixture.cart.routeContext }
  }

  function request(fixture: Fixture): Promise<Settled<CartRequestApprovalResult>> {
    return track(runGated<CartRequestApprovalInput, CartRequestApprovalResult>('cart.approval.request', requestInput(fixture), fixture.scope)).settled
  }

  function lock(fixture: Fixture, extra: Partial<CartLockInput> = {}): Promise<Settled<CartLockResult>> {
    return track(
      runGated<CartLockInput, CartLockResult>(
        'cart.lock',
        {
          cartId: fixture.cart.cartId,
          ...fixture.scope,
          checkoutSessionId: `session-${fixture.cart.cartId}`,
          routeContext: fixture.cart.routeContext,
          ...extra,
        },
        fixture.scope,
      ),
    ).settled
  }

  async function decide(fixture: Fixture, approvalId: string, decision: 'approved' | 'rejected' = 'approved') {
    const service = gated(fixture.scope).container.resolve<{
      decideApproval(input: { scope: TenantScope; approvalId: string; decision: string; actor: { actorType: 'staff_user'; actorId: string } }): Promise<unknown>
    }>('customerPurchaseApprovalService')
    await service.decideApproval({ scope: fixture.scope, approvalId, decision, actor: { actorType: 'staff_user', actorId: randomUUID() } })
  }

  async function deliverDecision(fixture: Fixture, approvalId: string, ctxScope: TenantScope = fixture.scope) {
    const handler = createCartApprovalDecidedHandler('cart:approval-approved')
    await handler(
      { approvalId, subjectType: 'cart', subjectId: fixture.cart.cartId, tenantId: fixture.scope.tenantId, organizationId: fixture.scope.organizationId },
      { resolve: <T,>(name: string) => (name === 'em' ? (h().orm.em as unknown as T) : (undefined as T)), ...ctxScope },
    )
  }

  function requestedEvents(cartId: string) {
    return emitCartEventMock.mock.calls.filter(([id, payload]) => id === 'cart.approval.requested' && (payload as { cartId?: string }).cartId === cartId)
  }

  async function pendingApprovals(cartId: string) {
    return (await h().listApprovals(cartId)).filter((row) => row.status === 'pending')
  }

  it('TC-CART-APR-03: requests once, repeats idempotently, and the lock passes once the approval is decided', async () => {
    const fixture = await seedFixture()

    const first = expectFulfilled(await request(fixture))
    expect(first.created).toBe(true)
    const stored = await h().readCart(fixture.cart.cartId)
    expect(stored.approvalId).toBe(first.approvalId)
    expect(stored.awaitingApprovalSince).toBeInstanceOf(Date)
    const approval = await h().readApproval(first.approvalId)
    expect(approval).toMatchObject({ status: 'pending', subjectType: 'cart', subjectId: fixture.cart.cartId, customerId: fixture.buyer.customerId })
    expect(approval?.requestedByActorId).toBe(fixture.buyer.customerUserId)
    expect(approval?.amountGross.amount).toBe('24')

    const repeat = expectFulfilled(await request(fixture))
    expect(repeat).toMatchObject({ approvalId: first.approvalId, created: false })
    expect(requestedEvents(fixture.cart.cartId)).toHaveLength(1)
    expect(await h().listApprovals(fixture.cart.cartId)).toHaveLength(1)

    expect(expectHttpRejection(await lock(fixture)).body).toMatchObject({ code: 'cart_requires_approval', approval: { status: 'pending' } })

    await decide(fixture, first.approvalId)
    expect(expectFulfilled(await lock(fixture)).cart.status).toBe('locked')
  })

  it('a person buyer answers 409 approval_requires_company_buyer and leaves no approval (RL-65)', async () => {
    const fixture = await seedFixture({ kind: 'person' })

    const refusal = expectHttpRejection(await request(fixture))

    expect(refusal).toEqual({ status: 409, body: expect.objectContaining({ code: 'approval_requires_company_buyer' }) })
    expect(await h().listApprovals(fixture.cart.cartId)).toEqual([])
    const stored = await h().readCart(fixture.cart.cartId)
    expect(stored.approvalId ?? null).toBeNull()
    expect(stored.awaitingApprovalSince ?? null).toBeNull()
    expect(await approvalService(fixture.scope).checkRequestEligibility?.({
      scope: fixture.scope,
      buyer: { customerIds: fixture.buyer.customerIds },
      requestedBy: { actorType: 'customer_user', actorId: fixture.buyer.customerUserId },
    })).toEqual({ eligible: false, reason: 'company_required' })
  })

  it('two concurrent requests write one approval and one event', async () => {
    const fixture = await seedFixture()

    const [left, right] = await Promise.all([request(fixture), request(fixture)])

    const ids = [expectFulfilled(left).approvalId, expectFulfilled(right).approvalId]
    expect(ids[0]).toBe(ids[1])
    expect(await h().listApprovals(fixture.cart.cartId)).toHaveLength(1)
    expect(requestedEvents(fixture.cart.cartId)).toHaveLength(1)
    expect((await h().readCart(fixture.cart.cartId)).approvalId).toBe(ids[0])
  })

  it('a request racing a quote lock serializes: either both pass in order, or the request answers 423 and leaves nothing pending', async () => {
    const fixture = await seedFixture()

    const [requested, locked] = await Promise.all([request(fixture), lock(fixture, { purpose: 'quote' })])

    expect(expectFulfilled(locked).cart.status).toBe('locked')
    const stored = await h().readCart(fixture.cart.cartId)
    if (requested.ok) {
      expect(stored.approvalId).toBe(requested.value.approvalId)
      expect(await pendingApprovals(fixture.cart.cartId)).toHaveLength(1)
    } else {
      expect(expectHttpRejection(requested).status).toBe(423)
      expect(await pendingApprovals(fixture.cart.cartId)).toEqual([])
      expect(stored.awaitingApprovalSince ?? null).toBeNull()
    }
  })

  async function seedMergeSource(target: Fixture): Promise<{ source: Fixture; mergeInput: () => Promise<CartMergeInput> }> {
    const sourceCart = await h().seedBasketCart(target.scope, target.products)
    const sourceToken = `source-${randomUUID()}`
    await h().orm.em.fork().nativeUpdate(
      Cart,
      { id: sourceCart.cartId },
      { storeId: target.cart.routeContext.storeId, tokenHash: hashCartToken(sourceToken) },
    )
    sourceCart.routeContext = { ...sourceCart.routeContext, storeId: target.cart.routeContext.storeId }
    await h().identifyCart(sourceCart, target.buyer)
    mockSessionCustomerUserId = target.buyer.customerUserId
    const source: Fixture = { ...target, cart: sourceCart }
    await reprice(source)
    return {
      source,
      mergeInput: async () => ({
        targetCartId: target.cart.cartId,
        ...target.scope,
        sourceToken,
        targetTokenHash: (await h().readCart(target.cart.cartId)).tokenHash,
        routeContext: target.cart.routeContext,
      }),
    }
  }

  function merge(fixture: Fixture, input: CartMergeInput) {
    return track(runGated<CartMergeInput, CartMergeResult>('cart.merge', input, fixture.scope)).settled
  }

  it('TC-CART-APR-08: a merge withdraws the absorbed source approval after commit (cart_merged)', async () => {
    const target = await seedFixture()
    const { source, mergeInput } = await seedMergeSource(target)
    const requested = expectFulfilled(await request(source))

    expectFulfilled(await merge(target, await mergeInput()))

    expect((await h().readCart(source.cart.cartId)).status).toBe('merged')
    expect(await h().readApproval(requested.approvalId)).toMatchObject({ status: 'withdrawn', withdrawnReason: 'cart_merged' })
    expect((await h().readCart(source.cart.cartId)).awaitingApprovalSince ?? null).toBeNull()
  })

  it('a request racing a login merge of the same basket as source never leaves a pending approval on the merged cart', async () => {
    const target = await seedFixture()
    const { source, mergeInput } = await seedMergeSource(target)
    const input = await mergeInput()

    const [requested, merged] = await Promise.all([request(source), merge(target, input)])

    expectFulfilled(merged)
    expect((await h().readCart(source.cart.cartId)).status).toBe('merged')
    if (!requested.ok) expect(expectHttpRejection(requested).status).toBe(409)
    expect(await pendingApprovals(source.cart.cartId)).toEqual([])
  })

  it('TC-CART-APR-08: expiry withdraws the pending approval (cart_expired) and clears the flag', async () => {
    const fixture = await seedFixture()
    const requested = expectFulfilled(await request(fixture))
    await h().orm.em.fork().nativeUpdate(Cart, { id: fixture.cart.cartId }, { expiresAt: new Date(Date.now() - 1_000) })

    const result = await sweepExpiredCarts(h().orm.em.fork(), { tenantId: fixture.scope.tenantId }, new Date(), {
      approvalService: approvalService(fixture.scope),
    })

    expect(result.transitioned).toBe(1)
    expect(await h().readApproval(requested.approvalId)).toMatchObject({ status: 'withdrawn', withdrawnReason: 'cart_expired' })
    expect(await h().readCart(fixture.cart.cartId)).toMatchObject({ status: 'expired', awaitingApprovalSince: null })
  })

  it('TC-CART-APR-13: markConverted({ salesQuoteId }) withdraws the pending approval with cart_converted_as_quote', async () => {
    const fixture = await seedFixture()
    const requested = expectFulfilled(await request(fixture))
    expectFulfilled(await lock(fixture, { purpose: 'quote' }))

    expectFulfilled(
      await track(
        runGated<CartMarkConvertedInput, CartMarkConvertedResult>(
          'cart.markConverted',
          { cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId: `session-${fixture.cart.cartId}`, salesQuoteId: randomUUID() },
          fixture.scope,
        ),
      ).settled,
    )

    expect(await h().readApproval(requested.approvalId)).toMatchObject({ status: 'withdrawn', withdrawnReason: 'cart_converted_as_quote' })
    expect(await h().readCart(fixture.cart.cartId)).toMatchObject({ status: 'converted', awaitingApprovalSince: null })
  })

  it('TC-CART-APR-07: the decision subscriber clears awaiting_approval_since and keeps approval_id', async () => {
    const fixture = await seedFixture()
    const requested = expectFulfilled(await request(fixture))
    await decide(fixture, requested.approvalId)

    await deliverDecision(fixture, requested.approvalId)

    expect(await h().readCart(fixture.cart.cartId)).toMatchObject({ approvalId: requested.approvalId, awaitingApprovalSince: null })
  })

  it("another tenant's decision event touches nothing", async () => {
    const fixture = await seedFixture()
    const requested = expectFulfilled(await request(fixture))

    await deliverDecision(fixture, requested.approvalId, h().newTenant())

    expect((await h().readCart(fixture.cart.cartId)).awaitingApprovalSince).toBeInstanceOf(Date)
  })

  describe('TC-CART-APR-12: abandonment and the awaiting flag (§9a.5, I10)', () => {
    async function inactive(fixture: Fixture, awaitingSince: Date) {
      await h().orm.em.fork().nativeUpdate(
        Cart,
        { id: fixture.cart.cartId },
        { lastActivityAt: new Date(Date.now() - 25 * HOUR_MS), awaitingApprovalSince: awaitingSince },
      )
    }

    it('skips a basket whose flag is fresh', async () => {
      const fixture = await seedFixture()
      expectFulfilled(await request(fixture))
      await inactive(fixture, new Date(Date.now() - 2 * DAY_MS))

      const result = await sweepAbandonedCarts(h().orm.em.fork(), { tenantId: fixture.scope.tenantId }, new Date(), { codeService })

      expect(result.transitioned).toBe(0)
      expect((await h().readCart(fixture.cart.cartId)).status).toBe('active')
    })

    it('abandons a basket whose flag is stale, clears it and releases its codes', async () => {
      const fixture = await seedFixture()
      const promotion = await h().seedOrderPercentCodePromotion(fixture.scope, 10)
      await runGated<CartPromotionsApplyInput, unknown>(
        'cart.promotions.apply',
        { cartId: fixture.cart.cartId, ...fixture.scope, routeContext: fixture.cart.routeContext, codeString: promotion.codeString },
        fixture.scope,
      )
      expectFulfilled(await request(fixture))
      expect(await h().countReservations(fixture.cart.cartId)).toBe(1)
      await inactive(fixture, new Date(Date.now() - 16 * DAY_MS))

      const result = await sweepAbandonedCarts(h().orm.em.fork(), { tenantId: fixture.scope.tenantId }, new Date(), {
        codeService,
        approvalExpiryDays: 14,
      })

      expect(result.transitioned).toBe(1)
      expect(await h().readCart(fixture.cart.cartId)).toMatchObject({ status: 'abandoned', awaitingApprovalSince: null })
      expect(await h().countReservations(fixture.cart.cartId)).toBe(0)
    })
  })

  it('parallel requests on separate carts all complete on the request pool', async () => {
    const scope = h().newTenant()
    const fixtures: Fixture[] = []
    for (let index = 0; index < 8; index += 1) fixtures.push(await seedFixture({ scope, threshold: '20.00' }))

    const outcomes = await Promise.all(fixtures.map((fixture) => request(fixture)))

    for (const outcome of outcomes) expect(expectFulfilled(outcome).created).toBe(true)
    const em = h().orm.em.fork() as EntityManager
    expect(await em.count(Cart, { id: { $in: fixtures.map((fixture) => fixture.cart.cartId) }, awaitingApprovalSince: { $ne: null } })).toBe(8)
  }, 60_000)
})
