jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

const mockLoggerWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger: Record<string, unknown> = {
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }
  logger.child = () => logger
  return { createLogger: () => logger }
})

type FakeCartRow = Record<string, unknown>

let seededCartPromotionApplications: FakeCartRow[] = []

function matchesWhere(row: FakeCartRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date) && '$in' in (value as object)) {
      return ((value as { $in: unknown[] }).$in).includes(row[key])
    }
    return row[key] === value
  })
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === CartLine) return seededCartLines.find((row) => matchesWhere(row, where)) ?? null
  return seededCarts.find((row) => matchesWhere(row, where)) ?? null
})

const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === CartLine) return seededCartLines.filter((row) => matchesWhere(row, where))
  if (entity === Cart) return seededCarts.filter((row) => matchesWhere(row, where))
  if (entity === CartPromotionApplication) return seededCartPromotionApplications.filter((row) => matchesWhere(row, where))
  // `lib/reprice.ts`'s per-line `CatalogProductPrice` row fetch (and the promotions phase's
  // own `CatalogProduct`/`CatalogProductVariant` gift-line lookups) are irrelevant to these
  // command-level tests — the `catalogBuyerPricingService.resolveLinePrice` mock these tests
  // supply ignores its `rows` argument entirely, so an empty array is harmless here.
  return []
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandBus, CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { StorefrontResolutionError } from '@open-mercato/ecommerce/modules/ecommerce/lib/storeContext'
import { Cart, CartLine, CartPromotionApplication } from '../../data/entities'
import { hashCartToken } from '../../lib/token'
import type { ResolvedCartRouteContext } from '../../lib/routeContext'
import { emitCartEvent as mockedEmitCartEvent } from '../../events'
import type {
  CartCreateCommandInput,
  CartCreateResult,
  CartGetInput,
  CartGetResult,
  CartRepriceInput,
  CartRepriceResult,
} from '../cart'
import { CART_READ_REPRICE_LOCK_WAIT_MS, repriceCartCommand } from '../cart'
import { CartLineMutationLockTimeoutError, isCartLineMutationLockTimeoutError } from '../../lib/lineMutationLock'
import '../cart'

const emitCartEventMock = mockedEmitCartEvent as jest.Mock

const TENANT_ID = 'tenant-cart-1'
const ORG_ID = 'org-cart-1'

let seededCarts: FakeCartRow[] = []
let seededCartLines: FakeCartRow[] = []

function makeRouteContext(overrides: Partial<ResolvedCartRouteContext> = {}): ResolvedCartRouteContext {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    storeId: 'store-1',
    channel: 'storefront',
    assortmentScope: null,
    buyerDigest: 'digest-1',
    customerId: null,
    customerIds: [],
    customerGroupIds: [],
    customerUserId: null,
    currencyCode: 'USD',
    locale: 'en-US',
    taxMode: 'gross',
    salesChannelId: 'sales-channel-1',
    priceKindId: null,
    ...overrides,
  }
}

function makeEm() {
  let created: FakeCartRow | null = null
  let createCounter = 0
  const em: any = {
    fork: jest.fn(),
    find: jest.fn(async () => []),
    create: jest.fn((_ctor: unknown, data: FakeCartRow) => {
      createCounter += 1
      created = { id: `generated-id-${createCounter}`, ...data }
      return created
    }),
    persist: jest.fn(),
    remove: jest.fn(),
    flush: jest.fn(async () => undefined),
    // `cart.reprice` wraps its phases in `withAtomicFlush(em, phases, { transaction: true })`
    // (§3.1a) — these three are the minimal surface that code path needs on a fake
    // EntityManager, matching the precedent other command test suites in this codebase use
    // (e.g. `customers/commands/__tests__/deals.stage-transitions.test.ts`).
    begin: jest.fn(async () => {
      em.inTransaction = true
    }),
    commit: jest.fn(async () => {
      em.inTransaction = false
    }),
    rollback: jest.fn(async () => {
      em.inTransaction = false
    }),
    inTransaction: false,
    isInTransaction: jest.fn(() => em.inTransaction),
    // `cart.reprice` takes `cart:lines:<cartId>` (§8.1) and re-reads the cart under it; the
    // fake row is the same object `findOneWithDecryption` returned, so `refresh` is a no-op.
    execute: jest.fn(async () => [{ locked: true }]),
    refresh: jest.fn(async (row: FakeCartRow) => row),
  }
  em.fork.mockReturnValue(em)
  return { em, getCreated: () => created }
}

function makeDataEngine() {
  return {
    setCustomFields: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => {}),
  }
}

function makeResolvedLinePrice(overrides: Record<string, unknown> = {}) {
  return {
    priceRow: { id: 'price-row-2' },
    amountNet: 8,
    amountGross: 9.6,
    taxRatePercent: 20,
    priceIsPromotional: false,
    currentTier: { minQuantity: 10, maxQuantity: null, amountNet: 8, amountGross: 9.6 },
    nextTier: null,
    tiers: [],
    ...overrides,
  }
}

function makeSalesCalculationService(overrides: Record<string, unknown> = {}) {
  return {
    calculateLine: jest.fn(async ({ line }: any) => ({
      line,
      netAmount: Number(line.quantity) * (line.unitPriceNet ?? 0),
      grossAmount: Number(line.quantity) * (line.unitPriceGross ?? 0),
      taxAmount: 0,
      discountAmount: 0,
      adjustments: [],
    })),
    calculateDocumentTotals: jest.fn(async () => ({
      kind: 'quote',
      currencyCode: 'USD',
      lines: [],
      adjustments: [],
      totals: {
        subtotalNetAmount: 16,
        subtotalGrossAmount: 19.2,
        discountTotalAmount: 0,
        taxTotalAmount: 3.2,
        grandTotalNetAmount: 16,
        grandTotalGrossAmount: 19.2,
      },
      metadata: {},
    })),
    ...overrides,
  }
}

/**
 * Minimal fake `CommandBus` used by `cart.get`'s trigger-driven delegation test: resolves
 * `cart.reprice` by calling the REAL registered handler's `execute` directly, rather than
 * standing up the full `CommandBus` machinery (interceptors, audit logging, etc.) this
 * module's command tests have never needed — same reasoning `commands/claims.ts`-style
 * nested command calls use in production, just inlined for the test.
 */
function makeFakeCommandBus(): CommandBus {
  return {
    execute: jest.fn(async (id: string, options: { input: unknown; ctx: CommandRuntimeContext }) => {
      if (id === 'cart.reprice') {
        const result = await repriceCartCommand.execute(options.input as CartRepriceInput, options.ctx)
        return { result }
      }
      throw new Error(`Unexpected command id in fake CommandBus: ${id}`)
    }),
  } as unknown as CommandBus
}

function makeDefaultPromotionsService() {
  return { evaluate: jest.fn(async () => ({ appliedPromotions: [] })) }
}

/**
 * Step 7.4 — default-visible: every requested product resolves to an unrestricted catalog
 * record, so a test that never cares about §6a.2's whole-cart re-visibility pass does not
 * have to opt in to one. Before this step this default was dead code for `cart.test.ts`
 * (nothing here ever called `catalogScopedProductService` — only the gift-line check did,
 * and no test here exercises a promotion effect) — safe to change with no existing-test
 * impact.
 */
function makeDefaultCatalogScopedProductService() {
  return {
    loadScopedProducts: jest.fn(async (_em: unknown, ids: string[]) => {
      const result = new Map<string, { id: string; categoryIds: string[]; tagIds: string[]; isActive: boolean }>()
      for (const id of ids) result.set(id, { id, categoryIds: [], tagIds: [], isActive: true })
      return result
    }),
  }
}

