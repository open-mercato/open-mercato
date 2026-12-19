jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitCartEvent: jest.fn((...args: unknown[]) => actual.emitCartEvent(...args)) }
})

import { randomUUID } from 'node:crypto'
import { createContainer } from 'awilix'
import { PromotionCodeService } from '@open-mercato/promotions/modules/promotions/lib/code-service'
import { Cart } from '../../data/entities'
import { emitCartEvent } from '../../events'
import { hashCartToken } from '../../lib/token'
import { sweepAbandonedCarts, sweepExpiredCarts } from '../sweepers'
import type { CartCodeServiceLike } from '../sweepers'
import type { CartLockInput, CartLockResult } from '../../commands/lock'
import type { CartMergeInput, CartMergeResult } from '../../commands/merge'
import type { CartPromotionsApplyInput } from '../../commands/promotions'
import '../../commands/merge'
import {
  cartRacesRunAgainstPostgres,
  startCartRaceHarness,
  type CartRaceHarness,
  type SeededCart,
  type SeededOrderPromotion,
  type TenantScope,
} from '../../commands/__tests__/support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip
const emitCartEventMock = emitCartEvent as jest.MockedFunction<typeof emitCartEvent>

const HOUR_MS = 60 * 60 * 1000

const ABANDONED_PAYLOAD_KEYS = [
  'cartId',
  'channel',
  'currencyCode',
  'customerId',
  'customerUserId',
  'grandTotalGrossAmount',
  'hasEmail',
  'lastActivityAt',
  'lineCount',
  'organizationId',
  'storeId',
  'tenantId',
]

/**
 * Cart spec §11/§12, slice CA5, on real PostgreSQL with the real `cart.promotions.apply`, `cart.lock` and
 * `cart.merge` commands, the real sweeps and promotions' real `PromotionCodeService.releaseCode`:
 * `TC-CART-SWP-01` (K9 payload and release on abandon), `TC-CART-SWP-02` (release on expiry),
 * `TC-CART-PROM-04` (a returning basket drops its released code, D-R5-CA5) and the cart half of
 * `TC-CART-SWP-05` (scope on `cart.cart.merged` / `.adopted`) with the merge-absorbed release.
 */
