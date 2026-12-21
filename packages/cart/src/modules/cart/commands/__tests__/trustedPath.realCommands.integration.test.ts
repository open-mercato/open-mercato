import { randomUUID } from 'node:crypto'
import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { restoreMoney } from '@open-mercato/shared/lib/money'
import { Cart } from '../../data/entities'
import type { CartCreateCommandInput, CartCreateResult, CartRepriceInput } from '../cart'
import type { CartLinesAddInput, CartLinesBulkAddInput } from '../lines'
import type { CartLockInput, CartLockResult } from '../lock'
import '../cart'
import '../lines'
import '../lock'
import {
  cartRacesRunAgainstPostgres,
  createRecordingActionLogService,
  expectFulfilled,
  expectHttpRejection,
  startCartRaceHarness,
  track,
  type CartRaceHarness,
  type HarnessContextServices,
  type SeededProduct,
  type TenantScope,
} from './support/cartCommandRaceHarness'

// Cart spec §14 `TC-CART-TRUST-01…05` (slice CA2b, D-R5-19/D-R5-22/D-R5-CA16/D-R5-CA19): the
// trusted `cart.create` path and the pay-link `unit_price_override`, driven through the real
// command bus against PostgreSQL. `storeContextService` is a stub per case (absent, without
// `resolveForBuyer`, resolving, refusing), the four rows of the §6a.4 absence table.

const describeWithPostgres = cartRacesRunAgainstPostgres ? describe : describe.skip

const PAY_LINK_REASON = 'checkout.pay_link:link-trust-01'

function payLinkInput(overrides: Record<string, unknown> = {}): CartCreateCommandInput {
  return {
    channel: 'pay_link',
    storeId: null,
    salesChannelId: null,
    currencyCode: 'USD',
    locale: 'en-US',
    taxMode: 'net',
    customerId: null,
    customerUserId: null,
    email: null,
    ...overrides,
  } as CartCreateCommandInput
}

function usd(amount: string) {
  return restoreMoney({ amount, currencyCode: 'USD', currencyDecimalPlaces: 2 })
}

const grantingRbac = { userHasAllFeatures: async () => true }