function makeCtx(opts: {
  em: unknown
  dataEngine: unknown
  rbacService?: unknown
  catalogBuyerPricingService?: unknown
  salesCalculationService?: unknown
  commandBus?: unknown
  promotionsService?: unknown
  catalogScopedProductService?: unknown
  auth?: CommandRuntimeContext['auth']
  selectedOrganizationId?: string | null
  storeContextService?: unknown
  systemActor?: boolean
  tenantId?: string | null
}): CommandRuntimeContext {
  const registerCalls: unknown[] = []
  return {
    container: {
      resolve: (token: string): any => {
        if (token === 'em') return opts.em
        if (token === 'dataEngine') return opts.dataEngine
        if (token === 'rbacService') return opts.rbacService ?? null
        if (token === 'catalogBuyerPricingService') {
          return opts.catalogBuyerPricingService ?? { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
        }
        if (token === 'salesCalculationService') return opts.salesCalculationService ?? makeSalesCalculationService()
        if (token === 'commandBus') return opts.commandBus ?? makeFakeCommandBus()
        // Step 7.1 — `cart.reprice` registers `auth` on its own container before resolving
        // this (`lib/promotions-service.ts`'s `resolvePromotionsServiceScope` convention);
        // a fake container just needs the token to resolve, never reads `auth` itself.
        if (token === 'promotionsService') return opts.promotionsService ?? makeDefaultPromotionsService()
        if (token === 'catalogScopedProductService') return opts.catalogScopedProductService ?? makeDefaultCatalogScopedProductService()
        if (token === 'storeContextService') return opts.storeContextService
        if (token === 'customerGroupsService') return undefined
        throw new Error(`Unexpected DI token: ${token}`)
      },
      register: jest.fn((...args: unknown[]) => {
        registerCalls.push(args)
      }),
    } as any,
    auth: opts.auth ?? null,
    selectedOrganizationId: opts.selectedOrganizationId ?? null,
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
    ...(opts.systemActor !== undefined ? { systemActor: opts.systemActor } : {}),
    ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
  }
}

function makeCartFixture(overrides: Partial<FakeCartRow> = {}): FakeCartRow {
  const now = new Date('2026-01-01T00:00:00.000Z')
  return {
    id: 'cart-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: 'seeded-token-hash',
    storeId: 'store-1',
    channel: 'storefront',
    kind: 'basket',
    status: 'active',
    currencyCode: 'USD',
    locale: 'en-US',
    customerId: null,
    customerIds: [],
    customerUserId: null,
    customerGroupIds: [],
    priceKindId: null,
    taxMode: 'gross',
    email: null,
    note: null,
    buyerDigest: 'digest-1',
    assortmentScopeHash: null,
    totals: {
      subtotalNetAmount: 0,
      subtotalGrossAmount: 0,
      discountTotalAmount: 0,
      taxTotalAmount: 0,
      grandTotalNetAmount: 0,
      grandTotalGrossAmount: 0,
    },
    totalsComputedAt: now,
    promotionEffects: null,
    requiresApproval: false,
    approvalId: null,
    metadata: null,
    salesChannelId: null,
    lastActivityAt: now,
    lastPriceChangeAt: null,
    lockedAt: null,
    lockExpiresAt: null,
    checkoutSessionId: null,
    resolvedAt: null,
    expiresAt: new Date('2026-01-08T00:00:00.000Z'),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('cart.create', () => {
  afterEach(() => {
    jest.clearAllMocks()
    seededCarts = []
  })

  it('storefront path produces an active, basket-kind cart with a real token whose hash matches the persisted tokenHash', async () => {
    const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
    expect(handler).toBeDefined()

    const { em, getCreated } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const result = await handler!.execute({ routeContext: makeRouteContext() }, ctx)

    expect(result.channel).toBe('storefront')
    expect(result.token).toBeTruthy()

    const created = getCreated()
    expect(created).not.toBeNull()
    expect(created!.status).toBe('active')
    expect(created!.kind).toBe('basket')
    expect(created!.channel).toBe('storefront')
    expect(created!.tokenHash).toBe(hashCartToken(result.token))
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledTimes(1)
  })

  it('authenticated path with the matching feature succeeds for a non-storefront channel', async () => {
    const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
    const { em, getCreated } = makeEm()
    const dataEngine = makeDataEngine()
    const userHasAllFeatures = jest.fn(async () => true)
    const ctx = makeCtx({
      em,
      dataEngine,
      rbacService: { userHasAllFeatures },
      auth: { sub: 'staff-user-1', tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
    })

    const result = await handler!.execute(
      {
        channel: 'pos',
        storeId: null,
        salesChannelId: null,
        currencyCode: 'USD',
        locale: 'en-US',
        taxMode: 'gross',
        customerId: null,
        customerUserId: null,
        email: null,
      },
      ctx,
    )

    expect(result.channel).toBe('pos')
    expect(userHasAllFeatures).toHaveBeenCalledWith('staff-user-1', ['cart.channel.pos'], {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
    expect(getCreated()!.channel).toBe('pos')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('authenticated path without the matching feature is rejected and persists nothing', async () => {
    const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
    const { em, getCreated } = makeEm()
    const dataEngine = makeDataEngine()
    const userHasAllFeatures = jest.fn(async () => false)
    const ctx = makeCtx({
      em,
      dataEngine,
      rbacService: { userHasAllFeatures },
      auth: { sub: 'staff-user-1', tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
    })

    let captured: unknown
    try {
      await handler!.execute(
        {
          channel: 'pos',
          storeId: null,
          salesChannelId: null,
          currencyCode: 'USD',
          locale: 'en-US',
          taxMode: 'gross',
          customerId: null,
          customerUserId: null,
          email: null,
        },
        ctx,
      )
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(403)
    expect(getCreated()).toBeNull()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  describe('authenticated path — §6a.4/D-R5-22 trusted buyer-identity fill', () => {
    const TRUSTED_PERSON_ID = 'bbbbbbbb-0000-4000-8000-000000000002'
    const TRUSTED_COMPANY_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
    const TRUSTED_CUSTOMER_USER_ID = 'cccccccc-0000-4000-8000-000000000003'
    const TRUSTED_GROUP_ID = 'dddddddd-0000-4000-8000-000000000004'
    const TRUSTED_PRICE_KIND_ID = 'eeeeeeee-0000-4000-8000-000000000005'
    const TRUSTED_STORE_ID = 'ffffffff-0000-4000-8000-000000000006'

    function makeTrustedInput(overrides: Record<string, unknown> = {}): CartCreateCommandInput {
      return {
        channel: 'api',
        storeId: null,
        salesChannelId: null,
        currencyCode: 'USD',
        locale: 'en-US',
        taxMode: 'gross',
        customerId: null,
        customerUserId: null,
        email: null,
        ...overrides,
      } as CartCreateCommandInput
    }

    function makeResolvedIdentity(overrides: Record<string, unknown> = {}) {
      return {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        storeId: null,
        customerId: TRUSTED_COMPANY_ID,
        customerIds: [TRUSTED_PERSON_ID, TRUSTED_COMPANY_ID],
        customerUserId: TRUSTED_CUSTOMER_USER_ID,
        customerGroupIds: [TRUSTED_GROUP_ID],
        priceKindId: TRUSTED_PRICE_KIND_ID,
        taxMode: 'net' as const,
        currencyCode: 'PLN',
        buyerDigest: 'resolved-buyer-digest',
        assortmentScope: { catalogIds: ['catalog-1'] },
        ...overrides,
      }
    }

    function makeStaffCtx(em: unknown, storeContextService?: unknown) {
      return makeCtx({
        em,
        dataEngine: makeDataEngine(),
        rbacService: { userHasAllFeatures: jest.fn(async () => true) },
        storeContextService,
        auth: { sub: 'api-key-1', tenantId: TENANT_ID, orgId: ORG_ID },
        selectedOrganizationId: ORG_ID,
      })
    }

    async function captureError(run: () => Promise<unknown>): Promise<unknown> {
      try {
        await run()
      } catch (error) {
        return error
      }
      throw new Error('[internal] expected the command to throw')
    }

    afterEach(() => {
      mockLoggerWarn.mockReset()
    })

    it('fills customerIds/customerGroupIds/priceKindId/taxMode/buyerDigest from resolveForBuyer and keeps the caller currency', async () => {
      const resolveForBuyer = jest.fn(async () => makeResolvedIdentity())
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(
        makeTrustedInput({ customerUserId: TRUSTED_CUSTOMER_USER_ID, currencyCode: 'EUR' }),
        makeStaffCtx(em, { resolveForBuyer }),
      )

      expect(resolveForBuyer).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        customerUserId: TRUSTED_CUSTOMER_USER_ID,
      })
      const created = getCreated()!
      expect(created.customerId).toBe(TRUSTED_COMPANY_ID)
      expect(created.customerIds).toEqual([TRUSTED_PERSON_ID, TRUSTED_COMPANY_ID])
      expect(created.customerUserId).toBe(TRUSTED_CUSTOMER_USER_ID)
      expect(created.customerGroupIds).toEqual([TRUSTED_GROUP_ID])
      expect(created.priceKindId).toBe(TRUSTED_PRICE_KIND_ID)
      expect(created.taxMode).toBe('net')
      expect(created.buyerDigest).toBe('resolved-buyer-digest')
      expect(created.currencyCode).toBe('EUR')
      expect(created.assortmentScopeHash).toBeNull()
    })

    it('passes the cart store and the named customer to resolveForBuyer, and keeps the caller tax mode when none resolves', async () => {
      const resolveForBuyer = jest.fn(async () => makeResolvedIdentity({ taxMode: null }))
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(
        makeTrustedInput({ storeId: TRUSTED_STORE_ID, customerId: TRUSTED_COMPANY_ID, taxMode: 'gross' }),
        makeStaffCtx(em, { resolveForBuyer }),
      )

      expect(resolveForBuyer).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        storeId: TRUSTED_STORE_ID,
        customerId: TRUSTED_COMPANY_ID,
      })
      expect(getCreated()!.taxMode).toBe('gross')
    })

    it('api: falls back to the trusted input when storeContextService is not registered', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(makeTrustedInput({ customerId: TRUSTED_COMPANY_ID }), makeStaffCtx(em))

      const created = getCreated()!
      expect(created.customerId).toBe(TRUSTED_COMPANY_ID)
      expect(created.customerIds).toEqual([TRUSTED_COMPANY_ID])
      expect(created.customerGroupIds).toEqual([])
      expect(created.priceKindId).toBeNull()
      expect(created.taxMode).toBe('gross')
      expect(created.buyerDigest).toBe('')
    })

    it('api: answers 503 buyer_resolution_unavailable and persists nothing when the service has no resolveForBuyer', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() =>
        handler!.execute(makeTrustedInput({ customerId: TRUSTED_COMPANY_ID }), makeStaffCtx(em, { resolve: jest.fn() })),
      )

      expect(isCrudHttpError(error)).toBe(true)
      expect((error as CrudHttpError).status).toBe(503)
      expect((error as CrudHttpError).body).toEqual({
        error: '[internal] buyer_resolution_unavailable',
        code: 'buyer_resolution_unavailable',
      })
      expect(getCreated()).toBeNull()
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('api: maps a resolveForBuyer refusal to its own status and code, logs it, and persists nothing', async () => {
      const resolveForBuyer = jest.fn(async () => {
        throw new StorefrontResolutionError(403, 'buyer_out_of_scope')
      })
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() =>
        handler!.execute(makeTrustedInput({ customerUserId: TRUSTED_CUSTOMER_USER_ID }), makeStaffCtx(em, { resolveForBuyer })),
      )

      expect(error).not.toBeInstanceOf(StorefrontResolutionError)
      expect(isCrudHttpError(error)).toBe(true)
      expect((error as CrudHttpError).status).toBe(403)
      expect((error as CrudHttpError).body).toEqual({ error: '[internal] buyer_out_of_scope', code: 'buyer_out_of_scope' })
      expect(getCreated()).toBeNull()
      expect(em.flush).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('refused'),
        expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID, channel: 'api', code: 'buyer_out_of_scope' }),
      )
    })

    it('api: lets a non-refusal error from resolveForBuyer propagate unchanged', async () => {
      const failure = new Error('[internal] database down')
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() =>
        handler!.execute(
          makeTrustedInput({ customerId: TRUSTED_COMPANY_ID }),
          makeStaffCtx(em, { resolveForBuyer: jest.fn(async () => { throw failure }) }),
        ),
      )

      expect(error).toBe(failure)
      expect(getCreated()).toBeNull()
    })

    it('pos follows the api row: a refusal keeps its own status and code', async () => {
      const resolveForBuyer = jest.fn(async () => {
        throw new StorefrontResolutionError(404, 'store_not_found')
      })
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() =>
        handler!.execute(
          makeTrustedInput({ channel: 'pos', storeId: TRUSTED_STORE_ID, customerId: TRUSTED_COMPANY_ID }),
          makeStaffCtx(em, { resolveForBuyer }),
        ),
      )

      expect((error as CrudHttpError).status).toBe(404)
      expect((error as CrudHttpError).body).toEqual({ error: '[internal] store_not_found', code: 'store_not_found' })
      expect(getCreated()).toBeNull()
    })

    it('a trusted cart naming no buyer never calls resolveForBuyer', async () => {
      const resolveForBuyer = jest.fn()
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(makeTrustedInput(), makeStaffCtx(em, { resolveForBuyer }))

      expect(resolveForBuyer).not.toHaveBeenCalled()
      const created = getCreated()!
      expect(created.customerId).toBeNull()
      expect(created.customerIds).toEqual([])
      expect(created.customerGroupIds).toEqual([])
      expect(created.priceKindId).toBeNull()
      expect(created.buyerDigest).toBe('')
    })
  })

  describe('trusted systemActor path — D-R5-19/R22', () => {
    const PAY_LINK_CUSTOMER_ID = 'aaaaaaaa-0000-4000-8000-0000000000a1'
    const PAY_LINK_CUSTOMER_USER_ID = 'cccccccc-0000-4000-8000-0000000000c1'

    function makePayLinkInput(overrides: Record<string, unknown> = {}): CartCreateCommandInput {
      return {
        channel: 'pay_link',
        storeId: null,
        salesChannelId: null,
        currencyCode: 'USD',
        locale: 'en-US',
        taxMode: 'net',
        customerId: PAY_LINK_CUSTOMER_ID,
        customerUserId: PAY_LINK_CUSTOMER_USER_ID,
        email: null,
        ...overrides,
      } as CartCreateCommandInput
    }

    function makeSystemCtx(em: unknown, opts: { storeContextService?: unknown; rbacService?: unknown; tenantId?: string | null } = {}) {
      return makeCtx({
        em,
        dataEngine: makeDataEngine(),
        rbacService: opts.rbacService,
        storeContextService: opts.storeContextService,
        auth: null,
        selectedOrganizationId: ORG_ID,
        systemActor: true,
        tenantId: opts.tenantId === undefined ? TENANT_ID : opts.tenantId,
      })
    }

    async function captureError(run: () => Promise<unknown>): Promise<unknown> {
      try {
        await run()
      } catch (error) {
        return error
      }
      throw new Error('[internal] expected the command to throw')
    }

    function expectGuestCart(created: FakeCartRow, taxMode: string) {
      expect(created.channel).toBe('pay_link')
      expect(created.customerId).toBeNull()
      expect(created.customerUserId).toBeNull()
      expect(created.customerIds).toEqual([])
      expect(created.customerGroupIds).toEqual([])
      expect(created.priceKindId).toBeNull()
      expect(created.buyerDigest).toBe('')
      expect(created.taxMode).toBe(taxMode)
    }

    afterEach(() => {
      mockLoggerWarn.mockReset()
    })

    it('creates a pay_link cart with no auth and no RBAC check, scoped to the context tenant', async () => {
      const userHasAllFeatures = jest.fn(async () => false)
      const resolveForBuyer = jest.fn(async () => ({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        storeId: null,
        customerId: PAY_LINK_CUSTOMER_ID,
        customerIds: [PAY_LINK_CUSTOMER_ID],
        customerUserId: PAY_LINK_CUSTOMER_USER_ID,
        customerGroupIds: ['group-1'],
        priceKindId: 'price-kind-1',
        taxMode: 'gross' as const,
        currencyCode: null,
        buyerDigest: 'pay-link-digest',
      }))
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(
        makePayLinkInput(),
        makeSystemCtx(em, { rbacService: { userHasAllFeatures }, storeContextService: { resolveForBuyer } }),
      )

      expect(userHasAllFeatures).not.toHaveBeenCalled()
      const created = getCreated()!
      expect(created.tenantId).toBe(TENANT_ID)
      expect(created.organizationId).toBe(ORG_ID)
      expect(created.customerGroupIds).toEqual(['group-1'])
      expect(created.priceKindId).toBe('price-kind-1')
      expect(created.buyerDigest).toBe('pay-link-digest')
      expect(created.taxMode).toBe('gross')
      expect(mockLoggerWarn).not.toHaveBeenCalled()
    })

    it('takes the tenant from organizationScope when the context carries no tenantId', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()
      const ctx = makeSystemCtx(em, { tenantId: null })
      ctx.organizationScope = { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }

      await handler!.execute(makePayLinkInput({ customerId: null, customerUserId: null }), ctx)

      expect(getCreated()!.tenantId).toBe(TENANT_ID)
    })

    it.each(['pos', 'agent', 'api'] as const)('refuses a system context creating a %s cart with 403 and persists nothing', async (channel) => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() => handler!.execute(makePayLinkInput({ channel }), makeSystemCtx(em)))

      expect(isCrudHttpError(error)).toBe(true)
      expect((error as CrudHttpError).status).toBe(403)
      expect(getCreated()).toBeNull()
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('still refuses a storefront cart from a system context', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() => handler!.execute(makePayLinkInput({ channel: 'storefront' }), makeSystemCtx(em)))

      expect(isCrudHttpError(error)).toBe(true)
      expect(getCreated()).toBeNull()
    })

    it('rejects with 400 when neither auth nor the context carries a tenant', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() => handler!.execute(makePayLinkInput(), makeSystemCtx(em, { tenantId: null })))

      expect((error as CrudHttpError).status).toBe(400)
      expect(getCreated()).toBeNull()
    })

    it('N1: accepts an input tenantId equal to the context tenant', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(makePayLinkInput({ tenantId: TENANT_ID, customerId: null, customerUserId: null }), makeSystemCtx(em))

      expect(getCreated()!.tenantId).toBe(TENANT_ID)
    })

    it('N1: refuses an input tenantId that differs from the context tenant with 403 before resolving anything', async () => {
      const resolveForBuyer = jest.fn()
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const error = await captureError(() =>
        handler!.execute(makePayLinkInput({ tenantId: 'tenant-other' }), makeSystemCtx(em, { storeContextService: { resolveForBuyer } })),
      )

      expect((error as CrudHttpError).status).toBe(403)
      expect(resolveForBuyer).not.toHaveBeenCalled()
      expect(getCreated()).toBeNull()
    })

    it('N1: refuses a mismatched input tenantId on the authenticated path too', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()
      const ctx = makeCtx({
        em,
        dataEngine: makeDataEngine(),
        rbacService: { userHasAllFeatures: jest.fn(async () => true) },
        auth: { sub: 'api-key-1', tenantId: TENANT_ID, orgId: ORG_ID },
        selectedOrganizationId: ORG_ID,
      })

      const error = await captureError(() => handler!.execute(makePayLinkInput({ channel: 'api', tenantId: 'tenant-other' }), ctx))

      expect((error as CrudHttpError).status).toBe(403)
      expect(getCreated()).toBeNull()
    })

    it('pay_link guest fallback: no named buyer makes a guest cart without calling resolveForBuyer', async () => {
      const resolveForBuyer = jest.fn()
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(
        makePayLinkInput({ customerId: null, customerUserId: null }),
        makeSystemCtx(em, { storeContextService: { resolveForBuyer } }),
      )

      expect(resolveForBuyer).not.toHaveBeenCalled()
      expectGuestCart(getCreated()!, 'net')
    })

    it('pay_link guest fallback: storeContextService not registered makes a guest cart', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(makePayLinkInput(), makeSystemCtx(em))

      expectGuestCart(getCreated()!, 'net')
      expect(mockLoggerWarn).not.toHaveBeenCalled()
    })

    it('pay_link guest fallback: a service without resolveForBuyer makes a guest cart, never 503', async () => {
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      await handler!.execute(makePayLinkInput({ taxMode: 'gross' }), makeSystemCtx(em, { storeContextService: { resolve: jest.fn() } }))

      expectGuestCart(getCreated()!, 'gross')
    })

    it('pay_link guest fallback: a refusal makes a guest cart and logs a warning naming the cart', async () => {
      const resolveForBuyer = jest.fn(async () => {
        throw new StorefrontResolutionError(403, 'buyer_out_of_scope')
      })
      const handler = commandRegistry.get<CartCreateCommandInput, CartCreateResult>('cart.create')
      const { em, getCreated } = makeEm()

      const result = await handler!.execute(makePayLinkInput(), makeSystemCtx(em, { storeContextService: { resolveForBuyer } }))

      const created = getCreated()!
      expectGuestCart(created, 'net')
      expect(result.cartId).toBe(created.id)
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('guest pay_link cart'),
        { cartId: created.id, tenantId: TENANT_ID, organizationId: ORG_ID, code: 'buyer_out_of_scope' },
      )
    })
  })
})

