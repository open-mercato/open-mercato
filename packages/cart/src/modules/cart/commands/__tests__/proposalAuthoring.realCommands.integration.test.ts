jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return { ...actual, emitCartEvent: jest.fn((...args: unknown[]) => actual.emitCartEvent(...args)) }
})

import { randomUUID } from 'node:crypto'
import { Cart, CartLine } from '../../data/entities'
import { emitCartEvent } from '../../events'
import { CartServiceImpl } from '../../lib/cartService'
import type { CartServiceContainer } from '../../lib/cartService'
import { sweepAbandonedCarts, sweepExpiredProposals } from '../../lib/sweepers'
import type { CartGetResult } from '../cart'
import type { CartLinesAddInput } from '../lines'
import type { CartLockInput } from '../lock'
import type { CartPromotionsApplyInput } from '../promotions'
import type {
  CartProposalBuyerContext,
  CartProposalCreateInput,
  CartProposalCreateResult,
  CartProposalRejectInput,
  CartProposalRejectResult,
} from '../proposal'
import {
  cartRacesRunAgainstPostgres,
  createFeatureSetRbacService,
  expectHttpRejection,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type FeatureSetRbacService,
  type SeededCart,
  type SeededProduct,
  type TenantScope,
} from './support/cartCommandRaceHarness'

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip
const emitCartEventMock = emitCartEvent as jest.MockedFunction<typeof emitCartEvent>

const AUTHOR_FEATURE = 'cart.proposals.author'
const HOUR_MS = 60 * 60 * 1000

/**
 * Cart spec §7a.2/§7a.5/§7a.6, slice CA8, on real PostgreSQL with the real `cart.proposal.create`,
 * `cart.proposal.reject` and basket commands through the real command bus: `TC-CART-PROP-01/21`,
 * `-02`, `-03`, `-06`, `-08`, `-15`, `-16`, `-17`, `-19` and the cross-tenant refusal.
 */