describeWithPostgres('cart trusted path (real commands, PostgreSQL) — TC-CART-TRUST-01…05', () => {
  let harness: CartRaceHarness | undefined

  function current(): CartRaceHarness {
    if (!harness) throw new Error('[internal] cart race harness is not started')
    return harness
  }

  beforeAll(async () => {
    harness = await startCartRaceHarness('cart-trusted-path')
  }, 120_000)

  afterEach(async () => {
    expect(await current().releaseAll()).toEqual([])
  }, 30_000)

  afterAll(async () => {
    await harness?.close()
  }, 60_000)

  function runSystem<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope, services?: HarnessContextServices): Promise<TResult> {
    const trusted = current().systemContext(scope, PAY_LINK_REASON, services)
    return current().runInContext<TInput, TResult>(commandId, input, trusted.ctx, trusted.metadata)
  }

  function runStaff<TInput, TResult>(commandId: string, input: TInput, scope: TenantScope, services?: HarnessContextServices): Promise<TResult> {
    const ctx: CommandRuntimeContext = current().requestContext(scope, { rbacService: grantingRbac, ...services })
    return current().runInContext<TInput, TResult>(commandId, input, ctx)
  }

  async function countCarts(scope: TenantScope): Promise<number> {
    return current().orm.em.fork().count(Cart, { tenantId: scope.tenantId })
  }

  async function addLine(scope: TenantScope, cartId: string, product: SeededProduct, extra: Partial<CartLinesAddInput> = {}) {
    return runSystem<CartLinesAddInput, unknown>('cart.lines.add', {
      ...scope,
      cartId,
      productId: product.productId,
      quantity: '2',
      addedByActorType: 'system',
      ...extra,
    }, scope)
  }

  function expectGuestCart(cart: Cart) {
    expect(cart.channel).toBe('pay_link')
    expect(cart.customerId).toBeNull()
    expect(cart.customerUserId).toBeNull()
    expect(cart.priceKindId).toBeNull()
    expect(cart.customerIds).toEqual([])
    expect(cart.customerGroupIds).toEqual([])
    expect(cart.buyerDigest).toBe('')
  }

  it('TC-CART-TRUST-01: a system context creates a pay_link cart, and the override line keeps its price across a re-price', async () => {
    const scope = current().newTenant()
    const overridden = await current().seedPricedProduct(scope)
    const plain = await current().seedPricedProduct(scope)
    const audit = createRecordingActionLogService()

    const created = await runSystem<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput(), scope, { actionLogService: audit.service })
    await addLine(scope, created.cartId, overridden, { unitPriceOverride: { amount: usd('25.00'), basis: 'gross' } })
    await addLine(scope, created.cartId, plain)
    await current().run<CartRepriceInput, unknown>('cart.reprice', { cartId: created.cartId, ...scope, trigger: 'stale_snapshot' }, scope)

    expectGuestCart(await current().readCart(created.cartId))
    const lines = await current().readActiveLines(created.cartId)
    const overrideLine = lines.find((line) => line.productId === overridden.productId)!
    const plainLine = lines.find((line) => line.productId === plain.productId)!
    expect(overrideLine.unitPriceOverrideBasis).toBe('gross')
    expect(overrideLine.unitPriceOverride?.currencyCode).toBe('USD')
    expect(Number(overrideLine.unitPriceOverride?.amount)).toBe(25)
    expect(Number(overrideLine.unitPriceGross)).toBe(25)
    expect(Number(overrideLine.unitPriceNet)).toBe(20.83)
    expect(Number(overrideLine.taxRate)).toBe(20)
    expect(overrideLine.priceRowId).toBeNull()
    expect(overrideLine.priceKindId).toBeNull()
    expect(Number(plainLine.unitPriceNet)).toBe(10)
    expect(plainLine.priceRowId).toBe(plain.baseTierRowId)
    expect(plainLine.unitPriceOverride ?? null).toBeNull()

    const createEntry = audit.entries.find((entry) => entry.commandId === 'cart.create')
    expect(createEntry).toBeDefined()
    expect(createEntry?.actorUserId).toBeUndefined()
    expect(createEntry?.context).toMatchObject({ systemActor: 'system:trusted-context', reason: PAY_LINK_REASON })
  })

  it.each(['storefront', 'pos', 'agent', 'api'] as const)('TC-CART-TRUST-02: a system context cannot create a %s cart', async (channel) => {
    const scope = current().newTenant()
    const rejection = expectHttpRejection(await track(runSystem('cart.create', payLinkInput({ channel }), scope)).settled)
    expect([400, 403]).toContain(rejection.status)
    expect(await countCarts(scope)).toBe(0)
  })

  it('TC-CART-TRUST-02: only a system context on a pay_link cart may set unitPriceOverride; .bulkAdd refuses it', async () => {
    const scope = current().newTenant()
    const product = await current().seedPricedProduct(scope)
    const payLink = await runSystem<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput(), scope)
    const apiCart = await runStaff<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput({ channel: 'api' }), scope)
    const override = { amount: usd('5.00'), basis: 'net' as const }

    const staffOnPayLink = await track(runStaff<CartLinesAddInput, unknown>('cart.lines.add', {
      ...scope, cartId: payLink.cartId, productId: product.productId, quantity: '1', addedByActorType: 'rep', unitPriceOverride: override,
    }, scope)).settled
    expect(expectHttpRejection(staffOnPayLink).status).toBe(403)

    const systemOnApi = await track(addLine(scope, apiCart.cartId, product, { unitPriceOverride: override })).settled
    expect(expectHttpRejection(systemOnApi).status).toBe(403)

    const bulk = await track(runSystem<CartLinesBulkAddInput, unknown>('cart.lines.bulkAdd', {
      ...scope,
      cartId: payLink.cartId,
      addedByActorType: 'system',
      lines: [{ productId: product.productId, quantity: '1', unitPriceOverride: override } as unknown as CartLinesBulkAddInput['lines'][number]],
    }, scope)).settled
    expect(expectHttpRejection(bulk).status).toBe(400)

    expect(await current().readActiveLines(payLink.cartId)).toEqual([])
    expect(await current().readActiveLines(apiCart.cartId)).toEqual([])
  })

  it('TC-CART-TRUST-03: a trusted api cart for a customerUserId stores the resolved person, company, groups and price kind', async () => {
    const scope = current().newTenant()
    const personId = randomUUID()
    const companyId = randomUUID()
    const groupId = randomUUID()
    const priceKindId = randomUUID()
    const customerUserId = randomUUID()
    const resolveForBuyer = jest.fn(async () => ({
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      storeId: null,
      customerId: companyId,
      customerIds: [personId, companyId],
      customerUserId,
      customerGroupIds: [groupId],
      priceKindId,
      taxMode: 'net' as const,
      currencyCode: null,
      buyerDigest: 'trust-03-digest',
    }))

    const resolved = await runStaff<CartCreateCommandInput, CartCreateResult>(
      'cart.create',
      payLinkInput({ channel: 'api', customerUserId }),
      scope,
      { storeContextService: { resolveForBuyer } },
    )
    const resolvedCart = await current().readCart(resolved.cartId)
    expect(resolvedCart.customerIds).toEqual([personId, companyId])
    expect(resolvedCart.customerGroupIds).toEqual([groupId])
    expect(resolvedCart.priceKindId).toBe(priceKindId)
    expect(resolvedCart.customerId).toBe(companyId)
    expect(resolvedCart.buyerDigest).toBe('trust-03-digest')

    const fallback = await runStaff<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput({ channel: 'api', customerId: companyId }), scope)
    const fallbackCart = await current().readCart(fallback.cartId)
    expect(fallbackCart.customerIds).toEqual([companyId])
    expect(fallbackCart.customerGroupIds).toEqual([])
    expect(fallbackCart.priceKindId).toBeNull()
  })

  const guestCases: Array<[string, HarnessContextServices | undefined, Record<string, unknown>]> = [
    ['no customer session (no identity passed)', { storeContextService: { resolveForBuyer: async () => { throw new Error('[internal] must not be called') } } }, {}],
    ['storeContextService not registered', undefined, { customerUserId: randomUUID() }],
    ['a service without resolveForBuyer', { storeContextService: { resolve: async () => null } }, { customerUserId: randomUUID() }],
    ['a refused resolveForBuyer call', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(403, 'buyer_out_of_scope') } } }, { customerUserId: randomUUID() }],
  ]

  it.each(guestCases)('TC-CART-TRUST-04: %s yields a guest pay_link cart priced at the channel price', async (_label, services, identity) => {
    const scope = current().newTenant()
    const product = await current().seedPricedProduct(scope)

    const created = await runSystem<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput(identity), scope, services)
    await addLine(scope, created.cartId, product)

    expectGuestCart(await current().readCart(created.cartId))
    const [line] = await current().readActiveLines(created.cartId)
    expect(Number(line.unitPriceNet)).toBe(10)
    expect(line.priceRowId).toBe(product.baseTierRowId)
  })

  it('TC-CART-TRUST-05: an api cart naming a buyer keeps the trusted input when the service is not registered', async () => {
    const scope = current().newTenant()
    const customerId = randomUUID()
    const created = await runStaff<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput({ channel: 'api', customerId }), scope)
    const cart = await current().readCart(created.cartId)
    expect(cart.customerIds).toEqual([customerId])
    expect(cart.customerGroupIds).toEqual([])
  })

  const refusedCases: Array<[string, HarnessContextServices, number, string]> = [
    ['a service without resolveForBuyer', { storeContextService: { resolve: async () => null } }, 503, 'buyer_resolution_unavailable'],
    ['buyer_out_of_scope', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(403, 'buyer_out_of_scope') } } }, 403, 'buyer_out_of_scope'],
    ['store_out_of_scope', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(403, 'store_out_of_scope') } } }, 403, 'store_out_of_scope'],
    ['store_misconfigured', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(503, 'store_misconfigured') } } }, 503, 'store_misconfigured'],
  ]

  it.each(refusedCases)('TC-CART-TRUST-05: %s refuses the api cart and persists nothing', async (_label, services, status, code) => {
    const scope = current().newTenant()
    const outcome = await track(runStaff('cart.create', payLinkInput({ channel: 'api', customerUserId: randomUUID() }), scope, services)).settled

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.error).not.toBeInstanceOf(StorefrontResolutionError)
    expect(expectHttpRejection(outcome)).toEqual({ status, body: { error: `[internal] ${code}`, code } })
    expect(await countCarts(scope)).toBe(0)
  })

  it('N1: a system context naming another tenant in the input is refused before anything is persisted', async () => {
    const scope = current().newTenant()
    const outcome = await track(runSystem('cart.create', payLinkInput({ tenantId: randomUUID() }), scope)).settled
    expect(expectHttpRejection(outcome).status).toBe(403)
    expect(await countCarts(scope)).toBe(0)
    expectFulfilled(await track(runSystem('cart.create', payLinkInput({ tenantId: scope.tenantId }), scope)).settled)
  })
  describe('TC-CART-TRUST-06: a fresh lock of an api cart with a buyer refreshes its identity', () => {
    async function apiCartWithBuyer(scope: TenantScope, buyer: Record<string, unknown>, services?: HarnessContextServices) {
      const product = await current().seedPricedProduct(scope)
      const created = await runStaff<CartCreateCommandInput, CartCreateResult>('cart.create', payLinkInput({ channel: 'api', ...buyer }), scope, services)
      await runStaff<CartLinesAddInput, unknown>('cart.lines.add', {
        ...scope, cartId: created.cartId, productId: product.productId, quantity: '1', addedByActorType: 'rep',
      }, scope)
      return created.cartId
    }

    function lockInput(scope: TenantScope, cartId: string): CartLockInput {
      return { cartId, ...scope, checkoutSessionId: `session-trust-06-${cartId}`, checkoutAttempt: 1 }
    }

    it('locks with the stored identity when the service is not registered', async () => {
      const scope = current().newTenant()
      const customerId = randomUUID()
      const cartId = await apiCartWithBuyer(scope, { customerId })
      const result = await runStaff<CartLockInput, CartLockResult>('cart.lock', lockInput(scope, cartId), scope)
      expect(result.cart.status).toBe('locked')
      const cart = await current().readCart(cartId)
      expect(cart.customerIds).toEqual([customerId])
      expect(cart.checkoutAttempt).toBe(1)
    })

    const refusals: Array<[string, HarnessContextServices, number, string]> = [
      ['a service without resolveForBuyer', { storeContextService: { resolve: async () => null } }, 503, 'buyer_resolution_unavailable'],
      ['a refused refresh', { storeContextService: { resolveForBuyer: async () => { throw new StorefrontResolutionError(403, 'buyer_out_of_scope') } } }, 409, 'cart_buyer_unresolvable'],
    ]

    it.each(refusals)('%s refuses the lock, the cart stays active and nothing is written', async (_label, services, status, code) => {
      const scope = current().newTenant()
      const cartId = await apiCartWithBuyer(scope, { customerId: randomUUID() })
      const before = await current().readCart(cartId)

      const outcome = await track(runStaff('cart.lock', lockInput(scope, cartId), scope, services)).settled

      expect(expectHttpRejection(outcome)).toEqual({ status, body: { error: `[internal] ${code}`, code } })
      const after = await current().readCart(cartId)
      expect(after.status).toBe('active')
      expect(after.checkoutSessionId ?? null).toBeNull()
      expect(after.checkoutAttempt ?? null).toBeNull()
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime())
      expect(after.customerIds).toEqual(before.customerIds)
    })

    it('passes customerUserId alone and re-prices with the refreshed buyer', async () => {
      const scope = current().newTenant()
      const personId = randomUUID()
      const companyId = randomUUID()
      const customerUserId = randomUUID()
      const resolvedFor = (priceKindId: string | null, groups: string[]) => async () => ({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        storeId: null,
        customerId: companyId,
        customerIds: [personId, companyId],
        customerUserId,
        customerGroupIds: groups,
        priceKindId,
        taxMode: 'net' as const,
        currencyCode: null,
        buyerDigest: `digest-${groups.length}`,
      })
      const cartId = await apiCartWithBuyer(scope, { customerUserId }, { storeContextService: { resolveForBuyer: resolvedFor(null, []) } })
      const refreshedGroup = randomUUID()
      const resolveForBuyer = jest.fn(resolvedFor(null, [refreshedGroup]))

      const result = await runStaff<CartLockInput, CartLockResult>('cart.lock', lockInput(scope, cartId), scope, { storeContextService: { resolveForBuyer } })

      expect(result.cart.status).toBe('locked')
      expect(resolveForBuyer).toHaveBeenCalledWith({ tenantId: scope.tenantId, organizationId: scope.organizationId, customerUserId })
      const cart = await current().readCart(cartId)
      expect(cart.customerGroupIds).toEqual([refreshedGroup])
      expect(cart.buyerDigest).toBe('digest-1')
      expect(cart.customerIds).toEqual([personId, companyId])
    })
  })
})