describe('cart.get', () => {
  afterEach(() => {
    jest.clearAllMocks()
    seededCarts = []
    seededCartLines = []
  })

  it.each(['id', 'token'] as const)('refuses a different resolved store before repricing a lookup by %s', async (lookup) => {
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const token = 'cross-store-cart-token'
    const cart = makeCartFixture({ tokenHash: hashCartToken(token), storeId: 'store-1' })
    seededCarts = [cart]
    const before = structuredClone(cart)
    const { em } = makeEm()
    const execute = jest.fn(async () => ({ result: { cart, priceChanges: [] } }))
    const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus: { execute } })
    const address = lookup === 'id' ? { cartId: cart.id as string } : { token }

    const result = await handler!.execute({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      ...address,
      freshContext: makeRouteContext({ storeId: 'store-2', buyerDigest: 'different-store-digest' }),
    }, ctx)

    expect(result).toEqual({ found: false })
    expect(execute).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(cart).toEqual(before)
  })

  it('resolves a cart by id and by a re-hashed token identically', async () => {
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const plaintextToken = 'plaintext-token-value'
    const cart = makeCartFixture({ tokenHash: hashCartToken(plaintextToken), storeId: null })
    seededCarts = [cart]

    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const byId = await handler!.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string }, ctx)
    const byToken = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, token: plaintextToken },
      ctx,
    )

    expect(byId.found).toBe(true)
    expect(byToken.found).toBe(true)
    if (byId.found && byToken.found) {
      expect(byId.cart).toEqual(byToken.cart)
      expect(byId.cart.id).toBe(cart.id)
      expect((byId.cart as Record<string, unknown>).tokenHash).toBeUndefined()
    }
  })

  it('requires trusted store context to resolve a storefront cart by token', async () => {
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')!
    const token = 'storefront-token'
    const cart = makeCartFixture({ tokenHash: hashCartToken(token), storeId: 'store-1' })
    seededCarts = [cart]
    const { em } = makeEm()
    const ctx = makeCtx({ em, dataEngine: makeDataEngine() })
    const input = { tenantId: TENANT_ID, organizationId: ORG_ID, token }

    await expect(handler.execute(input, ctx)).resolves.toEqual({ found: false })
  })

  it('returns the identical uniform not-found result for a wrong tenant, a wrong token, and a nonexistent id', async () => {
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const plaintextToken = 'plaintext-token-value-2'
    const cart = makeCartFixture({ id: 'cart-2', tokenHash: hashCartToken(plaintextToken) })
    seededCarts = [cart]

    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const wrongTenant = await handler!.execute(
      { tenantId: 'some-other-tenant', organizationId: ORG_ID, cartId: cart.id as string },
      ctx,
    )
    const wrongToken = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, token: 'not-the-right-token' },
      ctx,
    )
    const nonexistentId = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: 'does-not-exist' },
      ctx,
    )

    expect(wrongTenant).toEqual({ found: false })
    expect(wrongToken).toEqual({ found: false })
    expect(nonexistentId).toEqual({ found: false })
  })

  it('never resolves a proposal-kind cart through the basket-only lookup, by id or by token', async () => {
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const plaintextToken = 'plaintext-token-value-3'
    const proposalCart = makeCartFixture({
      id: 'cart-proposal-1',
      kind: 'proposal',
      tokenHash: hashCartToken(plaintextToken),
    })
    seededCarts = [proposalCart]

    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const byId = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: proposalCart.id as string },
      ctx,
    )
    const byToken = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, token: plaintextToken },
      ctx,
    )

    expect(byId).toEqual({ found: false })
    expect(byToken).toEqual({ found: false })
  })
})