describeWithPostgres('cart sweeps and merge release code reservations (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined
  let codeService: CartCodeServiceLike

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-sweep-code-release')
    codeService = new PromotionCodeService(createContainer())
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

  type Fixture = { scope: TenantScope; cart: SeededCart; promotion: SeededOrderPromotion }

  async function applyCode(scope: TenantScope, cart: SeededCart, promotion: SeededOrderPromotion): Promise<void> {
    await h().run<CartPromotionsApplyInput, unknown>(
      'cart.promotions.apply',
      { cartId: cart.cartId, ...scope, routeContext: cart.routeContext, codeString: promotion.codeString },
      scope,
    )
  }

  async function seedBasketWithCode(scope: TenantScope = h().newTenant()): Promise<Fixture> {
    const product = await h().seedPricedProduct(scope)
    const otherProduct = await h().seedPricedProduct(scope)
    const cart = await h().seedBasketCart(scope, [product, otherProduct])
    const promotion = await h().seedOrderPercentCodePromotion(scope, 10)
    await applyCode(scope, cart, promotion)
    expect(await h().countReservations(cart.cartId)).toBe(1)
    expect(await h().countApplications(cart.cartId)).toBe(1)
    return { scope, cart, promotion }
  }

  async function backdate(cartId: string, values: Partial<Pick<Cart, 'lastActivityAt' | 'expiresAt' | 'status'>>): Promise<void> {
    await h().orm.em.fork().nativeUpdate(Cart, { id: cartId }, values)
  }

  async function readGeneratedTotal(cartId: string): Promise<string | null> {
    const rows = await h().orm.em.fork().execute<Array<{ total: string | null }>>(
      'select grand_total_gross_amount::text as total from carts where id = ?',
      [cartId],
    )
    return rows[0]?.total ?? null
  }

  function emittedPayloads(eventId: string): Array<Record<string, unknown>> {
    return emitCartEventMock.mock.calls.filter(([id]) => id === eventId).map(([, payload]) => payload as Record<string, unknown>)
  }

  it('TC-CART-SWP-01: abandons the basket, releases its reservation, keeps its applications and emits the K9 payload', async () => {
    const fixture = await seedBasketWithCode()
    await backdate(fixture.cart.cartId, { lastActivityAt: new Date(Date.now() - 25 * HOUR_MS) })
    const writer = h().orm.em.fork()
    const stored = await writer.findOneOrFail(Cart, { id: fixture.cart.cartId })
    stored.email = 'buyer@example.com'
    await writer.flush()

    const result = await sweepAbandonedCarts(h().orm.em.fork(), { tenantId: fixture.scope.tenantId }, new Date(), { codeService })

    expect(result).toEqual({ transitioned: 1 })
    const cart = await h().readCart(fixture.cart.cartId)
    expect(cart.status).toBe('abandoned')
    expect(await h().countReservations(fixture.cart.cartId)).toBe(0)
    expect(await h().countApplications(fixture.cart.cartId)).toBe(1)

    const payloads = emittedPayloads('cart.cart.abandoned')
    expect(payloads).toHaveLength(1)
    const [payload] = payloads
    expect(Object.keys(payload).sort()).toEqual(ABANDONED_PAYLOAD_KEYS)
    expect(JSON.stringify(payload)).not.toContain('buyer@example.com')
    expect(payload).toMatchObject({
      cartId: fixture.cart.cartId,
      tenantId: fixture.scope.tenantId,
      organizationId: fixture.scope.organizationId,
      storeId: fixture.cart.routeContext.storeId,
      channel: 'storefront',
      customerId: null,
      customerUserId: null,
      hasEmail: true,
      currencyCode: 'USD',
      lineCount: (await h().readActiveLines(fixture.cart.cartId)).length,
      lastActivityAt: cart.lastActivityAt.toISOString(),
    })
    const storedTotal = await readGeneratedTotal(fixture.cart.cartId)
    expect(storedTotal).not.toBeNull()
    expect(payload.grandTotalGrossAmount).toBe(storedTotal)
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.cart.abandoned', payload, {
      persistent: true,
      tenantId: fixture.scope.tenantId,
      organizationId: fixture.scope.organizationId,
    })
  })

  it('TC-CART-SWP-02: expiry releases the reservations of an active, a locked and an abandoned basket', async () => {
    const scope = h().newTenant()
    const active = await seedBasketWithCode(scope)
    const locked = await seedBasketWithCode(scope)
    const abandoned = await seedBasketWithCode(scope)
    await h().run<CartLockInput, CartLockResult>(
      'cart.lock',
      { cartId: locked.cart.cartId, ...scope, checkoutSessionId: `session-${locked.cart.cartId}`, routeContext: locked.cart.routeContext },
      scope,
    )
    expect((await h().readCart(locked.cart.cartId)).status).toBe('locked')
    await backdate(abandoned.cart.cartId, { status: 'abandoned' })
    const past = new Date(Date.now() - HOUR_MS)
    for (const fixture of [active, locked, abandoned]) await backdate(fixture.cart.cartId, { expiresAt: past })

    const result = await sweepExpiredCarts(h().orm.em.fork(), { tenantId: scope.tenantId }, new Date(), { codeService })

    expect(result).toEqual({ transitioned: 3 })
    for (const fixture of [active, locked, abandoned]) {
      expect((await h().readCart(fixture.cart.cartId)).status).toBe('expired')
      expect(await h().countReservations(fixture.cart.cartId)).toBe(0)
    }
    expect(emittedPayloads('cart.cart.expired').map((payload) => payload.cartId).sort()).toEqual(
      [active, locked, abandoned].map((fixture) => fixture.cart.cartId).sort(),
    )
  })

  it('leaves another tenant\'s basket and reservation untouched', async () => {
    const mine = await seedBasketWithCode()
    const theirs = await seedBasketWithCode()
    const longAgo = new Date(Date.now() - 25 * HOUR_MS)
    for (const fixture of [mine, theirs]) await backdate(fixture.cart.cartId, { lastActivityAt: longAgo, expiresAt: longAgo })
    emitCartEventMock.mockClear()

    await sweepAbandonedCarts(h().orm.em.fork(), { tenantId: mine.scope.tenantId }, new Date(), { codeService })
    await sweepExpiredCarts(h().orm.em.fork(), { tenantId: mine.scope.tenantId }, new Date(), { codeService })

    expect((await h().readCart(mine.cart.cartId)).status).toBe('expired')
    expect(await h().countReservations(mine.cart.cartId)).toBe(0)
    expect((await h().readCart(theirs.cart.cartId)).status).toBe('active')
    expect(await h().countReservations(theirs.cart.cartId)).toBe(1)
    const touched = emitCartEventMock.mock.calls.map(([, payload]) => (payload as Record<string, unknown>).cartId)
    expect(touched).not.toContain(theirs.cart.cartId)
  })

  it('TC-CART-PROM-04: a returning basket drops its released code with a warning and is not re-reserved', async () => {
    const fixture = await seedBasketWithCode()
    await backdate(fixture.cart.cartId, { lastActivityAt: new Date(Date.now() - 25 * HOUR_MS) })
    await sweepAbandonedCarts(h().orm.em.fork(), { tenantId: fixture.scope.tenantId }, new Date(), { codeService })
    expect(await h().countReservations(fixture.cart.cartId)).toBe(0)
    emitCartEventMock.mockClear()

    const locked = await h().run<CartLockInput, CartLockResult>(
      'cart.lock',
      { cartId: fixture.cart.cartId, ...fixture.scope, checkoutSessionId: `session-${fixture.cart.cartId}`, routeContext: fixture.cart.routeContext },
      fixture.scope,
    )

    expect(locked.cart.status).toBe('locked')
    expect(locked.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'promotion_no_longer_valid', promotionId: fixture.promotion.promotionId })]),
    )
    expect(await h().countApplications(fixture.cart.cartId)).toBe(0)
    expect(await h().countReservations(fixture.cart.cartId)).toBe(0)
    expect(emittedPayloads('cart.promotion.no_longer_valid')).toEqual(
      expect.arrayContaining([expect.objectContaining({ cartId: fixture.cart.cartId, promotionId: fixture.promotion.promotionId })]),
    )
  })

  type MergeFixture = { scope: TenantScope; target: SeededCart; source: SeededCart; sourceToken: string; targetTokenHash: string }

  async function seedMergePair(options: { targetLines: boolean }): Promise<MergeFixture & { sourcePromotion: SeededOrderPromotion }> {
    const scope = h().newTenant()
    const targetProduct = await h().seedPricedProduct(scope)
    const sourceProduct = await h().seedPricedProduct(scope)
    const target = await h().seedBasketCart(scope, options.targetLines ? [targetProduct] : [])
    const source = await h().seedBasketCart(scope, [sourceProduct])
    const sourcePromotion = await h().seedOrderPercentCodePromotion(scope, 10)
    await applyCode(scope, source, sourcePromotion)
    expect(await h().countReservations(source.cartId)).toBe(1)
    const sourceToken = `source-${randomUUID()}`
    await h().orm.em.fork().nativeUpdate(Cart, { id: source.cartId }, { storeId: target.routeContext.storeId, tokenHash: hashCartToken(sourceToken) })
    const targetTokenHash = (await h().readCart(target.cartId)).tokenHash
    return { scope, target, source, sourceToken, targetTokenHash, sourcePromotion }
  }

  function runMerge(fixture: MergeFixture, withCodeService: boolean): Promise<CartMergeResult> {
    const input: CartMergeInput = {
      targetCartId: fixture.target.cartId,
      ...fixture.scope,
      sourceToken: fixture.sourceToken,
      targetTokenHash: fixture.targetTokenHash,
      routeContext: fixture.target.routeContext,
    }
    const ctx = h().requestContext(fixture.scope, withCodeService ? { promotionCodeService: codeService } : {})
    return h().runInContext<CartMergeInput, CartMergeResult>('cart.merge', input, ctx)
  }

  it('TC-CART-SWP-05 (cart half): a merge releases the absorbed cart\'s reservation, keeps the survivor\'s and scopes cart.cart.merged', async () => {
    const fixture = await seedMergePair({ targetLines: true })
    const targetPromotion = await h().seedOrderPercentCodePromotion(fixture.scope, 5)
    await applyCode(fixture.scope, fixture.target, targetPromotion)
    expect(await h().countReservations(fixture.target.cartId)).toBe(1)
    emitCartEventMock.mockClear()

    const merged = await runMerge(fixture, true)

    expect(merged.mergeSummary.strategy).toBe('sum')
    expect((await h().readCart(fixture.source.cartId)).status).toBe('merged')
    expect(await h().countReservations(fixture.source.cartId)).toBe(0)
    expect(await h().countReservations(fixture.target.cartId)).toBe(1)
    expect(emittedPayloads('cart.cart.merged')).toEqual([
      expect.objectContaining({
        sourceCartId: fixture.source.cartId,
        targetCartId: fixture.target.cartId,
        tenantId: fixture.scope.tenantId,
        organizationId: fixture.scope.organizationId,
        strategy: 'sum',
      }),
    ])
  })

  it('TC-CART-SWP-05 (cart half): an adoption scopes cart.cart.merged and cart.cart.adopted', async () => {
    const fixture = await seedMergePair({ targetLines: false })
    emitCartEventMock.mockClear()

    const merged = await runMerge(fixture, true)

    expect(merged.mergeSummary.strategy).toBe('replace')
    const scope = { tenantId: fixture.scope.tenantId, organizationId: fixture.scope.organizationId }
    expect(emittedPayloads('cart.cart.merged')).toEqual([
      expect.objectContaining({ sourceCartId: fixture.target.cartId, targetCartId: fixture.source.cartId, ...scope }),
    ])
    expect(emittedPayloads('cart.cart.adopted')).toEqual([expect.objectContaining({ cartId: fixture.source.cartId, ...scope })])
    expect(await h().countReservations(fixture.source.cartId)).toBe(1)
  })

  it('merges without promotionCodeService registered and leaves the absorbed reservation to the TTL sweep', async () => {
    const fixture = await seedMergePair({ targetLines: true })

    const merged = await runMerge(fixture, false)

    expect(merged.mergeSummary.strategy).toBe('sum')
    expect((await h().readCart(fixture.source.cartId)).status).toBe('merged')
    expect(await h().countReservations(fixture.source.cartId)).toBe(1)
  })
})