describeWithPostgres('cart proposal authoring (real commands, PostgreSQL)', () => {
  let harness: CartRaceHarness | undefined

  function h(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-proposal-authoring')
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

  type Fixture = {
    scope: TenantScope
    product: SeededProduct
    target: SeededCart
    authorId: string
    rbac: FeatureSetRbacService
  }

  async function seedFixture(targetOverrides: Partial<Cart> = {}): Promise<Fixture> {
    const scope = h().newTenant()
    const product = await h().seedPricedProduct(scope)
    const target = await h().seedBasketCart(scope, [product], targetOverrides)
    return { scope, product, target, authorId: randomUUID(), rbac: createFeatureSetRbacService([AUTHOR_FEATURE]) }
  }

  function buyerContext(overrides: Partial<CartProposalBuyerContext> = {}): CartProposalBuyerContext {
    return {
      customerId: randomUUID(),
      customerIds: [],
      customerGroupIds: [],
      priceKindId: null,
      taxMode: 'gross',
      currencyCode: 'USD',
      buyerDigest: `buyer-digest-${randomUUID().slice(0, 8)}`,
      assortmentScope: null,
      ...overrides,
    }
  }

  function createProposal(
    fixture: Fixture,
    input: Partial<CartProposalCreateInput> = {},
    authorId: string = fixture.authorId,
  ): Promise<CartProposalCreateResult> {
    const trusted = h().userContext(fixture.scope, authorId, { rbacService: fixture.rbac.service })
    return h().runInContext<CartProposalCreateInput, CartProposalCreateResult>(
      'cart.proposal.create',
      {
        targetCartId: fixture.target.cartId,
        lines: [{ productId: fixture.product.productId, quantity: '2' }],
        buyerContext: buyerContext(),
        ...input,
      },
      trusted.ctx,
      trusted.metadata,
    )
  }

  function rejectProposal(fixture: Fixture, proposalCartId: string, rejectedBy: 'buyer' | 'author'): Promise<CartProposalRejectResult> {
    const input: CartProposalRejectInput = { proposalCartId, ...fixture.scope, rejectedBy }
    if (rejectedBy === 'author') {
      const trusted = h().userContext(fixture.scope, fixture.authorId, { rbacService: fixture.rbac.service })
      return h().runInContext<CartProposalRejectInput, CartProposalRejectResult>('cart.proposal.reject', input, trusted.ctx, trusted.metadata)
    }
    return h().runInContext<CartProposalRejectInput, CartProposalRejectResult>('cart.proposal.reject', input, {
      ...h().requestContext(fixture.scope),
      auth: null,
    })
  }

  async function settle<T>(promise: Promise<T>) {
    const call = track(promise)
    return call.settled
  }

  function emitted(eventId: string): Array<{ payload: Record<string, unknown>; options: unknown }> {
    return emitCartEventMock.mock.calls
      .filter(([id]) => id === eventId)
      .map(([, payload, options]) => ({ payload: payload as Record<string, unknown>, options }))
  }

  async function readRawCart(cartId: string): Promise<Record<string, unknown> | undefined> {
    const rows = await h().orm.em.fork().execute<Array<Record<string, unknown>>>('select * from carts where id = ?', [cartId])
    return rows[0]
  }

  async function countCarts(scope: TenantScope): Promise<number> {
    return h().orm.em.fork().count(Cart, { tenantId: scope.tenantId })
  }

  it('TC-CART-PROP-01/21: prices under the buyer price kind, byte-identical to a basket line priced for that buyer, and stores the buyer identity', async () => {
    const fixture = await seedFixture()
    const buyerKind = await h().seedSecondPriceKind(fixture.scope, fixture.product)
    const identity = buyerContext({
      customerId: randomUUID(),
      customerIds: [randomUUID()],
      customerGroupIds: [randomUUID()],
      priceKindId: buyerKind.priceKindId,
      buyerDigest: 'buyer-digest-prop-21',
    })

    const result = await createProposal(fixture, { buyerContext: identity })

    const proposal = await h().readCart(result.proposalCartId)
    expect(proposal).toMatchObject({
      kind: 'proposal',
      proposedToCartId: fixture.target.cartId,
      status: 'active',
      customerId: identity.customerId,
      customerIds: identity.customerIds,
      customerGroupIds: identity.customerGroupIds,
      priceKindId: buyerKind.priceKindId,
      buyerDigest: 'buyer-digest-prop-21',
      currencyCode: 'USD',
    })
    const [proposalLine] = await h().readActiveLines(result.proposalCartId)
    expect(proposalLine).toMatchObject({ priceRowId: buyerKind.priceRowId, addedByActorType: 'rep', addedByActorId: fixture.authorId })

    const buyerBasket = await h().seedBasketCart(fixture.scope, [], {
      channel: 'api',
      storeId: null,
      customerId: identity.customerId,
      customerIds: identity.customerIds,
      customerGroupIds: identity.customerGroupIds,
      priceKindId: buyerKind.priceKindId,
      buyerDigest: identity.buyerDigest,
    })
    const system = h().systemContext(fixture.scope, 'cart-proposal-authoring.compare')
    await h().runInContext<CartLinesAddInput, unknown>(
      'cart.lines.add',
      { ...fixture.scope, cartId: buyerBasket.cartId, productId: fixture.product.productId, quantity: '2', addedByActorType: 'system' },
      system.ctx,
      system.metadata,
    )
    const [basketLine] = await h().readActiveLines(buyerBasket.cartId)
    for (const key of ['priceRowId', 'priceKindId', 'unitPriceNet', 'unitPriceGross', 'taxRate', 'quantity'] as const) {
      expect(String(proposalLine[key])).toBe(String(basketLine[key]))
    }
  })

  it('TC-CART-PROP-02: the storefront scope key — omitted 400, restricted product rejected with one event, all rejected 422, null admits, [] rejects', async () => {
    const fixture = await seedFixture()
    const restricted = await h().seedPricedProduct(fixture.scope)
    const bothLines = [
      { productId: fixture.product.productId, quantity: '1' },
      { productId: restricted.productId, quantity: '1' },
    ]
    const cartsBefore = await countCarts(fixture.scope)

    const omitted = buyerContext()
    delete omitted.assortmentScope
    expect(expectHttpRejection(await settle(createProposal(fixture, { buyerContext: omitted }))).status).toBe(400)

    const partial = await createProposal(fixture, {
      lines: bothLines,
      buyerContext: buyerContext({ assortmentScope: [{ excludeProductIds: [restricted.productId] }] }),
    })
    expect(partial.lines.map((line) => line.productId)).toEqual([fixture.product.productId])
    expect(partial.rejectedLines).toEqual([{ productId: restricted.productId, variantId: null, reason: 'product_unavailable' }])
    const visibility = emitted('cart.line.visibility_rejected')
    expect(visibility).toHaveLength(1)
    expect(visibility[0].payload).toMatchObject({ cartId: fixture.target.cartId, rejectedCount: 1, triggeredBy: 'proposal_create' })

    const allRejected = expectHttpRejection(
      await settle(createProposal(fixture, { lines: bothLines, buyerContext: buyerContext({ assortmentScope: [] }) })),
    )
    expect(allRejected.status).toBe(422)
    expect(allRejected.body.code).toBe('proposal_empty')
    expect(await countCarts(fixture.scope)).toBe(cartsBefore + 1)

    const admitted = await createProposal(fixture, { lines: bothLines, buyerContext: buyerContext({ assortmentScope: null }) })
    expect(admitted.lines).toHaveLength(2)
  })

  it('TC-CART-PROP-03: ttl bounds, the 72 h default, and expiresAt equal to the stored column', async () => {
    const fixture = await seedFixture()
    const before = Date.now()

    const defaulted = await createProposal(fixture)
    const stored = await h().readCart(defaulted.proposalCartId)
    expect(defaulted.expiresAt).toBe(stored.expiresAt.toISOString())
    expect(stored.expiresAt.getTime() - before).toBeGreaterThanOrEqual(72 * HOUR_MS - 60_000)
    expect(stored.expiresAt.getTime() - before).toBeLessThanOrEqual(72 * HOUR_MS + 60_000)

    const shortest = await createProposal(fixture, { ttlSeconds: 3600 })
    expect(shortest.expiresAt).toBe((await h().readCart(shortest.proposalCartId)).expiresAt.toISOString())

    for (const ttlSeconds of [3599, 1_209_601]) {
      expect(expectHttpRejection(await settle(createProposal(fixture, { ttlSeconds }))).status).toBe(400)
    }
  })

  it('TC-CART-PROP-06: every basket command answers 404 for a proposal id, and no result or event carries a token', async () => {
    const fixture = await seedFixture()
    const created = await createProposal(fixture)
    const proposalId = created.proposalCartId
    const tokenHash = (await h().readCart(proposalId)).tokenHash
    const routeContext = fixture.target.routeContext

    const outcomes = [
      await settle(
        h().run<CartLinesAddInput, unknown>(
          'cart.lines.add',
          { routeContext, cartId: proposalId, productId: fixture.product.productId, quantity: '1', addedByActorType: 'buyer' },
          fixture.scope,
        ),
      ),
      await settle(
        h().run<CartPromotionsApplyInput, unknown>('cart.promotions.apply', { cartId: proposalId, ...fixture.scope, routeContext, codeString: 'NOPE' }, fixture.scope),
      ),
      await settle(
        h().run<CartLockInput, unknown>('cart.lock', { cartId: proposalId, ...fixture.scope, checkoutSessionId: 'session-prop-06', routeContext }, fixture.scope),
      ),
      await settle(
        h().run<Record<string, unknown>, unknown>('cart.reprice', { cartId: proposalId, ...fixture.scope, trigger: 'stale_snapshot', routeContext }, fixture.scope),
      ),
    ]
    for (const outcome of outcomes) expect(expectHttpRejection(outcome).status).toBe(404)
    const got = await h().run<Record<string, unknown>, CartGetResult>('cart.get', { cartId: proposalId, ...fixture.scope }, fixture.scope)
    expect(got).toEqual({ found: false })

    expect(JSON.stringify(created)).not.toContain(tokenHash)
    expect(JSON.stringify(emitCartEventMock.mock.calls)).not.toContain(tokenHash)
  })

  it('TC-CART-PROP-08: mark-abandoned past the inactivity window leaves a live proposal active and emits no rejection', async () => {
    const fixture = await seedFixture()
    const created = await createProposal(fixture)
    await h().orm.em.fork().nativeUpdate(Cart, { id: created.proposalCartId }, { lastActivityAt: new Date(Date.now() - 48 * HOUR_MS) })

    await sweepAbandonedCarts(h().orm.em.fork(), { tenantId: fixture.scope.tenantId })

    expect((await h().readCart(created.proposalCartId)).status).toBe('active')
    expect(emitted('cart.proposal.rejected')).toHaveLength(0)
  })

  it('TC-CART-PROP-15: buyer and author rejection, the target untouched, a no-op second reject and exactly one event under a race', async () => {
    const fixture = await seedFixture()
    const byBuyer = await createProposal(fixture)
    const targetBefore = await readRawCart(fixture.target.cartId)

    const buyerResult = await rejectProposal(fixture, byBuyer.proposalCartId, 'buyer')

    expect(buyerResult).toEqual({ proposalCartId: byBuyer.proposalCartId, status: 'abandoned', alreadyResolved: false })
    const rejected = await h().readCart(byBuyer.proposalCartId)
    expect(rejected.status).toBe('abandoned')
    expect(rejected.resolvedAt).toBeInstanceOf(Date)
    expect(await readRawCart(fixture.target.cartId)).toEqual(targetBefore)
    const [buyerEvent] = emitted('cart.proposal.rejected')
    expect(buyerEvent.payload).toEqual({
      proposalCartId: byBuyer.proposalCartId,
      targetCartId: fixture.target.cartId,
      tenantId: fixture.scope.tenantId,
      organizationId: fixture.scope.organizationId,
      authoredByActorType: 'rep',
      authoredByActorId: fixture.authorId,
      lineCount: 1,
      rejectedBy: 'buyer',
    })
    expect(buyerEvent.options).toEqual({ persistent: true, ...fixture.scope })

    expect(await rejectProposal(fixture, byBuyer.proposalCartId, 'author')).toEqual({
      proposalCartId: byBuyer.proposalCartId,
      status: 'abandoned',
      alreadyResolved: true,
    })

    const byAuthor = await createProposal(fixture)
    await rejectProposal(fixture, byAuthor.proposalCartId, 'author')
    expect(emitted('cart.proposal.rejected').map((event) => event.payload.rejectedBy)).toEqual(['buyer', 'author'])

    const raced = await createProposal(fixture)
    emitCartEventMock.mockClear()
    const outcomes = await Promise.all([
      settle(rejectProposal(fixture, raced.proposalCartId, 'buyer')),
      settle(rejectProposal(fixture, raced.proposalCartId, 'buyer')),
    ])
    for (const outcome of outcomes) expect(outcome.ok).toBe(true)
    expect(emitted('cart.proposal.rejected')).toHaveLength(1)
  })

  it('TC-CART-PROP-16: an expired proposal stays readable through cartService and is not deleted by the expiry sweep', async () => {
    const fixture = await seedFixture()
    const created = await createProposal(fixture)
    await h().orm.em.fork().nativeUpdate(Cart, { id: created.proposalCartId }, { expiresAt: new Date(Date.now() - 1000) })

    const swept = await sweepExpiredProposals(h().orm.em.fork(), { tenantId: fixture.scope.tenantId })

    expect(swept.transitioned).toBe(1)
    expect((await h().readCart(created.proposalCartId)).status).toBe('expired')
    const container: CartServiceContainer = {
      resolve: <T,>(name: string): T => {
        if (name === 'em') return h().orm.em as unknown as T
        throw new Error(`[internal] not registered: ${name}`)
      },
    } as CartServiceContainer
    const lines = await new CartServiceImpl(container).getProposalCartLines({ proposalCartId: created.proposalCartId, ...fixture.scope })
    expect(lines).toEqual([{ productId: fixture.product.productId, variantId: null, quantity: expect.any(String), configuration: null }])
    expect(Number(lines[0].quantity)).toBe(2)
  })

  it('TC-CART-PROP-17: the author is the principal; a trusted re-author keeps that user, and is 403 once the feature is withdrawn', async () => {
    const fixture = await seedFixture()
    const principalCtx = {
      ...h().requestContext(fixture.scope, { rbacService: fixture.rbac.service }),
      auth: { sub: fixture.authorId, tenantId: fixture.scope.tenantId, orgId: fixture.scope.organizationId },
    }
    const first = await h().runInContext<CartProposalCreateInput, CartProposalCreateResult>(
      'cart.proposal.create',
      { targetCartId: fixture.target.cartId, lines: [{ productId: fixture.product.productId, quantity: '1' }], buyerContext: buyerContext() },
      principalCtx,
    )
    const [firstLine] = await h().readActiveLines(first.proposalCartId)
    expect(firstLine.addedByActorId).toBe(fixture.authorId)
    expect(fixture.rbac.calls[0]).toMatchObject({ subject: fixture.authorId, required: [AUTHOR_FEATURE], scope: fixture.scope })
    await rejectProposal(fixture, first.proposalCartId, 'author')

    const reauthored = await createProposal(fixture)
    const [reauthoredLine] = await h().readActiveLines(reauthored.proposalCartId)
    expect(reauthoredLine.addedByActorId).toBe(fixture.authorId)

    fixture.rbac.features.delete(AUTHOR_FEATURE)
    const cartsBefore = await countCarts(fixture.scope)
    expect(expectHttpRejection(await settle(createProposal(fixture))).status).toBe(403)
    expect(await countCarts(fixture.scope)).toBe(cartsBefore)
  })

  it('TC-CART-PROP-19: a product with several variants needs a variantId, and the line is created at the variant price', async () => {
    const fixture = await seedFixture()
    const variants = await h().seedProductWithVariants(fixture.scope, 2)

    const missing = expectHttpRejection(await settle(createProposal(fixture, { lines: [{ productId: variants.productId, quantity: '1' }] })))
    expect(missing.status).toBe(422)
    expect(missing.body.rejectedLines).toEqual([{ productId: variants.productId, variantId: null, reason: 'variant_required' }])

    const created = await createProposal(fixture, {
      lines: [{ productId: variants.productId, variantId: variants.variantIds[1], quantity: '1' }],
    })
    const [line] = await h().readActiveLines(created.proposalCartId)
    expect(line).toMatchObject({ productId: variants.productId, variantId: variants.variantIds[1], priceRowId: variants.variantPriceRowIds[1] })
    expect(Number(line.unitPriceNet)).toBe(21)
  })

  it('refuses a proposal for another tenant’s basket id with 404', async () => {
    const fixture = await seedFixture()
    const other = await seedFixture()

    const outcome = await settle(createProposal({ ...other, target: fixture.target }))

    expect(expectHttpRejection(outcome).status).toBe(404)
    expect(await h().orm.em.fork().count(Cart, { proposedToCartId: fixture.target.cartId })).toBe(0)
    expect(await h().orm.em.fork().count(CartLine, { tenantId: other.scope.tenantId, addedByActorId: other.authorId })).toBe(0)
  })
})