// Step 5.1 — §5.2 triggers 2-4, evaluated inside `cart.get` whenever a `freshContext` is
// supplied (every `/current/*` route's own `resolveCurrentCart` always supplies one).
//
// Step 5.5 — this `describe` block is also where the trigger-isolation gate (§14/§15:
// "triggers 1-4 and 7 each verified in isolation (no other action re-prices)") lives for
// triggers 2-4 at the command level: each of the four tests below changes EXACTLY ONE of
// digest/currency/locale/staleness and asserts the `priceChanges` reason matches that one
// field, never a different reason. The full isolation picture, assembled across this
// worktree's existing suites rather than duplicated here:
//   - Trigger 1 (tier-crossing quantity change on `.update`): isolated in
//     `commands/__tests__/lines.test.ts` ("re-prices when the new quantity crosses..." fires
//     alone; "does not call the pricing service for a same-tier quantity change..." proves a
//     same-tier `.update` — an action in the SAME command, just not crossing a tier — never
//     re-prices).
//   - Triggers 2/3/4 pure-function isolation (no command/DB involved) already lives in
//     `lib/__tests__/triggers.test.ts`, including the explicit "returns null when nothing
//     differs" control and the "triggers 2/3 never fire for a non-storefront cart" guard.
//   - Trigger 7 (an operator forcing a re-price from the admin cart view, §15 Phase 4):
//     investigated at Step 5.1 and deliberately deferred, not stubbed — no admin cart
//     list/detail route exists anywhere in this worktree yet (confirmed again at this step),
//     so there is no HTTP or command surface to drive it from, isolated or otherwise. See
//     NOTIFY.md's 2026-10-15T08:00:00Z entry for the full investigation. The underlying
//     `cart.reprice` primitive this file tests is already the right one for that future
//     route to call.
//   - "No other action re-prices": `cart.lines.add`/`.remove` never call `cart.reprice` or
//     emit `cart.price.changed` at all (confirmed by reading `commands/lines.ts` — neither
//     command references either), and `lines.test.ts` now asserts this explicitly for both.
describe('cart.get — §5.2 triggers 2-4 (Step 5.1)', () => {
  afterEach(() => {
    jest.clearAllMocks()
    seededCarts = []
    seededCartLines = []
    seededCartPromotionApplications = []
  })

  function seedCartWithLine(cartOverrides: FakeCartRow = {}): FakeCartRow {
    const cart = makeCartFixture({ totalsComputedAt: new Date('2026-01-01T00:00:00.000Z'), ...cartOverrides })
    seededCarts = [cart]
    seededCartLines = [
      {
        id: 'line-1',
        cartId: cart.id,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        productId: 'product-1',
        variantId: null,
        name: 'Widget',
        quantity: '2',
        quantityUnit: null,
        unitPriceNet: '10',
        unitPriceGross: '12',
        taxRate: '20',
        priceKindId: null,
        priceRowId: 'price-row-1',
        priceTierMinQuantity: 1,
        pricedAt: new Date('2026-01-01T00:00:00.000Z'),
        lineTotals: {},
        discountTotalNet: null,
        configuration: null,
        deletedAt: null,
      },
    ]
    return cart
  }

  it('trigger 2: reprices and discloses a buyer_context_changed priceChange + versionBumpReason when the digest differs', async () => {
    const cart = seedCartWithLine()
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const freshContext = makeRouteContext({ buyerDigest: 'digest-2' })
    const result = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBe('repricing')
    expect(result.priceChanges).toEqual([
      expect.objectContaining({ lineId: 'line-1', reason: 'buyer_context_changed' }),
    ])
    expect(result.cart.buyerDigest).toBe('digest-2')
    expect(result.cart.totals).toEqual({
      subtotalNetAmount: 16,
      subtotalGrossAmount: 19.2,
      discountTotalAmount: 0,
      taxTotalAmount: 3.2,
      grandTotalNetAmount: 16,
      grandTotalGrossAmount: 19.2,
    })
  })

  describe('§8.4 identified basket on a storefront read (D-R5-21)', () => {
    function makeRecordingCommandBus(onExecute: () => void) {
      const execute = jest.fn(async () => {
        onExecute()
        throw new CartLineMutationLockTimeoutError()
      })
      return { execute } as unknown as CommandBus & { execute: jest.Mock }
    }

    it('answers found: false to another presented buyer before any reprice is dispatched', async () => {
      const cart = seedCartWithLine({ customerUserId: 'customer-user-owner', buyerDigest: 'digest-owner' })
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const commandBus = makeRecordingCommandBus(() => undefined)
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus })

      for (const customerUserId of [null, 'customer-user-other']) {
        const result = await handler!.execute(
          { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-other', customerUserId }) },
          ctx,
        )
        expect(result).toEqual({ found: false })
      }

      expect(commandBus.execute).not.toHaveBeenCalled()
      expect(cart.customerUserId).toBe('customer-user-owner')
      expect(cart.buyerDigest).toBe('digest-owner')
      expect(seededCartLines[0].unitPriceNet).toBe('10')
    })

    it('answers its own buyer as before', async () => {
      const cart = seedCartWithLine({ customerUserId: 'customer-user-owner' })
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const result = await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ customerUserId: 'customer-user-owner' }) },
        ctx,
      )

      expect(result.found).toBe(true)
    })

    it('answers found: false, not the stored cart, when a login identified the basket while the read-triggered reprice yielded', async () => {
      const cart = seedCartWithLine({ customerUserId: null })
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const commandBus = makeRecordingCommandBus(() => {
        cart.customerUserId = 'customer-user-owner'
      })
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus })

      const result = await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-2', customerUserId: null }) },
        ctx,
      )

      expect(commandBus.execute).toHaveBeenCalledTimes(1)
      expect(result).toEqual({ found: false })
    })
  })

  describe('a read-triggered reprice that cannot take the cart lock (§8.1, slice CA0b)', () => {
    function makeRefusingCommandBus(refusal: unknown) {
      const execute = jest.fn(async () => {
        throw refusal
      })
      return { execute } as unknown as CommandBus & { execute: jest.Mock }
    }

    it('asks the reprice for the short read budget', async () => {
      const cart = seedCartWithLine()
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const commandBus = makeRefusingCommandBus(new CartLineMutationLockTimeoutError())
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus })

      await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-2' }) },
        ctx,
      )

      expect(commandBus.execute).toHaveBeenCalledWith(
        'cart.reprice',
        expect.objectContaining({ input: expect.objectContaining({ lockWaitDeadlineMs: CART_READ_REPRICE_LOCK_WAIT_MS }) }),
      )
      expect(CART_READ_REPRICE_LOCK_WAIT_MS).toBeLessThan(15_000)
    })

    it('answers the stored cart without priceChanges when the cart lock stays taken past the read budget', async () => {
      const cart = seedCartWithLine()
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus: makeRefusingCommandBus(new CartLineMutationLockTimeoutError()) })

      const result = await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-2' }) },
        ctx,
      )

      expect(result.found).toBe(true)
      if (!result.found) throw new Error('expected found')
      expect(result.priceChanges).toBeUndefined()
      expect(result.versionBumpReason).toBeUndefined()
      expect(result.cart.buyerDigest).toBe('digest-1')
      expect(result.cart.status).toBe('active')
    })

    it('answers the stored, now locked cart when cart.lock took the cart lock first', async () => {
      const cart = seedCartWithLine()
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        row.status = 'locked'
        row.checkoutSessionId = 'session-1'
        return row
      })
      const promotionsService = makeDefaultPromotionsService()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), promotionsService })

      const result = await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-2' }) },
        ctx,
      )

      expect(result.found).toBe(true)
      if (!result.found) throw new Error('expected found')
      expect(result.priceChanges).toBeUndefined()
      expect(result.cart.status).toBe('locked')
      expect(seededCartLines[0].unitPriceNet).toBe('10')
      expect(promotionsService.evaluate).not.toHaveBeenCalled()
    })

    it('answers the stored cart when the reprice pre-check finds the cart already locked', async () => {
      const cart = seedCartWithLine()
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const refusal = new CrudHttpError(423, { error: '[internal] cart_locked', code: 'cart_locked', checkoutSessionId: 'session-1' })
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus: makeRefusingCommandBus(refusal) })

      const result = await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-2' }) },
        ctx,
      )

      expect(result).toMatchObject({ found: true })
    })

    it('still fails on any other reprice error', async () => {
      const cart = seedCartWithLine()
      const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
      const { em } = makeEm()
      const failure = new Error('[internal] pricing service down')
      const ctx = makeCtx({ em, dataEngine: makeDataEngine(), commandBus: makeRefusingCommandBus(failure) })

      await expect(
        handler!.execute(
          { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext: makeRouteContext({ buyerDigest: 'digest-2' }) },
          ctx,
        ),
      ).rejects.toBe(failure)
    })
  })

  // Step 5.5 — trigger isolation (§14/§15): the companion to the trigger-2 test above,
  // proving trigger 3's TWO sub-reasons (currency, locale) each fire ALONE — a currency-only
  // drift never reports `locale_changed` and vice versa — at this same `cart.get` command
  // level `detectCartRepriceTrigger` (`lib/__tests__/triggers.test.ts`) already proved in
  // isolation at the pure-function level.
  it('trigger 3 (currency): reprices and discloses a currency_changed priceChange + versionBumpReason when only the currency differs', async () => {
    const cart = seedCartWithLine()
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    // Digest and locale both match the stored cart — ONLY currencyCode differs.
    const freshContext = makeRouteContext({ buyerDigest: 'digest-1', currencyCode: 'EUR', locale: 'en-US' })
    const result = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBe('repricing')
    expect(result.priceChanges).toEqual([
      expect.objectContaining({ lineId: 'line-1', reason: 'currency_changed' }),
    ])
    expect(result.cart.currencyCode).toBe('EUR')
    expect(result.cart.buyerDigest).toBe('digest-1')
    expect(result.cart.locale).toBe('en-US')
  })

  it('trigger 3 (locale): reprices and discloses a locale_changed priceChange + versionBumpReason when only the locale differs', async () => {
    const cart = seedCartWithLine()
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    // Digest and currency both match the stored cart — ONLY locale differs.
    const freshContext = makeRouteContext({ buyerDigest: 'digest-1', currencyCode: 'USD', locale: 'de-DE' })
    const result = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBe('repricing')
    expect(result.priceChanges).toEqual([
      expect.objectContaining({ lineId: 'line-1', reason: 'locale_changed' }),
    ])
    expect(result.cart.locale).toBe('de-DE')
    expect(result.cart.buyerDigest).toBe('digest-1')
    expect(result.cart.currencyCode).toBe('USD')
  })

  it('applies combined buyerDigest, currencyCode and locale changes atomically in the first reprice and resolves precision for the effective currency (#11099)', async () => {
    const cart = seedCartWithLine({ currencyCode: 'EUR', locale: 'en', buyerDigest: 'digest-eur-en' })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const seenCurrencies: string[] = []
    const catalogBuyerPricingService = {
      resolveLinePrice: jest.fn(async (_em, _rows, context) => {
        seenCurrencies.push(context.currencyCode)
        expect(context.currencyDecimalPlaces).toBe(0)
        return makeResolvedLinePrice({
          priceRow: { id: 'price-jpy', currencyCode: 'JPY' },
          amountNet: 1500,
          amountGross: 1500,
          taxRatePercent: 0,
        })
      }),
    }
    const ctx = makeCtx({ em, dataEngine, catalogBuyerPricingService })

    const freshContext = makeRouteContext({
      buyerDigest: 'digest-jpy-ja',
      currencyCode: 'JPY',
      locale: 'ja',
    })
    const first = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(first.found).toBe(true)
    if (!first.found) throw new Error('expected found')
    expect(first.versionBumpReason).toBe('repricing')
    expect(first.priceChanges).toEqual([
      expect.objectContaining({ lineId: 'line-1', reason: 'buyer_context_changed', newUnitPriceNet: '1500', newUnitPriceGross: '1500' }),
    ])
    expect(first.cart.buyerDigest).toBe('digest-jpy-ja')
    expect(first.cart.currencyCode).toBe('JPY')
    expect(first.cart.locale).toBe('ja')
    expect(seenCurrencies).toEqual(['JPY'])

    // A second immediate unchanged GET adds no repricing bump.
    const commandBus = makeFakeCommandBus()
    const secondCtx = makeCtx({ em, dataEngine, commandBus, catalogBuyerPricingService })
    const second = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      secondCtx,
    )
    expect(second.found).toBe(true)
    if (!second.found) throw new Error('expected found')
    expect(second.versionBumpReason).toBeUndefined()
    expect(second.priceChanges).toBeUndefined()
    expect(commandBus.execute as jest.Mock).not.toHaveBeenCalled()
    expect(second.cart.currencyCode).toBe('JPY')
    expect(second.cart.locale).toBe('ja')
  })

  it('rolls back header and line changes together when a combined context-drift reprice fails (#11099)', async () => {
    const cart = seedCartWithLine({ currencyCode: 'EUR', locale: 'en', buyerDigest: 'digest-eur-en' })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const pricingFailure = new Error('[internal] pricing service unavailable')
    const catalogBuyerPricingService = {
      resolveLinePrice: jest.fn(async () => {
        throw pricingFailure
      }),
    }
    const ctx = makeCtx({ em, dataEngine, catalogBuyerPricingService })

    const freshContext = makeRouteContext({
      buyerDigest: 'digest-usd-fr',
      currencyCode: 'USD',
      locale: 'fr',
    })

    await expect(
      handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
        ctx,
      ),
    ).rejects.toThrow(pricingFailure)

    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('trigger 4 (staleness): reprices and discloses a stale_snapshot priceChange + versionBumpReason when nothing but the staleness budget differs', async () => {
    // `totalsComputedAt` is 31 minutes in the past — past `DEFAULT_CART_PRICE_STALENESS_MINUTES`
    // (30) — while digest/currency/locale all match the stored cart exactly, isolating trigger
    // 4 from triggers 2/3.
    const cart = seedCartWithLine({ totalsComputedAt: new Date(Date.now() - 31 * 60 * 1000) })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const freshContext = makeRouteContext({ buyerDigest: 'digest-1', currencyCode: 'USD', locale: 'en-US' })
    const result = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBe('repricing')
    expect(result.priceChanges).toEqual([
      expect.objectContaining({ lineId: 'line-1', reason: 'stale_snapshot' }),
    ])
  })

  it('does not reprice (no write) when nothing differs and the cart is fresh — TC-CART-PRICE-01', async () => {
    const cart = seedCartWithLine({ totalsComputedAt: new Date() })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const commandBus = makeFakeCommandBus()
    const ctx = makeCtx({ em, dataEngine, commandBus })

    const freshContext = makeRouteContext()
    const result = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBeUndefined()
    expect(result.priceChanges).toBeUndefined()
    expect(commandBus.execute as jest.Mock).not.toHaveBeenCalled()
  })

  // TC-CART-TOT-02 — "totals stored verbatim; no re-rounding on read" at the command layer:
  // odd, non-"clean" decimals (not round numbers a recompute might coincidentally reproduce)
  // make a silent re-sum/re-round detectable. Two consecutive GETs, neither triggering a
  // re-price, must return the exact same totals object both times.
  it('TC-CART-TOT-02: two GETs with no trigger firing both return Cart.totals verbatim, unchanged', async () => {
    const persistedTotals = {
      subtotalNetAmount: 16.3333,
      subtotalGrossAmount: 19.5999,
      discountTotalAmount: 0.0001,
      taxTotalAmount: 3.2666,
      grandTotalNetAmount: 16.3333,
      grandTotalGrossAmount: 19.5999,
    }
    const cart = seedCartWithLine({ totalsComputedAt: new Date(), totals: persistedTotals })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const commandBus = makeFakeCommandBus()
    const freshContext = makeRouteContext()

    for (let i = 0; i < 2; i += 1) {
      const { em } = makeEm()
      const dataEngine = makeDataEngine()
      const ctx = makeCtx({ em, dataEngine, commandBus })
      const result = await handler!.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
        ctx,
      )
      expect(result.found).toBe(true)
      if (!result.found) throw new Error('expected found')
      expect(result.cart.totals).toEqual(persistedTotals)
    }
    expect(commandBus.execute as jest.Mock).not.toHaveBeenCalled()
  })

  it('does not reprice a non-active cart even when the digest differs', async () => {
    const cart = seedCartWithLine({ status: 'abandoned' })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const commandBus = makeFakeCommandBus()
    const ctx = makeCtx({ em, dataEngine, commandBus })

    const freshContext = makeRouteContext({ buyerDigest: 'digest-2' })
    const result = await handler!.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string, freshContext },
      ctx,
    )

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBeUndefined()
    expect(commandBus.execute as jest.Mock).not.toHaveBeenCalled()
  })

  it('never reprices when no freshContext is supplied (internal by-id caller)', async () => {
    const cart = seedCartWithLine({ totalsComputedAt: new Date('2000-01-01T00:00:00.000Z') })
    const handler = commandRegistry.get<CartGetInput, CartGetResult>('cart.get')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const commandBus = makeFakeCommandBus()
    const ctx = makeCtx({ em, dataEngine, commandBus })

    const result = await handler!.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: cart.id as string }, ctx)

    expect(result.found).toBe(true)
    if (!result.found) throw new Error('expected found')
    expect(result.versionBumpReason).toBeUndefined()
    expect(commandBus.execute as jest.Mock).not.toHaveBeenCalled()
  })
})

