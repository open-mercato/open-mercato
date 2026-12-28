import { randomUUID } from 'node:crypto'
import { CustomerPurchaseApproval } from '@open-mercato/customer-groups/modules/customer_groups/data/entities'
import { Cart } from '../../data/entities'
import { computeGoodsGrossExact } from '../../lib/approvalGate'
import { hashCartToken } from '../../lib/token'
import type { CartCreateCommandInput, CartCreateResult, CartRepriceInput } from '../cart'
import type { CartLinesAddInput, CartLinesBulkAddInput, CartLinesRemoveInput, CartLinesUpdateInput } from '../lines'
import type { CartLockInput, CartLockResult, CartUnlockInput, CartUnlockResult } from '../lock'
import type { CartMergeInput, CartMergeResult } from '../merge'
import type { CartPromotionsApplyInput, CartPromotionsRemoveInput } from '../promotions'
import '../cart'
import '../lines'
import '../lock'
import '../merge'
import '../promotions'
import {
  cartRacesRunAgainstPostgres,
  expectFulfilled,
  expectHttpRejection,
  reachedBy,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type HarnessContextServices,
  type SeededCart,
  type SeededProduct,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

/**
 * Spec §9a.1–§9a.3, §9a.6 (slice CA6): `requiresApproval` recomputed by every totals change
 * and the gate in a fresh `cart.lock`, driven through the real commands with the REAL
 * customer_groups and currencies DI registrations (`customerGroups: true`). `cart.lock` has no
 * HTTP caller until checkout CH4, so `TC-CART-APR-01/02/04/05/06/09/10`, `TC-CART-B2B-03` and
 * the gate clause of `TC-CART-LOCK-07` are proven here at command level.
 *
 * Every seeded line is priced at the base tier: 12.00 gross per unit.
 */
describeWithPostgres('cart approval gate (real commands, PostgreSQL) — TC-CART-APR-*', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-approval-gate')
  }, 120_000)

  afterEach(async () => {
    expect(await h().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  type Buyer = { customerId: string; customerUserId: string }
  type Fixture = { scope: TenantScope; cart: SeededCart; products: SeededProduct[]; buyer: Buyer | null }

  function gated(scope: TenantScope, services: HarnessContextServices = {}) {
    return h().requestContext(scope, { customerGroups: true, ...services })
  }

  function runGated<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope, services?: HarnessContextServices) {
    return h().runInContext<TInput, TResult>(commandId, input, gated(scope, services))
  }

  async function identify(cart: SeededCart, buyer: Buyer): Promise<void> {
    const identity = { customerId: buyer.customerId, customerIds: [buyer.customerId], customerUserId: buyer.customerUserId }
    await h().orm.em.fork().nativeUpdate(Cart, { id: cart.cartId }, identity)
    cart.routeContext = { ...cart.routeContext, ...identity }
  }

  async function seedFixture(options: { lines?: number; products?: number; guest?: boolean; scope?: TenantScope } = {}): Promise<Fixture> {
    const scope = options.scope ?? h().newTenant()
    const products: SeededProduct[] = []
    for (let index = 0; index < (options.products ?? 3); index += 1) products.push(await h().seedPricedProduct(scope))
    const cart = await h().seedBasketCart(scope, products.slice(0, options.lines ?? 1))
    const buyer = options.guest ? null : { customerId: randomUUID(), customerUserId: randomUUID() }
    if (buyer) await identify(cart, buyer)
    await reprice({ scope, cart, products, buyer })
    return { scope, cart, products, buyer }
  }

  async function memberThreshold(fixture: Fixture, approvalRequiredAbove: string | null, termsCurrencyCode: string | null = 'USD') {
    await h().seedGroupTerms(fixture.scope, {
      approvalRequiredAbove,
      termsCurrencyCode,
      customerIds: fixture.buyer ? [fixture.buyer.customerId] : [],
    })
  }

  const input = (fixture: Fixture) => ({ ...fixture.scope, cartId: fixture.cart.cartId, routeContext: fixture.cart.routeContext })

  function reprice(fixture: Fixture) {
    return runGated<CartRepriceInput, unknown>(
      'cart.reprice',
      { cartId: fixture.cart.cartId, ...fixture.scope, trigger: 'stale_snapshot', routeContext: fixture.cart.routeContext },
      fixture.scope,
    )
  }

  function lockInput(fixture: Fixture, extra: Partial<CartLockInput> = {}): CartLockInput {
    return {
      cartId: fixture.cart.cartId,
      ...fixture.scope,
      checkoutSessionId: `session-${fixture.cart.cartId}`,
      routeContext: fixture.cart.routeContext,
      ...extra,
    }
  }

  function lock(fixture: Fixture, extra: Partial<CartLockInput> = {}) {
    return track(runGated<CartLockInput, CartLockResult>('cart.lock', lockInput(fixture, extra), fixture.scope)).settled
  }

  async function requiresApproval(fixture: Fixture): Promise<boolean> {
    return (await h().readCart(fixture.cart.cartId)).requiresApproval
  }

  async function goodsGross(fixture: Fixture): Promise<string> {
    return computeGoodsGrossExact((await h().readCart(fixture.cart.cartId)).totals)
  }

  async function addLine(fixture: Fixture, product: SeededProduct, quantity = '1') {
    await runGated<CartLinesAddInput, unknown>('cart.lines.add', { ...input(fixture), productId: product.productId, quantity }, fixture.scope)
  }

  async function lineIdOf(fixture: Fixture, product: SeededProduct): Promise<string> {
    const line = (await h().readActiveLines(fixture.cart.cartId)).find((row) => row.productId === product.productId)
    if (!line) throw new Error('[internal] line not found')
    return line.id
  }

  async function approve(fixture: Fixture, amount: string, status: 'approved' | 'pending' | 'rejected' = 'approved', currencyCode = 'USD') {
    const approvalId = await h().seedApproval(fixture.scope, {
      cartId: fixture.cart.cartId,
      status,
      amount,
      currencyCode,
      customerId: fixture.buyer?.customerId,
    })
    await h().setCartApprovalId(fixture.cart.cartId, approvalId)
    return approvalId
  }

  describe('TC-CART-APR-01: every totals change recomputes requiresApproval', () => {
    it('add, update, remove, bulkAdd and promotion apply/remove cross the threshold and back', async () => {
      const fixture = await seedFixture()
      const [first, second] = fixture.products
      await memberThreshold(fixture, '20.00')
      await reprice(fixture)
      expect(await requiresApproval(fixture)).toBe(false)

      await addLine(fixture, second)
      expect(await goodsGross(fixture)).toBe('24')
      expect(await requiresApproval(fixture)).toBe(true)

      await runGated<CartLinesRemoveInput, unknown>('cart.lines.remove', { ...input(fixture), lineId: await lineIdOf(fixture, second) }, fixture.scope)
      expect(await requiresApproval(fixture)).toBe(false)

      const firstLineId = await lineIdOf(fixture, first)
      await runGated<CartLinesUpdateInput, unknown>('cart.lines.update', { ...input(fixture), lineId: firstLineId, quantity: '2' }, fixture.scope)
      expect(await requiresApproval(fixture)).toBe(true)
      await runGated<CartLinesUpdateInput, unknown>('cart.lines.update', { ...input(fixture), lineId: firstLineId, quantity: '1' }, fixture.scope)
      expect(await requiresApproval(fixture)).toBe(false)

      await runGated<CartLinesBulkAddInput, unknown>(
        'cart.lines.bulkAdd',
        { ...input(fixture), lines: [{ productId: second.productId, quantity: '1' }] },
        fixture.scope,
      )
      expect(await requiresApproval(fixture)).toBe(true)

      const promotion = await h().seedOrderPercentCodePromotion(fixture.scope, 50)
      await runGated<CartPromotionsApplyInput, unknown>('cart.promotions.apply', { ...input(fixture), codeString: promotion.codeString }, fixture.scope)
      expect(await goodsGross(fixture)).toBe('12')
      expect(await requiresApproval(fixture)).toBe(false)
      await runGated<CartPromotionsRemoveInput, unknown>('cart.promotions.remove', { ...input(fixture), promotionId: promotion.promotionId }, fixture.scope)
      expect(await requiresApproval(fixture)).toBe(true)
    })

    it('a merge into the buyer basket crosses the threshold', async () => {
      const target = await seedFixture()
      await h().orm.em.fork().nativeUpdate(Cart, { id: target.cart.cartId }, { customerUserId: null })
      target.cart.routeContext = { ...target.cart.routeContext, customerUserId: null }
      await memberThreshold(target, '20.00')
      await reprice(target)
      expect(await requiresApproval(target)).toBe(false)
      const source = await h().seedBasketCart(target.scope, [target.products[1]])
      const sourceToken = `source-${randomUUID()}`
      await h().orm.em.fork().nativeUpdate(
        Cart,
        { id: source.cartId },
        { storeId: target.cart.routeContext.storeId, tokenHash: hashCartToken(sourceToken) },
      )

      const merged = expectFulfilled(
        await track(
          runGated<CartMergeInput, CartMergeResult>(
            'cart.merge',
            {
              targetCartId: target.cart.cartId,
              ...target.scope,
              sourceToken,
              targetTokenHash: (await h().readCart(target.cart.cartId)).tokenHash,
              routeContext: target.cart.routeContext,
            },
            target.scope,
          ),
        ).settled,
      )

      expect(merged.mergeSummary.adopted).toBe(false)
      expect(await goodsGross(target)).toBe('24')
      expect(await requiresApproval(target)).toBe(true)
    })

    it.each([
      ['one minor unit over', '23.99', true],
      ['equal to the threshold', '24', false],
    ])('compares exactly: %s', async (_label, threshold, expected) => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, threshold)
      await reprice(fixture)
      expect(await goodsGross(fixture)).toBe('24')
      expect(await requiresApproval(fixture)).toBe(expected)
    })

    it('stays false, with no error, when customer_groups is not registered', async () => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, '1.00')
      await h().run<CartRepriceInput, unknown>(
        'cart.reprice',
        { cartId: fixture.cart.cartId, ...fixture.scope, trigger: 'stale_snapshot', routeContext: fixture.cart.routeContext },
        fixture.scope,
      )
      expect(await requiresApproval(fixture)).toBe(false)
      const locked = expectFulfilled(
        await track(h().run<CartLockInput, CartLockResult>('cart.lock', lockInput(fixture), fixture.scope)).settled,
      )
      expect(locked.cart.status).toBe('locked')
    })
  })

  it('TC-CART-APR-02 / TC-CART-B2B-03: without an approval the lock is refused; the cart stays active with requiresApproval', async () => {
    const fixture = await seedFixture({ lines: 2 })
    await memberThreshold(fixture, '20.00')

    const refusal = expectHttpRejection(await lock(fixture))

    expect(refusal).toEqual({
      status: 409,
      body: {
        error: '[internal] cart_requires_approval',
        code: 'cart_requires_approval',
        approval: null,
        amountGross: '24',
        currencyCode: 'USD',
      },
    })
    const cart = await h().readCart(fixture.cart.cartId)
    expect(cart.status).toBe('active')
    expect(cart.requiresApproval).toBe(true)
    expect(cart.checkoutSessionId ?? null).toBeNull()
  })

  describe('TC-CART-APR-04: approved amount against the goods gross (D-R5-3)', () => {
    it('an approval at or above the goods gross locks', async () => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, '20.00')
      await approve(fixture, '24.00')

      const locked = expectFulfilled(await lock(fixture))
      expect(locked.cart.status).toBe('locked')
      expect((await h().readCart(fixture.cart.cartId)).lockPurpose).toBe('order')
    })

    it('a total raised above the approval is refused; a lower total with different lines locks', async () => {
      const fixture = await seedFixture({ lines: 2 })
      const [first, second, third] = fixture.products
      await memberThreshold(fixture, '20.00')
      const approvalId = await approve(fixture, '24.00')

      await addLine(fixture, third)
      const refusal = expectHttpRejection(await lock(fixture))
      expect(refusal.body).toMatchObject({
        code: 'cart_requires_approval',
        approval: { id: approvalId, status: 'approved', amountGross: '24', currencyCode: 'USD' },
        amountGross: '36',
      })

      for (const product of [first, second]) {
        await runGated<CartLinesRemoveInput, unknown>('cart.lines.remove', { ...input(fixture), lineId: await lineIdOf(fixture, product) }, fixture.scope)
      }
      await runGated<CartLinesUpdateInput, unknown>(
        'cart.lines.update',
        { ...input(fixture), lineId: await lineIdOf(fixture, third), quantity: '2' },
        fixture.scope,
      )
      expect(await goodsGross(fixture)).toBe('24')
      expect(expectFulfilled(await lock(fixture)).cart.status).toBe('locked')
    })

    it.each([
      ['pending', 'pending' as const, 'USD'],
      ['rejected', 'rejected' as const, 'USD'],
      ['in another currency', 'approved' as const, 'EUR'],
    ])('a %s approval does not qualify', async (_label, status, currencyCode) => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, '20.00')
      await approve(fixture, '1000.00', status, currencyCode)
      const refusal = expectHttpRejection(await lock(fixture))
      expect(refusal.body).toMatchObject({ code: 'cart_requires_approval', approval: { status, currencyCode } })
    })
  })

  describe('TC-CART-APR-05: currency (D-R5-4, D-R5-37)', () => {
    it('a cart in another currency than termsCurrencyCode always requires approval', async () => {
      const fixture = await seedFixture()
      await memberThreshold(fixture, '1000.00', 'EUR')
      const refusal = expectHttpRejection(await lock(fixture))
      expect(refusal.body).toMatchObject({ code: 'cart_requires_approval', amountGross: '12' })
    })

    it('without a group currency the threshold is compared in the base currency', async () => {
      const fixture = await seedFixture()
      await memberThreshold(fixture, '20.00', null)
      await h().seedBaseCurrency(fixture.scope, 'USD')
      expect(expectFulfilled(await lock(fixture)).cart.status).toBe('locked')
      expect(await requiresApproval(fixture)).toBe(false)
    })

    it('without a group currency and without a base currency every cart requires approval', async () => {
      const fixture = await seedFixture()
      await memberThreshold(fixture, '20.00', null)
      const refusal = expectHttpRejection(await lock(fixture))
      expect(refusal.body).toMatchObject({ code: 'cart_requires_approval' })
    })
  })

  it('TC-CART-APR-06: a guest cart over the default-group threshold needs an identified buyer (D-R5-12)', async () => {
    const fixture = await seedFixture({ guest: true, lines: 2 })
    await h().seedGroupTerms(fixture.scope, { approvalRequiredAbove: '20.00', termsCurrencyCode: 'USD', isDefault: true })
    await reprice(fixture)
    expect(await requiresApproval(fixture)).toBe(true)

    const refusal = expectHttpRejection(await lock(fixture))
    expect(refusal).toEqual({
      status: 409,
      body: { error: '[internal] approval_requires_identified_buyer', code: 'approval_requires_identified_buyer' },
    })
  })

  it('TC-CART-APR-09: purpose quote locks over the threshold and still re-prices (D-R5-23)', async () => {
    const fixture = await seedFixture({ lines: 2 })
    await memberThreshold(fixture, '20.00')
    await h().orm.em.fork().nativeUpdate(Cart, { id: fixture.cart.cartId }, { totals: {}, requiresApproval: false })

    const locked = expectFulfilled(await lock(fixture, { purpose: 'quote' }))

    expect(locked.cart.status).toBe('locked')
    const cart = await h().readCart(fixture.cart.cartId)
    expect(cart.lockPurpose).toBe('quote')
    expect(cart.requiresApproval).toBe(true)
    expect(computeGoodsGrossExact(cart.totals)).toBe('24')
  })

  it('TC-CART-LOCK-07: unlock, then a lock with purpose order runs the gate', async () => {
    const fixture = await seedFixture({ lines: 2 })
    await memberThreshold(fixture, '20.00')
    expectFulfilled(await lock(fixture, { purpose: 'quote' }))
    expectFulfilled(
      await track(
        runGated<CartUnlockInput, CartUnlockResult>(
          'cart.unlock',
          { cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId: `session-${fixture.cart.cartId}` },
          fixture.scope,
        ),
      ).settled,
    )

    const refusal = expectHttpRejection(await lock(fixture, { purpose: 'order' }))
    expect(refusal.body).toMatchObject({ code: 'cart_requires_approval' })
  })

  describe('TC-CART-LOCK-07 (rev 10.19 — RL-62): a purpose switch on the holder\'s live lock', () => {
    it('quote → order runs the gate; refused, the quote lock stays live', async () => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, '20.00')
      expectFulfilled(await lock(fixture, { purpose: 'quote' }))
      const before = await h().readCart(fixture.cart.cartId)

      const refusal = expectHttpRejection(await lock(fixture, { purpose: 'order' }))

      expect(refusal.body).toMatchObject({ code: 'cart_requires_approval', approval: null })
      const after = await h().readCart(fixture.cart.cartId)
      expect(after).toMatchObject({ status: 'locked', lockPurpose: 'quote', checkoutSessionId: `session-${fixture.cart.cartId}` })
      expect(after.lockExpiresAt?.getTime()).toBe(before.lockExpiresAt?.getTime())
      expect(after.lockExpiresAt!.getTime()).toBeGreaterThan(Date.now())
    })

    it('quote → order with a qualifying approval switches to order', async () => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, '20.00')
      expectFulfilled(await lock(fixture, { purpose: 'quote' }))
      await approve(fixture, '24.00')

      const switched = expectFulfilled(await lock(fixture, { purpose: 'order' }))

      expect(switched.extended).toBe(false)
      expect((await h().readCart(fixture.cart.cartId)).lockPurpose).toBe('order')
    })

    it('order → quote skips the gate', async () => {
      const fixture = await seedFixture({ lines: 2 })
      await memberThreshold(fixture, '20.00')
      await approve(fixture, '24.00')
      expectFulfilled(await lock(fixture, { purpose: 'order' }))
      await h().setCartApprovalId(fixture.cart.cartId, null)

      const switched = expectFulfilled(await lock(fixture, { purpose: 'quote' }))

      expect(switched.extended).toBe(false)
      expect((await h().readCart(fixture.cart.cartId)).lockPurpose).toBe('quote')
    })
  })

  describe('TC-CART-APR-10: pay_link and api carts are gated like a storefront cart (D-R5-29)', () => {
    it.each([
      ['pay_link', 'system'],
      ['api', 'staff'],
    ] as const)('a %s cart with an identified buyer', async (channel, actor) => {
      const scope = h().newTenant()
      const product = await h().seedPricedProduct(scope)
      const personId = randomUUID()
      const companyId = randomUUID()
      const customerUserId = randomUUID()
      const storeContextService = {
        resolveForBuyer: async () => ({
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          storeId: null,
          customerId: companyId,
          customerIds: [personId, companyId],
          customerUserId,
          customerGroupIds: [],
          priceKindId: null,
          taxMode: 'gross' as const,
          currencyCode: null,
          buyerDigest: `digest-${channel}`,
        }),
      }
      await h().seedGroupTerms(scope, { approvalRequiredAbove: '20.00', termsCurrencyCode: 'USD', customerIds: [companyId] })
      const services: HarnessContextServices = {
        customerGroups: true,
        storeContextService,
        rbacService: { userHasAllFeatures: async () => true },
      }
      const runAs = <TInput, TResult>(commandId: string, commandInput: TInput) => {
        if (actor === 'system') {
          const trusted = h().systemContext(scope, `checkout.pay_link:apr-10-${channel}`, services)
          return h().runInContext<TInput, TResult>(commandId, commandInput, trusted.ctx, trusted.metadata)
        }
        return h().runInContext<TInput, TResult>(commandId, commandInput, h().requestContext(scope, services))
      }
      const created = await runAs<CartCreateCommandInput, CartCreateResult>('cart.create', {
        channel,
        storeId: null,
        salesChannelId: null,
        currencyCode: 'USD',
        locale: 'en-US',
        taxMode: 'gross',
        customerId: null,
        customerUserId,
        email: null,
      } as CartCreateCommandInput)
      await runAs<CartLinesAddInput, unknown>('cart.lines.add', {
        ...scope,
        cartId: created.cartId,
        productId: product.productId,
        quantity: '2',
        addedByActorType: actor === 'system' ? 'system' : 'rep',
      } as CartLinesAddInput)
      expect((await h().readCart(created.cartId)).requiresApproval).toBe(true)

      const outcome = await track(
        runAs<CartLockInput, CartLockResult>('cart.lock', { cartId: created.cartId, ...scope, checkoutSessionId: `session-${created.cartId}` }),
      ).settled

      expect(expectHttpRejection(outcome).body).toMatchObject({ code: 'cart_requires_approval', approval: null })
      expect((await h().readCart(created.cartId)).status).toBe('active')
    })
  })

  it('reads the approval under the cart lock: a rejection while the lock waits is seen', async () => {
    const fixture = await seedFixture({ lines: 2 })
    await memberThreshold(fixture, '20.00')
    const approvalId = await approve(fixture, '100.00')
    const checkpoint = h().checkpoints.arm('promotions.evaluate')

    const pending = track(runGated<CartLockInput, CartLockResult>('cart.lock', lockInput(fixture), fixture.scope))
    await reachedBy(checkpoint, pending)
    await h().orm.em.fork().nativeUpdate(CustomerPurchaseApproval, { id: approvalId }, { status: 'rejected', buyerDecision: 'rejected' })
    checkpoint.release()

    const refusal = expectHttpRejection(await pending.settled)
    expect(refusal.body).toMatchObject({ code: 'cart_requires_approval', approval: { id: approvalId, status: 'rejected' } })
    expect((await h().readCart(fixture.cart.cartId)).status).toBe('active')
  })

  it("never qualifies another tenant's approval", async () => {
    const fixture = await seedFixture({ lines: 2 })
    await memberThreshold(fixture, '20.00')
    const otherTenant = h().newTenant()
    const foreignApprovalId = await h().seedApproval(otherTenant, {
      cartId: fixture.cart.cartId,
      status: 'approved',
      amount: '1000.00',
      currencyCode: 'USD',
    })
    await h().setCartApprovalId(fixture.cart.cartId, foreignApprovalId)

    const refusal = expectHttpRejection(await lock(fixture))
    expect(refusal.body).toMatchObject({ code: 'cart_requires_approval', approval: null })
  })
})