describe('cart.reprice', () => {
  afterEach(() => {
    jest.clearAllMocks()
    seededCarts = []
    seededCartLines = []
    seededCartPromotionApplications = []
  })

  function seedCartWithLines(cartOverrides: FakeCartRow = {}, lines: FakeCartRow[] = []): FakeCartRow {
    const cart = makeCartFixture({ totalsComputedAt: new Date('2026-01-01T00:00:00.000Z'), ...cartOverrides })
    seededCarts = [cart]
    seededCartLines = lines.length
      ? lines
      : [
          {
            id: 'line-1',
            cartId: cart.id,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            productId: 'product-1',
            variantId: null,
            name: 'Widget',
            quantity: '2',
            quantityUnit: null,
            unitPriceNet: '10',
            unitPriceGross: '12',
            taxRate: '20',
            priceKindId: null,
            priceRowId: 'price-row-1',
            priceTierMinQuantity: 1,
            pricedAt: new Date('2026-01-01T00:00:00.000Z'),
            lineTotals: {},
            discountTotalNet: null,
            configuration: null,
            deletedAt: null,
          },
        ]
    return cart
  }

  it('re-snapshots every line, recomputes Cart.totals as a real non-zero aggregate, and stamps totalsComputedAt/lastPriceChangeAt', async () => {
    const cart = seedCartWithLines({}, [
      {
        id: 'line-1', cartId: 'cart-1', tenantId: TENANT_ID, organizationId: ORG_ID, productId: 'product-1', variantId: null,
        name: 'Widget', quantity: '2', quantityUnit: null, unitPriceNet: '10', unitPriceGross: '12', taxRate: '20',
        priceKindId: null, priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date('2026-01-01T00:00:00.000Z'),
        lineTotals: {}, discountTotalNet: null, configuration: null, deletedAt: null,
      },
      {
        id: 'line-2', cartId: 'cart-1', tenantId: TENANT_ID, organizationId: ORG_ID, productId: 'product-2', variantId: null,
        name: 'Gadget', quantity: '1', quantityUnit: null, unitPriceNet: '10', unitPriceGross: '12', taxRate: '20',
        priceKindId: null, priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date('2026-01-01T00:00:00.000Z'),
        lineTotals: {}, discountTotalNet: null, configuration: null, deletedAt: null,
      },
    ])
    const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const result = await handler!.execute(
      { cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot' },
      ctx,
    )

    // Confirms the whole-cart totals gap flagged since Step 4.7/4.9 is closed: a real,
    // non-zero aggregate across 2 lines, not the old EMPTY_CART_TOTALS placeholder.
    expect(result.cart.totals).toEqual({
      subtotalNetAmount: 16,
      subtotalGrossAmount: 19.2,
      discountTotalAmount: 0,
      taxTotalAmount: 3.2,
      grandTotalNetAmount: 16,
      grandTotalGrossAmount: 19.2,
    })
    expect(result.cart.totals).not.toEqual({
      subtotalNetAmount: 0,
      subtotalGrossAmount: 0,
      discountTotalAmount: 0,
      taxTotalAmount: 0,
      grandTotalNetAmount: 0,
      grandTotalGrossAmount: 0,
    })
    expect(seededCartLines[0].unitPriceNet).toBe('8')
    expect(seededCartLines[1].unitPriceNet).toBe('8')
    expect(result.priceChanges).toHaveLength(2)
    expect(result.cart.lastPriceChangeAt).toBeInstanceOf(Date)
    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(em.rollback).not.toHaveBeenCalled()
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalled()
    const priceChangedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.price.changed')
    expect(priceChangedCalls).toHaveLength(1)
  })

  it('applies the buyer-context field update onto Cart before re-pricing', async () => {
    const cart = seedCartWithLines()
    const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    const result = await handler!.execute(
      {
        cartId: cart.id as string,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        trigger: 'buyer_context_changed',
        buyerDigest: 'digest-new',
        customerId: 'customer-1',
        customerIds: ['customer-1'],
        customerUserId: 'customer-user-1',
        customerGroupIds: ['group-1'],
        priceKindId: 'price-kind-1',
      },
      ctx,
    )

    expect(result.cart.buyerDigest).toBe('digest-new')
    expect(result.cart.customerId).toBe('customer-1')
    expect(result.cart.customerGroupIds).toEqual(['group-1'])
    expect(result.cart.priceKindId).toBe('price-kind-1')
  })

  it('throws notFound for a cart in another tenant', async () => {
    seedCartWithLines()
    const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const ctx = makeCtx({ em, dataEngine })

    let captured: unknown
    try {
      await handler!.execute({ cartId: 'cart-1', tenantId: 'some-other-tenant', organizationId: ORG_ID, trigger: 'stale_snapshot' }, ctx)
    } catch (err) {
      captured = err
    }

    expect(isCrudHttpError(captured)).toBe(true)
    expect((captured as { status: number }).status).toBe(404)
  })

  it('does not disclose a priceChange or stamp lastPriceChangeAt when the resolved price is unchanged', async () => {
    const cart = seedCartWithLines()
    const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
    const { em } = makeEm()
    const dataEngine = makeDataEngine()
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ amountNet: 10, amountGross: 12 }))
    const ctx = makeCtx({ em, dataEngine, catalogBuyerPricingService: { resolveLinePrice } })

    const result = await handler!.execute(
      { cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot' },
      ctx,
    )

    expect(result.priceChanges).toEqual([])
    expect(result.cart.lastPriceChangeAt).toBeNull()
  })

  describe('cart.reprice under the cart lock (§8.1, slice CA0b)', () => {
    it('takes cart:lines:<cartId> before it re-reads the cart and writes the reprice', async () => {
      const cart = seedCartWithLines()
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const order: string[] = []
      em.execute.mockImplementation(async (sql: string, params: unknown[]) => {
        if (sql.includes('pg_try_advisory_xact_lock')) order.push(`lock:${String(params[0])}`)
        return [{ locked: true }]
      })
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        order.push('refresh')
        return row
      })
      em.flush.mockImplementation(async () => {
        order.push('flush')
      })
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      await handler!.execute({ cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot' }, ctx)

      expect(order[0]).toBe('lock:cart:lines:cart-1')
      expect(order.filter((entry) => entry === 'refresh')).toHaveLength(1)
      expect(order.lastIndexOf('flush')).toBeGreaterThan(order.indexOf('refresh'))
    })

    it('answers 409 cart_not_active and writes nothing when a lock committed between the pre-check and the cart lock', async () => {
      const cart = seedCartWithLines()
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        row.status = 'locked'
        row.checkoutSessionId = 'session-1'
        return row
      })
      const dataEngine = makeDataEngine()
      const promotionsService = makeDefaultPromotionsService()
      const ctx = makeCtx({ em, dataEngine, promotionsService })

      let captured: unknown
      try {
        await handler!.execute({ cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot' }, ctx)
      } catch (err) {
        captured = err
      }

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(409)
      expect((captured as { body: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'locked' })
      expect(seededCartLines[0].unitPriceNet).toBe('10')
      expect(promotionsService.evaluate).not.toHaveBeenCalled()
      expect(em.rollback).toHaveBeenCalled()
      expect(em.commit).not.toHaveBeenCalled()
      expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
      expect(emitCartEventMock).not.toHaveBeenCalled()
    })

    it('gives up with the cart_busy timeout after the caller-supplied wait budget', async () => {
      const cart = seedCartWithLines()
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      em.execute.mockImplementation(async () => [{ locked: false }])
      const dataEngine = makeDataEngine()
      const ctx = makeCtx({ em, dataEngine })

      let captured: unknown
      try {
        await handler!.execute(
          { cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot', lockWaitDeadlineMs: 0 },
          ctx,
        )
      } catch (err) {
        captured = err
      }

      expect(isCartLineMutationLockTimeoutError(captured)).toBe(true)
      expect(em.refresh).not.toHaveBeenCalled()
      expect(seededCartLines[0].unitPriceNet).toBe('10')
      expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
    })
  })

  describe('cart.reprice — admin_reprice (§10.2 trigger 7)', () => {
    async function runReprice(input: CartRepriceInput, ctx: ReturnType<typeof makeCtx>): Promise<{ result?: CartRepriceResult; error?: unknown }> {
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      try {
        return { result: await handler!.execute(input, ctx) }
      } catch (error) {
        return { error }
      }
    }

    function adminInput(cartId: string, extra: Partial<CartRepriceInput> = {}): CartRepriceInput {
      return { cartId, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'admin_reprice', ...extra }
    }

    it('reprices an abandoned basket and never writes status, resolvedAt or lastActivityAt', async () => {
      const lastActivityAt = new Date('2025-12-01T00:00:00.000Z')
      const resolvedAt = new Date('2025-12-15T00:00:00.000Z')
      const cart = seedCartWithLines({ status: 'abandoned', lastActivityAt, resolvedAt })
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const { result, error } = await runReprice(adminInput(cart.id as string), ctx)

      expect(error).toBeUndefined()
      expect(result!.priceChanges.map((change) => change.reason)).toEqual(['admin_reprice'])
      expect(seededCartLines[0].unitPriceNet).toBe('8')
      expect(cart.status).toBe('abandoned')
      expect(cart.lastActivityAt).toBe(lastActivityAt)
      expect(cart.resolvedAt).toBe(resolvedAt)
      expect(em.commit).toHaveBeenCalledTimes(1)
    })

    it.each(['stale_snapshot', 'buyer_context_changed', 'currency_changed', 'locale_changed', 'promotion_applied', 'promotion_removed', 'merge', 'lock', 'undo'] as const)(
      'refuses an abandoned basket with 409 cart_not_active for trigger %s',
      async (trigger) => {
        const cart = seedCartWithLines({ status: 'abandoned' })
        const { em } = makeEm()
        const dataEngine = makeDataEngine()
        const ctx = makeCtx({ em, dataEngine })

        const { error } = await runReprice({ cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger }, ctx)

        expect(isCrudHttpError(error)).toBe(true)
        expect((error as { status: number }).status).toBe(409)
        expect((error as { body: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'abandoned' })
        expect(seededCartLines[0].unitPriceNet).toBe('10')
        expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
      },
    )

    it.each(['merged', 'converted', 'expired'] as const)('still refuses a %s cart with 409 cart_not_active', async (status) => {
      const cart = seedCartWithLines({ status })
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const { error } = await runReprice(adminInput(cart.id as string), ctx)

      expect((error as { status: number }).status).toBe(409)
      expect((error as { body: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status })
    })

    it('answers 423 for a locked cart before the lock', async () => {
      const cart = seedCartWithLines({ status: 'locked', checkoutSessionId: 'session-1' })
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const { error } = await runReprice(adminInput(cart.id as string), ctx)

      expect((error as { status: number }).status).toBe(423)
      expect(em.execute).not.toHaveBeenCalled()
    })

    it('accepts abandoned under the lock only for admin_reprice', async () => {
      const cart = seedCartWithLines()
      const { em } = makeEm()
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        row.status = 'abandoned'
        return row
      })
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const admin = await runReprice(adminInput(cart.id as string), ctx)
      expect(admin.error).toBeUndefined()
      expect(cart.status).toBe('abandoned')

      cart.status = 'active'
      const stale = await runReprice({ cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot' }, ctx)
      expect((stale.error as { status: number }).status).toBe(409)
      expect((stale.error as { body: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'abandoned' })
    })

    it('answers 409 cart_not_active under the lock when the cart was locked after the pre-check', async () => {
      const cart = seedCartWithLines()
      const { em } = makeEm()
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        row.status = 'locked'
        return row
      })
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const { error } = await runReprice(adminInput(cart.id as string), ctx)

      expect((error as { status: number }).status).toBe(409)
      expect((error as { body: Record<string, unknown> }).body).toMatchObject({ code: 'cart_not_active', status: 'locked' })
    })

    it("a partial field set never wipes the cart's stored buyer identity", async () => {
      const cart = seedCartWithLines({
        customerId: 'customer-1',
        customerIds: ['customer-1', 'company-1'],
        customerUserId: 'customer-user-1',
        customerGroupIds: ['group-1'],
        priceKindId: 'price-kind-1',
        buyerDigest: 'digest-1',
      })
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const { error } = await runReprice(adminInput(cart.id as string, { buyerDigest: 'digest-2' }), ctx)

      expect(error).toBeUndefined()
      expect(cart.buyerDigest).toBe('digest-2')
      expect(cart.customerId).toBe('customer-1')
      expect(cart.customerIds).toEqual(['customer-1', 'company-1'])
      expect(cart.customerUserId).toBe('customer-user-1')
      expect(cart.customerGroupIds).toEqual(['group-1'])
      expect(cart.priceKindId).toBe('price-kind-1')
    })

    it('writes the refreshed identity fields and never customerUserId, taxMode or currencyCode', async () => {
      const cart = seedCartWithLines({
        customerId: 'customer-1',
        customerUserId: 'customer-user-1',
        taxMode: 'gross',
        currencyCode: 'USD',
      })
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const { error } = await runReprice(
        adminInput(cart.id as string, {
          buyerDigest: 'digest-2',
          customerId: 'customer-2',
          customerIds: ['customer-2', 'company-2'],
          customerUserId: 'customer-user-2',
          customerGroupIds: ['group-2'],
          priceKindId: 'price-kind-2',
          currencyCode: 'EUR',
        }),
        ctx,
      )

      expect(error).toBeUndefined()
      expect(cart.buyerDigest).toBe('digest-2')
      expect(cart.customerId).toBe('customer-2')
      expect(cart.customerIds).toEqual(['customer-2', 'company-2'])
      expect(cart.customerGroupIds).toEqual(['group-2'])
      expect(cart.priceKindId).toBe('price-kind-2')
      expect(cart.customerUserId).toBe('customer-user-1')
      expect(cart.taxMode).toBe('gross')
      expect(cart.currencyCode).toBe('USD')
    })
  })

  // §8.4 (D-R5-21): trigger 2 re-identifies in one direction only, judged on the row the
  // reprice re-reads under the cart lock.
  describe('cart.reprice — one-direction buyer identity under the cart lock (§8.4)', () => {
    function buyerContextInput(cartId: string, customerUserId: string | null, customerGroupIds: string[] = []): CartRepriceInput {
      return {
        cartId,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        trigger: 'buyer_context_changed',
        buyerDigest: 'digest-new',
        customerId: customerUserId ? 'customer-1' : null,
        customerIds: customerUserId ? ['customer-1'] : null,
        customerUserId,
        customerGroupIds,
        priceKindId: null,
      }
    }

    async function captureRepriceError(input: CartRepriceInput, ctx: ReturnType<typeof makeCtx>): Promise<unknown> {
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      try {
        await handler!.execute(input, ctx)
      } catch (err) {
        return err
      }
      return undefined
    }

    it.each([
      ['to anonymous', null],
      ['to another buyer', 'customer-user-other'],
    ])('refuses re-identifying an identified basket %s with the uniform 404 and writes nothing', async (_label, presented) => {
      const cart = seedCartWithLines({ customerUserId: 'customer-user-owner', buyerDigest: 'digest-owner' })
      const { em } = makeEm()
      const dataEngine = makeDataEngine()
      const promotionsService = makeDefaultPromotionsService()
      const ctx = makeCtx({ em, dataEngine, promotionsService })

      const captured = await captureRepriceError(buyerContextInput(cart.id as string, presented), ctx)

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(404)
      expect((captured as { body: Record<string, unknown> }).body).toEqual({ error: '[internal] cart not found' })
      expect(cart.customerUserId).toBe('customer-user-owner')
      expect(cart.buyerDigest).toBe('digest-owner')
      expect(seededCartLines[0].unitPriceNet).toBe('10')
      expect(promotionsService.evaluate).not.toHaveBeenCalled()
      expect(em.rollback).toHaveBeenCalled()
      expect(em.commit).not.toHaveBeenCalled()
      expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
      expect(emitCartEventMock).not.toHaveBeenCalled()
    })

    it('refuses an anonymous reprice of a basket that a concurrent login identified after the pre-check (re-read under the lock)', async () => {
      const cart = seedCartWithLines({ customerUserId: null })
      const { em } = makeEm()
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        row.customerUserId = 'customer-user-owner'
        row.buyerDigest = 'digest-owner'
        return row
      })
      const dataEngine = makeDataEngine()
      const ctx = makeCtx({ em, dataEngine })

      const captured = await captureRepriceError(buyerContextInput(cart.id as string, null), ctx)

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(404)
      expect(cart.customerUserId).toBe('customer-user-owner')
      expect(cart.buyerDigest).toBe('digest-owner')
      expect(seededCartLines[0].unitPriceNet).toBe('10')
      expect(em.commit).not.toHaveBeenCalled()
    })

    it('judges the buyer before the cart status: an identified basket that is also locked meanwhile is still the uniform 404', async () => {
      const cart = seedCartWithLines({ customerUserId: null })
      const { em } = makeEm()
      em.refresh.mockImplementation(async (row: FakeCartRow) => {
        row.customerUserId = 'customer-user-owner'
        row.status = 'locked'
        row.checkoutSessionId = 'session-1'
        return row
      })
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const captured = await captureRepriceError(buyerContextInput(cart.id as string, null), ctx)

      expect(isCrudHttpError(captured)).toBe(true)
      expect((captured as { status: number }).status).toBe(404)
    })

    it('identifies a guest basket to the presenting buyer (null -> X, login)', async () => {
      const cart = seedCartWithLines({ customerUserId: null })
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const result = await handler!.execute(buyerContextInput(cart.id as string, 'customer-user-owner', ['group-1']), ctx)

      expect(result.cart.customerUserId).toBe('customer-user-owner')
      expect(result.cart.customerGroupIds).toEqual(['group-1'])
      expect(result.cart.buyerDigest).toBe('digest-new')
    })

    it('re-prices an identified basket for its own buyer when the group membership changed (X -> X)', async () => {
      const cart = seedCartWithLines({ customerUserId: 'customer-user-owner', customerGroupIds: [] })
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const result = await handler!.execute(buyerContextInput(cart.id as string, 'customer-user-owner', ['group-2']), ctx)

      expect(result.cart.customerUserId).toBe('customer-user-owner')
      expect(result.cart.customerGroupIds).toEqual(['group-2'])
      expect(result.priceChanges).toHaveLength(1)
    })

    it('leaves the other triggers alone: a staleness reprice of an identified basket runs', async () => {
      const cart = seedCartWithLines({ customerUserId: 'customer-user-owner' })
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const ctx = makeCtx({ em, dataEngine: makeDataEngine() })

      const result = await handler!.execute(
        { cartId: cart.id as string, tenantId: TENANT_ID, organizationId: ORG_ID, trigger: 'stale_snapshot' },
        ctx,
      )

      expect(result.cart.customerUserId).toBe('customer-user-owner')
      expect(em.commit).toHaveBeenCalledTimes(1)
    })
  })

  // Step 7.4 — §6a.2's whole-cart re-visibility pass, gated to trigger 2
  // (`buyer_context_changed`) only. These tests prove: a newly-restricted line gets
  // flagged and excluded from THIS cycle's re-pricing/promotion-evaluation/totals; a
  // previously-flagged line that is visible again gets its flag cleared and re-enters
  // pricing; and the pass never runs for any other trigger, even with a resolved scope.
  describe('cart.reprice — §6a.2 whole-cart re-visibility pass (Step 7.4)', () => {
    it('flags a previously-visible line that has become restricted, excludes it from re-pricing/promotion-evaluation/totals this cycle, and emits visibility_rejected once', async () => {
      const cart = seedCartWithLines({}, [
        {
          id: 'line-1', cartId: 'cart-1', tenantId: TENANT_ID, organizationId: ORG_ID, productId: 'product-1', variantId: null,
          name: 'Widget', quantity: '2', quantityUnit: null, unitPriceNet: '10', unitPriceGross: '12', taxRate: '20',
          priceKindId: null, priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date('2026-01-01T00:00:00.000Z'),
          lineTotals: {}, discountTotalNet: null, configuration: null, origin: 'customer', flagState: null, deletedAt: null,
        },
      ])
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const dataEngine = makeDataEngine()
      const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
      const evaluate = jest.fn(async () => ({ appliedPromotions: [] }))
      const calculateDocumentTotals = jest.fn(async () => ({
        kind: 'quote',
        currencyCode: 'USD',
        lines: [],
        adjustments: [],
        totals: {
          subtotalNetAmount: 0,
          subtotalGrossAmount: 0,
          discountTotalAmount: 0,
          taxTotalAmount: 0,
          grandTotalNetAmount: 0,
          grandTotalGrossAmount: 0,
        },
        metadata: {},
      }))
      const catalogScopedProductService = {
        // product-1's category does not match the restrictive scope below.
        loadScopedProducts: jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: ['cat-wholesale'], tagIds: [], isActive: true }]])),
      }
      const ctx = makeCtx({
        em,
        dataEngine,
        catalogBuyerPricingService: { resolveLinePrice },
        promotionsService: { evaluate },
        salesCalculationService: makeSalesCalculationService({ calculateDocumentTotals }),
        catalogScopedProductService,
      })

      const freshContext = makeRouteContext({ buyerDigest: 'digest-2', assortmentScope: [{ categoryIds: ['cat-retail'] }] })
      const result = await handler!.execute(
        {
          cartId: cart.id as string,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          trigger: 'buyer_context_changed',
          buyerDigest: freshContext.buyerDigest,
          customerId: freshContext.customerId,
          customerIds: freshContext.customerIds,
          customerUserId: freshContext.customerUserId,
          customerGroupIds: freshContext.customerGroupIds,
          priceKindId: freshContext.priceKindId,
          routeContext: freshContext,
        },
        ctx,
      )

      expect(seededCartLines[0].flagState).toBe('product_unavailable')
      expect(resolveLinePrice).not.toHaveBeenCalled()
      expect(evaluate.mock.calls[0][0].items).toEqual([])
      expect(calculateDocumentTotals.mock.calls[0][0].lines).toEqual([])
      expect(result.cart.totals).toEqual({
        subtotalNetAmount: 0,
        subtotalGrossAmount: 0,
        discountTotalAmount: 0,
        taxTotalAmount: 0,
        grandTotalNetAmount: 0,
        grandTotalGrossAmount: 0,
      })

      const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
      expect(visibilityRejectedCalls).toHaveLength(1)
      expect(visibilityRejectedCalls[0][1]).toMatchObject({ cartId: cart.id, rejectedCount: 1, triggeredBy: 'reprice' })
    })

    it('clears the flag on a previously-flagged line that is visible again, and the line re-enters pricing the same cycle', async () => {
      const cart = seedCartWithLines({}, [
        {
          id: 'line-1', cartId: 'cart-1', tenantId: TENANT_ID, organizationId: ORG_ID, productId: 'product-1', variantId: null,
          name: 'Widget', quantity: '2', quantityUnit: null, unitPriceNet: '10', unitPriceGross: '12', taxRate: '20',
          priceKindId: null, priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date('2026-01-01T00:00:00.000Z'),
          lineTotals: {}, discountTotalNet: null, configuration: null, origin: 'customer', flagState: 'product_unavailable', deletedAt: null,
        },
      ])
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const dataEngine = makeDataEngine()
      const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
      const catalogScopedProductService = {
        // product-1 now matches the resolved scope.
        loadScopedProducts: jest.fn(async () => new Map([['product-1', { id: 'product-1', categoryIds: ['cat-retail'], tagIds: [], isActive: true }]])),
      }
      const ctx = makeCtx({ em, dataEngine, catalogBuyerPricingService: { resolveLinePrice }, catalogScopedProductService })

      const freshContext = makeRouteContext({ buyerDigest: 'digest-2', assortmentScope: [{ categoryIds: ['cat-retail'] }] })
      await handler!.execute(
        {
          cartId: cart.id as string,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          trigger: 'buyer_context_changed',
          buyerDigest: freshContext.buyerDigest,
          customerId: freshContext.customerId,
          customerIds: freshContext.customerIds,
          customerUserId: freshContext.customerUserId,
          customerGroupIds: freshContext.customerGroupIds,
          priceKindId: freshContext.priceKindId,
          routeContext: freshContext,
        },
        ctx,
      )

      expect(seededCartLines[0].flagState).toBeNull()
      expect(resolveLinePrice).toHaveBeenCalledTimes(1)
      const visibilityRejectedCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
      expect(visibilityRejectedCalls).toHaveLength(0)
    })

    it('never runs the pass for a trigger other than buyer_context_changed, even with a resolved scope', async () => {
      const cart = seedCartWithLines({}, [
        {
          id: 'line-1', cartId: 'cart-1', tenantId: TENANT_ID, organizationId: ORG_ID, productId: 'product-1', variantId: null,
          name: 'Widget', quantity: '2', quantityUnit: null, unitPriceNet: '10', unitPriceGross: '12', taxRate: '20',
          priceKindId: null, priceRowId: 'price-row-1', priceTierMinQuantity: 1, pricedAt: new Date('2026-01-01T00:00:00.000Z'),
          lineTotals: {}, discountTotalNet: null, configuration: null, origin: 'customer', flagState: null, deletedAt: null,
        },
      ])
      const handler = commandRegistry.get<CartRepriceInput, CartRepriceResult>('cart.reprice')
      const { em } = makeEm()
      const dataEngine = makeDataEngine()
      const loadScopedProducts = jest.fn(async () => new Map())
      const ctx = makeCtx({ em, dataEngine, catalogScopedProductService: { loadScopedProducts } })

      const freshContext = makeRouteContext({ assortmentScope: [{ categoryIds: ['cat-retail'] }] })
      await handler!.execute(
        {
          cartId: cart.id as string,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          trigger: 'stale_snapshot',
          routeContext: freshContext,
        },
        ctx,
      )

      expect(loadScopedProducts).not.toHaveBeenCalled()
      expect(seededCartLines[0].flagState).toBeNull()
    })
  })
})
