jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitCartEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: jest.fn(),
}))

import { CatalogProduct, CatalogProductPrice, CatalogProductVariant } from '@open-mercato/core/modules/catalog/data/entities'
import { Cart, CartLine, CartPromotionApplication } from '../../data/entities'
import { emitCartEvent as mockedEmitCartEvent } from '../../events'
import { reportTelemetryError as mockedReportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const emitCartEventMock = mockedEmitCartEvent as jest.Mock
const reportTelemetryErrorMock = mockedReportTelemetryError as jest.Mock

type Row = Record<string, any>

let seededCarts: Row[] = []
let seededCartLines: Row[] = []
let seededProducts: Row[] = []
let seededVariants: Row[] = []
let seededPromotionApplications: Row[] = []

function readField(row: Row, key: string): unknown {
  const value = row[key]
  if (key === 'product' && value && typeof value === 'object') return (value as { id?: string }).id
  return value
}

function matchesSimpleWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value === undefined) return true
    const actual = readField(row, key)
    if (value && typeof value === 'object' && !(value instanceof Date) && '$in' in value) {
      return (value as { $in: unknown[] }).$in.includes(actual)
    }
    return (actual ?? null) === (value ?? null)
  })
}

function filterRows(rows: Row[], where: Row, options?: Row): Row[] {
  const found = rows.filter((row) => matchesSimpleWhere(row, where))
  if (options?.orderBy?.lineNumber) found.sort((left, right) => left.lineNumber - right.lineNumber)
  return found
}

const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Row, options?: Row) => {
  if (entity === Cart) return filterRows(seededCarts, where)
  if (entity === CartLine) return filterRows(seededCartLines, where, options)
  if (entity === CatalogProduct) return filterRows(seededProducts, where)
  if (entity === CatalogProductVariant) return filterRows(seededVariants, where)
  if (entity === CatalogProductPrice) return [{ id: 'price-row-1', tenantId: TENANT_ID, organizationId: ORG_ID }]
  if (entity === CartPromotionApplication) return filterRows(seededPromotionApplications, where)
  return []
})

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Row) => {
  if (entity === Cart) return filterRows(seededCarts, where)[0] ?? null
  if (entity === CartLine) return filterRows(seededCartLines, where)[0] ?? null
  return null
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Row, Row])),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...(args as [unknown, unknown, Row])),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { buildTrustedCommandContext } from '@open-mercato/shared/lib/commands/trusted-context'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type {
  CartProposalBuyerContext,
  CartProposalCreateInput,
  CartProposalCreateResult,
  CartProposalRejectInput,
  CartProposalRejectResult,
} from '../proposal'
import '../proposal'
import '../cart'
import '../lines'

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const ORG_ID = '00000000-0000-4000-8000-000000000002'
const TARGET_CART_ID = '00000000-0000-4000-8000-000000000003'
const AUTHOR_USER_ID = '00000000-0000-4000-8000-000000000004'
const PRODUCT_1 = '00000000-0000-4000-8000-000000000101'
const PRODUCT_2 = '00000000-0000-4000-8000-000000000102'
const PRODUCT_MULTI = '00000000-0000-4000-8000-000000000103'
const PRODUCT_CONFIGURABLE = '00000000-0000-4000-8000-000000000104'
const PRODUCT_SOLE = '00000000-0000-4000-8000-000000000105'
const VARIANT_OF_2 = '00000000-0000-4000-8000-000000000201'
const VARIANT_MULTI_A = '00000000-0000-4000-8000-000000000202'
const VARIANT_MULTI_B = '00000000-0000-4000-8000-000000000203'
const VARIANT_CONFIGURABLE = '00000000-0000-4000-8000-000000000204'
const VARIANT_SOLE = '00000000-0000-4000-8000-000000000205'
const UNKNOWN_PRODUCT = '00000000-0000-4000-8000-000000000999'

function makeCartFixture(overrides: Row = {}): Row {
  const now = new Date('2026-03-01T00:00:00.000Z')
  return {
    id: TARGET_CART_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    tokenHash: 'target-token-hash',
    storeId: '00000000-0000-4000-8000-000000000301',
    channel: 'api',
    kind: 'basket',
    proposedToCartId: null,
    status: 'active',
    currencyCode: 'EUR',
    locale: 'de-DE',
    customerId: 'stale-customer',
    customerIds: ['stale-customer'],
    customerUserId: '00000000-0000-4000-8000-000000000302',
    customerGroupIds: ['stale-group'],
    priceKindId: 'stale-price-kind',
    taxMode: 'net',
    buyerDigest: 'stale-digest',
    salesChannelId: '00000000-0000-4000-8000-000000000303',
    totals: {},
    totalsComputedAt: now,
    lastActivityAt: now,
    resolvedAt: null,
    expiresAt: new Date('2099-01-01T00:00:00.000Z'),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeProductFixture(overrides: Row = {}): Row {
  return {
    id: PRODUCT_1,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    title: 'Widget',
    sku: 'WIDGET-1',
    productType: 'simple',
    isConfigurable: false,
    minOrderQty: null,
    maxOrderQty: null,
    orderQtyIncrement: null,
    deletedAt: null,
    isActive: true,
    ...overrides,
  }
}

function makeVariantFixture(id: string, productId: string, overrides: Row = {}): Row {
  return {
    id,
    product: { id: productId },
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    sku: `SKU-${id.slice(-3)}`,
    optionValues: null,
    deletedAt: null,
    isActive: true,
    ...overrides,
  }
}

function makeBuyerContext(overrides: Partial<CartProposalBuyerContext> = {}): CartProposalBuyerContext {
  return {
    customerId: 'buyer-customer',
    customerIds: ['buyer-customer', 'buyer-company'],
    customerGroupIds: ['buyer-group'],
    priceKindId: 'buyer-price-kind',
    taxMode: 'gross',
    currencyCode: 'PLN',
    buyerDigest: 'buyer-digest',
    ...overrides,
  }
}

function makeResolvedLinePrice(overrides: Row = {}) {
  return {
    priceRow: { id: 'price-row-1' },
    amountNet: 10,
    amountGross: 12,
    taxRatePercent: 20,
    priceIsPromotional: false,
    currentTier: { minQuantity: 1, maxQuantity: null, amountNet: 10, amountGross: 12 },
    nextTier: null,
    tiers: [],
    ...overrides,
  }
}

let lineIdCounter = 0

function makeEm() {
  const em: any = {
    fork: jest.fn(),
    create: jest.fn((_ctor: unknown, data: Row) => {
      if (data.kind === 'proposal') return { ...data }
      return { id: `00000000-0000-4000-9000-${String(++lineIdCounter).padStart(12, '0')}`, deletedAt: null, ...data }
    }),
    persist: jest.fn((row: Row) => {
      const target = 'kind' in row ? seededCarts : seededCartLines
      if (!target.includes(row)) target.push(row)
    }),
    flush: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async (entity: unknown, where: Row, data: Row) => {
      if (entity !== Cart) return 0
      const rows = filterRows(seededCarts, where)
      rows.forEach((row) => Object.assign(row, data))
      return rows.length
    }),
    find: jest.fn(async (entity: unknown, where: Row) => {
      if (entity === CartLine) return filterRows(seededCartLines, where)
      if (entity === CartPromotionApplication) return filterRows(seededPromotionApplications, where)
      return []
    }),
    findOne: jest.fn(async () => null),
    execute: jest.fn(async () => [{ locked: true }]),
    refresh: jest.fn(async (row: Row) => row),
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
  }
  em.fork.mockReturnValue(em)
  return em
}

function makeDocumentTotalsFixture(lines: Array<Record<string, any>>) {
  const subtotalNetAmount = lines.reduce((sum, line) => sum + (line.unitPriceNet ?? 0) * line.quantity, 0)
  const subtotalGrossAmount = lines.reduce((sum, line) => sum + (line.unitPriceGross ?? 0) * line.quantity, 0)
  return {
    totals: {
      subtotalNetAmount,
      subtotalGrossAmount,
      discountTotalAmount: 0,
      taxTotalAmount: subtotalGrossAmount - subtotalNetAmount,
      grandTotalNetAmount: subtotalNetAmount,
      grandTotalGrossAmount: subtotalGrossAmount,
    },
  }
}

function makeRbacService(grant = true) {
  return { userHasAllFeatures: jest.fn(async () => grant) }
}

function allVisibleScopedService() {
  return {
    loadScopedProducts: jest.fn(async (_em: unknown, ids: string[]) => {
      const result = new Map<string, { id: string; categoryIds: string[]; tagIds: string[]; isActive: boolean }>()
      for (const id of ids) result.set(id, { id, categoryIds: ['allowed'], tagIds: [], isActive: true })
      return result
    }),
  }
}

type ContextOptions = {
  em: unknown
  auth?: CommandRuntimeContext['auth']
  systemActor?: boolean
  tenantId?: string
  rbacService?: unknown
  catalogBuyerPricingService?: unknown
  catalogScopedProductService?: unknown
  policyResolutionService?: unknown
  promotionsService?: unknown
  codeService?: unknown
}

function makeContainer(opts: ContextOptions) {
  const dataEngine = { markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn(async () => {}) }
  return {
    register: jest.fn(),
    resolve: (token: string): any => {
      if (token === 'em') return opts.em
      if (token === 'dataEngine') return dataEngine
      if (token === 'rbacService') return opts.rbacService ?? makeRbacService()
      if (token === 'catalogBuyerPricingService') {
        return opts.catalogBuyerPricingService ?? { resolveLinePrice: jest.fn(async () => makeResolvedLinePrice()) }
      }
      if (token === 'salesCalculationService') {
        return {
          calculateLine: jest.fn(async ({ line }: any) => ({
            line,
            netAmount: (line.unitPriceNet ?? 0) * line.quantity,
            grossAmount: (line.unitPriceGross ?? 0) * line.quantity,
            taxAmount: 0,
            discountAmount: 0,
            adjustments: [],
          })),
          calculateDocumentTotals: jest.fn(async ({ lines }: any) => makeDocumentTotalsFixture(lines)),
        }
      }
      if (token === 'promotionsService') {
        return (
          opts.promotionsService ?? {
            evaluate: jest.fn(async () => ({ appliedPromotions: [] })),
            extendReservation: jest.fn(async () => undefined),
            reserveCode: jest.fn(),
            releaseCode: jest.fn(),
          }
        )
      }
      if (token === 'policyResolutionService') {
        if (opts.policyResolutionService) return opts.policyResolutionService
        throw new Error('policyResolutionService not registered (availability disabled)')
      }
      if (token === 'catalogScopedProductService') return opts.catalogScopedProductService ?? allVisibleScopedService()
      if (token === 'promotionCodeService') return opts.codeService
      if (token === 'customerGroupsService') return undefined
      throw new Error(`Unexpected DI token: ${token}`)
    },
  }
}

function makeCtx(opts: ContextOptions): CommandRuntimeContext {
  return {
    container: makeContainer(opts) as any,
    auth: opts.auth === undefined ? { sub: AUTHOR_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID } : opts.auth,
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
    ...(opts.systemActor !== undefined ? { systemActor: opts.systemActor } : {}),
    ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
  }
}

function getHandler<I, R>(id: string): CommandHandler<I, R> {
  const handler = commandRegistry.get<I, R>(id)
  if (!handler) throw new Error(`command ${id} not registered`)
  return handler
}

async function captureError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (err) {
    return err
  }
  throw new Error('expected the promise to reject, but it resolved')
}

function expectCrudHttpError(err: unknown, status: number, code?: string): void {
  expect(isCrudHttpError(err)).toBe(true)
  expect((err as { status: number }).status).toBe(status)
  if (code) expect((err as { body?: { code?: string } }).body?.code).toBe(code)
}

function resetFixtures() {
  seededCarts = [makeCartFixture()]
  seededCartLines = []
  seededProducts = [
    makeProductFixture(),
    makeProductFixture({ id: PRODUCT_2, sku: 'WIDGET-2' }),
    makeProductFixture({ id: PRODUCT_MULTI, sku: 'MULTI' }),
    makeProductFixture({ id: PRODUCT_CONFIGURABLE, sku: 'CONF', productType: 'configurable', isConfigurable: true }),
    makeProductFixture({ id: PRODUCT_SOLE, sku: 'SOLE' }),
  ]
  seededVariants = [
    makeVariantFixture(VARIANT_OF_2, PRODUCT_2),
    makeVariantFixture(VARIANT_MULTI_A, PRODUCT_MULTI),
    makeVariantFixture(VARIANT_MULTI_B, PRODUCT_MULTI),
    makeVariantFixture(VARIANT_CONFIGURABLE, PRODUCT_CONFIGURABLE),
    makeVariantFixture(VARIANT_SOLE, PRODUCT_SOLE),
  ]
  seededPromotionApplications = []
  lineIdCounter = 0
  jest.clearAllMocks()
}

const createHandler = () => getHandler<CartProposalCreateInput, CartProposalCreateResult>('cart.proposal.create')

function createInput(overrides: Partial<CartProposalCreateInput> = {}): CartProposalCreateInput {
  return {
    targetCartId: TARGET_CART_ID,
    lines: [{ productId: PRODUCT_1, quantity: '2' }],
    buyerContext: makeBuyerContext(),
    ...overrides,
  }
}

function proposalCartOf(result: CartProposalCreateResult): Row {
  const row = seededCarts.find((cart) => cart.id === result.proposalCartId)
  if (!row) throw new Error('proposal cart was not persisted')
  return row
}

describe('cart.proposal.create', () => {
  beforeEach(resetFixtures)

  it('stores the buyer identity from buyerContext and the non-identity fields and currency from the target (PROP-21)', async () => {
    const result = await createHandler().execute(createInput(), makeCtx({ em: makeEm() }))
    const proposal = proposalCartOf(result)

    expect(proposal).toMatchObject({
      kind: 'proposal',
      proposedToCartId: TARGET_CART_ID,
      status: 'active',
      customerId: 'buyer-customer',
      customerIds: ['buyer-customer', 'buyer-company'],
      customerGroupIds: ['buyer-group'],
      priceKindId: 'buyer-price-kind',
      taxMode: 'gross',
      buyerDigest: 'buyer-digest',
      customerUserId: '00000000-0000-4000-8000-000000000302',
      locale: 'de-DE',
      channel: 'api',
      storeId: '00000000-0000-4000-8000-000000000301',
      salesChannelId: '00000000-0000-4000-8000-000000000303',
      currencyCode: 'EUR',
      requiresApproval: false,
    })
    expect(proposal.id).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/))
    expect(proposal.tokenHash).toEqual(expect.any(String))
    expect(JSON.stringify(result)).not.toContain(proposal.tokenHash)
  })

  it('prices every line under the proposal cart, never the author or the target stored context (R14)', async () => {
    const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
    await createHandler().execute(createInput(), makeCtx({ em: makeEm(), catalogBuyerPricingService: { resolveLinePrice } }))

    expect(resolveLinePrice).toHaveBeenCalledTimes(1)
    const [, , context] = resolveLinePrice.mock.calls[0] as unknown as [unknown, unknown, Row]
    expect(context).toMatchObject({
      customerId: 'buyer-customer',
      customerIds: ['buyer-customer', 'buyer-company'],
      customerGroupIds: ['buyer-group'],
      priceKindId: 'buyer-price-kind',
      currencyCode: 'EUR',
    })
  })

  it('falls back to the target tax mode when buyerContext.taxMode is null, and never uses buyerContext.currencyCode', async () => {
    const result = await createHandler().execute(
      createInput({ buyerContext: makeBuyerContext({ taxMode: null, currencyCode: 'PLN' }) }),
      makeCtx({ em: makeEm() }),
    )
    expect(proposalCartOf(result)).toMatchObject({ taxMode: 'net', currencyCode: 'EUR' })
  })

  it('writes the authenticated principal as the rep author and emits a persistent, scoped cart.proposal.created', async () => {
    const result = await createHandler().execute(
      createInput({ lines: [{ productId: PRODUCT_1, quantity: '1' }, { productId: PRODUCT_SOLE, quantity: '1' }] }),
      makeCtx({ em: makeEm() }),
    )
    const lines = seededCartLines.filter((line) => line.cartId === result.proposalCartId)
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).toMatchObject({ addedByActorType: 'rep', addedByActorId: AUTHOR_USER_ID, origin: 'customer' })
    }
    expect(lines.map((line) => line.lineNumber)).toEqual([1, 2])
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.proposal.created',
      {
        proposalCartId: result.proposalCartId,
        targetCartId: TARGET_CART_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        authoredByActorType: 'rep',
        authoredByActorId: AUTHOR_USER_ID,
        lineCount: 2,
      },
      { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('returns CartLineSnapshot lines and the persisted expiresAt as an ISO string', async () => {
    const result = await createHandler().execute(createInput(), makeCtx({ em: makeEm() }))
    const proposal = proposalCartOf(result)

    expect(result.expiresAt).toBe((proposal.expiresAt as Date).toISOString())
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]).toMatchObject({
      cartId: result.proposalCartId,
      productId: PRODUCT_1,
      quantity: '2',
      unitPriceNet: '10',
      unitPriceGross: '12',
      priceRowId: 'price-row-1',
      addedByActorType: 'rep',
    })
    expect(Object.keys(result.lines[0])).toEqual(expect.arrayContaining(['lineTotals', 'pricedAt', 'origin', 'tenantId']))
    expect(result.rejectedLines).toEqual([])
    expect(result.warnings).toBeUndefined()
    expect(result).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('defaults the TTL to 72 h, honours an explicit ttlSeconds, and refuses one out of range (400)', async () => {
    const before = Date.now()
    const defaulted = await createHandler().execute(createInput(), makeCtx({ em: makeEm() }))
    const defaultMs = new Date(defaulted.expiresAt).getTime() - before
    expect(defaultMs).toBeGreaterThanOrEqual(259_200 * 1000 - 5_000)
    expect(defaultMs).toBeLessThanOrEqual(259_200 * 1000 + 5_000)

    const explicit = await createHandler().execute(createInput({ ttlSeconds: 3600 }), makeCtx({ em: makeEm() }))
    const explicitMs = new Date(explicit.expiresAt).getTime() - before
    expect(explicitMs).toBeGreaterThanOrEqual(3_600_000 - 5_000)
    expect(explicitMs).toBeLessThanOrEqual(3_600_000 + 5_000)

    for (const ttlSeconds of [3599, 1_209_601, 7200.5]) {
      expectCrudHttpError(await captureError(() => createHandler().execute(createInput({ ttlSeconds }), makeCtx({ em: makeEm() }))), 400)
    }
  })

  it('refuses an empty or oversized lines array, a non-uuid product id and an unknown line key (400)', async () => {
    const tooMany = Array.from({ length: 101 }, () => ({ productId: PRODUCT_1, quantity: '1' }))
    const invalidLines = [
      [],
      tooMany,
      [{ productId: 'not-a-uuid', quantity: '1' }],
      [{ productId: PRODUCT_1, quantity: '1', addedByActorId: AUTHOR_USER_ID }],
      [{ productId: PRODUCT_1, quantity: '1', codeString: 'SAVE10' }],
    ]
    for (const lines of invalidLines) {
      const err = await captureError(() =>
        createHandler().execute(createInput({ lines: lines as CartProposalCreateInput['lines'] }), makeCtx({ em: makeEm() })),
      )
      expectCrudHttpError(err, 400)
    }
  })

  it('refuses a call without buyerContext (400)', async () => {
    const err = await captureError(() =>
      createHandler().execute({ targetCartId: TARGET_CART_ID, lines: [{ productId: PRODUCT_1, quantity: '1' }] } as CartProposalCreateInput, makeCtx({ em: makeEm() })),
    )
    expectCrudHttpError(err, 400)
  })

  it('never reserves a promotion code (S14)', async () => {
    const reserveCode = jest.fn()
    await createHandler().execute(
      { ...createInput(), codeString: 'SAVE10' } as CartProposalCreateInput,
      makeCtx({
        em: makeEm(),
        promotionsService: { evaluate: jest.fn(async () => ({ appliedPromotions: [] })), extendReservation: jest.fn(), releaseCode: jest.fn(), reserveCode },
      }),
    )
    expect(reserveCode).not.toHaveBeenCalled()
    expect(seededPromotionApplications).toHaveLength(0)
  })

  it('merges two inputs for the same product, variant and configuration into one line', async () => {
    const result = await createHandler().execute(
      createInput({
        lines: [
          { productId: PRODUCT_1, quantity: '1', configuration: { color: 'red', size: 'M' } },
          { productId: PRODUCT_1, quantity: '2.5', configuration: { size: 'M', color: 'red' } },
        ],
      }),
      makeCtx({ em: makeEm() }),
    )
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0].quantity).toBe('3.5')
  })

  it('answers 404 for a malformed target id without reading', async () => {
    const em = makeEm()
    expectCrudHttpError(await captureError(() => createHandler().execute(createInput({ targetCartId: 'not-a-uuid' }), makeCtx({ em }))), 404)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  describe('quantity rules, as cart.lines.bulkAdd applies them', () => {
    it('caps a merged quantity at the maximum and discloses it as quantity_capped', async () => {
      seededProducts = seededProducts.map((product) => (product.id === PRODUCT_1 ? { ...product, maxOrderQty: 3 } : product))
      const result = await createHandler().execute(
        createInput({ lines: [{ productId: PRODUCT_1, quantity: '2' }, { productId: PRODUCT_1, quantity: '2' }] }),
        makeCtx({ em: makeEm() }),
      )
      expect(result.lines).toHaveLength(1)
      expect(Number(result.lines[0].quantity)).toBe(3)
      expect(result.rejectedLines).toEqual([])
      expect(result.warnings).toEqual([{ code: 'quantity_capped', productId: PRODUCT_1, variantId: null }])
    })

    it('checks each entry on its own before summing: an entry below the minimum is rejected even if the sum would pass', async () => {
      seededProducts = seededProducts.map((product) => (product.id === PRODUCT_1 ? { ...product, minOrderQty: 2 } : product))
      const result = await createHandler().execute(
        createInput({ lines: [{ productId: PRODUCT_1, quantity: '3' }, { productId: PRODUCT_1, quantity: '1' }] }),
        makeCtx({ em: makeEm() }),
      )
      expect(result.lines).toHaveLength(1)
      expect(Number(result.lines[0].quantity)).toBe(3)
      expect(result.rejectedLines).toEqual([{ productId: PRODUCT_1, variantId: null, reason: 'product_unavailable' }])
    })
  })

  it('emits the visibility event only after the proposal committed, never for a failed write', async () => {
    const scoped = {
      loadScopedProducts: jest.fn(async () => new Map([
        [PRODUCT_1, { id: PRODUCT_1, categoryIds: ['allowed'], tagIds: [], isActive: true }],
        [PRODUCT_2, { id: PRODUCT_2, categoryIds: ['blocked'], tagIds: [], isActive: true }],
      ])),
    }
    seededCarts = [makeCartFixture({ channel: 'storefront' })]
    const em = makeEm()
    em.flush.mockRejectedValueOnce(new Error('flush failed'))
    await expect(
      createHandler().execute(
        createInput({
          lines: [{ productId: PRODUCT_1, quantity: '1' }, { productId: PRODUCT_2, variantId: VARIANT_OF_2, quantity: '1' }],
          buyerContext: makeBuyerContext({ assortmentScope: [{ categoryIds: ['allowed'] }] }),
        }),
        makeCtx({ em, catalogScopedProductService: scoped }),
      ),
    ).rejects.toThrow('flush failed')
    expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.line.visibility_rejected')).toBe(false)
  })

  describe('authorization and attribution', () => {
    it('refuses without an authenticated principal (403)', async () => {
      expectCrudHttpError(await captureError(() => createHandler().execute(createInput(), makeCtx({ em: makeEm(), auth: null }))), 403)
    })

    it('refuses a principal lacking cart.proposals.author in the selected organization (403)', async () => {
      const rbacService = makeRbacService(false)
      const err = await captureError(() => createHandler().execute(createInput(), makeCtx({ em: makeEm(), rbacService })))
      expectCrudHttpError(err, 403)
      expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(AUTHOR_USER_ID, ['cart.proposals.author'], { tenantId: TENANT_ID, organizationId: ORG_ID })
      expect(seededCarts).toHaveLength(1)
    })

    it('writes an API key acting for a user as that user, and checks the feature on the key subject (D-CA8-4)', async () => {
      const rbacService = makeRbacService()
      const keyUserId = '00000000-0000-4000-8000-000000000501'
      const result = await createHandler().execute(
        createInput(),
        makeCtx({
          em: makeEm(),
          rbacService,
          auth: { sub: 'api_key:key-1', tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true, userId: keyUserId, keyId: '00000000-0000-4000-8000-000000000502' },
        }),
      )
      expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith('api_key:key-1', ['cart.proposals.author'], expect.any(Object))
      expect(result.lines[0].addedByActorId).toBe(keyUserId)
    })

    it('writes a plain API key as its key id, never the api_key subject (D-CA8-4)', async () => {
      const keyId = '00000000-0000-4000-8000-000000000502'
      const result = await createHandler().execute(
        createInput(),
        makeCtx({ em: makeEm(), auth: { sub: `api_key:${keyId}`, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true, keyId } }),
      )
      expect(result.lines[0].addedByActorId).toBe(keyId)
      expect(emitCartEventMock).toHaveBeenCalledWith('cart.proposal.created', expect.objectContaining({ authoredByActorId: keyId }), expect.any(Object))
    })

    it('checks a trusted user context against rbac with fresh features and writes that user (D-R5-14, PROP-17)', async () => {
      const originalAuthor = '00000000-0000-4000-8000-000000000601'
      const trusted = buildTrustedCommandContext({ tenantId: TENANT_ID, organizationId: ORG_ID, actorType: 'user', actorId: originalAuthor, reason: 'assisted_selling.reauthor' })
      const rbacService = makeRbacService()
      const em = makeEm()
      const ctx: CommandRuntimeContext = { ...trusted.ctx, container: makeContainer({ em, rbacService }) as any }
      const result = await createHandler().execute(createInput(), ctx)
      expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(originalAuthor, ['cart.proposals.author'], { tenantId: TENANT_ID, organizationId: ORG_ID })
      expect(result.lines[0].addedByActorId).toBe(originalAuthor)

      const denied: CommandRuntimeContext = { ...trusted.ctx, container: makeContainer({ em: makeEm(), rbacService: makeRbacService(false) }) as any }
      expectCrudHttpError(await captureError(() => createHandler().execute(createInput(), denied)), 403)
    })

    it('refuses a trusted system context: the author must be a principal (403)', async () => {
      const trusted = buildTrustedCommandContext({ tenantId: TENANT_ID, organizationId: ORG_ID, actorType: 'system', reason: 'test' })
      const ctx: CommandRuntimeContext = { ...trusted.ctx, container: makeContainer({ em: makeEm() }) as any }
      expectCrudHttpError(await captureError(() => createHandler().execute(createInput(), ctx)), 403)
    })
  })

  describe('target state', () => {
    it('answers 404 for an unknown id, another organization’s basket and a proposal cart', async () => {
      seededCarts = [
        makeCartFixture({ organizationId: '00000000-0000-4000-8000-000000000777' }),
        makeCartFixture({ id: '00000000-0000-4000-8000-000000000778', kind: 'proposal', proposedToCartId: TARGET_CART_ID }),
      ]
      for (const targetCartId of [TARGET_CART_ID, '00000000-0000-4000-8000-000000000778', UNKNOWN_PRODUCT]) {
        expectCrudHttpError(await captureError(() => createHandler().execute(createInput({ targetCartId }), makeCtx({ em: makeEm() }))), 404)
      }
    })

    it('refuses a locked target with 423 cart_locked', async () => {
      seededCarts = [makeCartFixture({ status: 'locked', checkoutSessionId: 'session-1' })]
      expectCrudHttpError(await captureError(() => createHandler().execute(createInput(), makeCtx({ em: makeEm() }))), 423, 'cart_locked')
    })

    it.each(['merged', 'expired', 'converted'])('refuses a %s target with 409 cart_not_active', async (status) => {
      seededCarts = [makeCartFixture({ status })]
      expectCrudHttpError(await captureError(() => createHandler().execute(createInput(), makeCtx({ em: makeEm() }))), 409, 'cart_not_active')
    })

    it('does not reactivate an abandoned target: authoring is not buyer activity', async () => {
      seededCarts = [makeCartFixture({ status: 'abandoned' })]
      const em = makeEm()
      await createHandler().execute(createInput(), makeCtx({ em }))
      expect(seededCarts[0]).toMatchObject({ id: TARGET_CART_ID, status: 'abandoned' })
      expect(em.nativeUpdate).not.toHaveBeenCalled()
    })
  })

  describe('assortment scope (§6a.4 I7, rev 10.7)', () => {
    beforeEach(() => {
      seededCarts = [makeCartFixture({ channel: 'storefront' })]
    })

    it('refuses a storefront target whose buyerContext omits the scope key (400)', async () => {
      const err = await captureError(() => createHandler().execute(createInput(), makeCtx({ em: makeEm() })))
      expectCrudHttpError(err, 400, 'assortment_scope_required_for_storefront_channel')
      expect(seededCarts).toHaveLength(1)
    })

    it('admits every line under a resolved null scope', async () => {
      const result = await createHandler().execute(
        createInput({ buyerContext: makeBuyerContext({ assortmentScope: null }) }),
        makeCtx({ em: makeEm() }),
      )
      expect(result.lines).toHaveLength(1)
    })

    it('rejects every line under a resolved [] scope (422 proposal_empty, nothing created)', async () => {
      const scoped = { loadScopedProducts: jest.fn(async (_em: unknown, ids: string[]) => new Map(ids.map((id) => [id, { id, categoryIds: [], tagIds: [], isActive: true }]))) }
      const err = await captureError(() =>
        createHandler().execute(
          createInput({ buyerContext: makeBuyerContext({ assortmentScope: [] }) }),
          makeCtx({ em: makeEm(), catalogScopedProductService: scoped }),
        ),
      )
      expectCrudHttpError(err, 422, 'proposal_empty')
      expect((err as { body: Row }).body.rejectedLines).toEqual([{ productId: PRODUCT_1, variantId: null, reason: 'product_unavailable' }])
      expect(seededCarts).toHaveLength(1)
      expect(seededCartLines).toHaveLength(0)
      expect(emitCartEventMock).toHaveBeenCalledWith(
        'cart.line.visibility_rejected',
        expect.objectContaining({ cartId: TARGET_CART_ID, rejectedCount: 1, triggeredBy: 'proposal_create' }),
        expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID }),
      )
    })

    it('reports a restricted product in rejectedLines and warnings and emits one visibility event for the call', async () => {
      const scoped = {
        loadScopedProducts: jest.fn(async () => new Map([
          [PRODUCT_1, { id: PRODUCT_1, categoryIds: ['allowed'], tagIds: [], isActive: true }],
          [PRODUCT_2, { id: PRODUCT_2, categoryIds: ['blocked'], tagIds: [], isActive: true }],
        ])),
      }
      const result = await createHandler().execute(
        createInput({
          lines: [{ productId: PRODUCT_1, quantity: '1' }, { productId: PRODUCT_2, variantId: VARIANT_OF_2, quantity: '1' }],
          buyerContext: makeBuyerContext({ assortmentScope: [{ categoryIds: ['allowed'] }] }),
        }),
        makeCtx({ em: makeEm(), catalogScopedProductService: scoped }),
      )
      expect(scoped.loadScopedProducts).toHaveBeenCalledTimes(1)
      expect(result.lines.map((line) => line.productId)).toEqual([PRODUCT_1])
      expect(result.rejectedLines).toEqual([{ productId: PRODUCT_2, variantId: VARIANT_OF_2, reason: 'product_unavailable' }])
      expect(result.warnings).toEqual([{ code: 'product_unavailable', productId: PRODUCT_2, variantId: VARIANT_OF_2 }])
      const visibilityCalls = emitCartEventMock.mock.calls.filter(([eventId]) => eventId === 'cart.line.visibility_rejected')
      expect(visibilityCalls).toHaveLength(1)
      expect(visibilityCalls[0][1]).toMatchObject({ cartId: TARGET_CART_ID, rejectedCount: 1, triggeredBy: 'proposal_create' })
    })

    it('ignores buyerContext.assortmentScope for a non-storefront target', async () => {
      seededCarts = [makeCartFixture({ channel: 'pos' })]
      const scoped = allVisibleScopedService()
      const result = await createHandler().execute(
        createInput({ buyerContext: makeBuyerContext({ assortmentScope: [] }) }),
        makeCtx({ em: makeEm(), catalogScopedProductService: scoped }),
      )
      expect(result.lines).toHaveLength(1)
      expect(scoped.loadScopedProducts).not.toHaveBeenCalled()
    })
  })

  describe('variants (§7a.2, D-CA8-2)', () => {
    it('rejects a product with several active variants and no variantId as variant_required', async () => {
      const result = await createHandler().execute(
        createInput({ lines: [{ productId: PRODUCT_1, quantity: '1' }, { productId: PRODUCT_MULTI, quantity: '1' }] }),
        makeCtx({ em: makeEm() }),
      )
      expect(result.rejectedLines).toEqual([{ productId: PRODUCT_MULTI, variantId: null, reason: 'variant_required' }])
      expect(result.warnings).toEqual([{ code: 'variant_required', productId: PRODUCT_MULTI, variantId: null }])
    })

    it('rejects a configurable product with one active variant and no variantId as variant_required', async () => {
      const err = await captureError(() =>
        createHandler().execute(createInput({ lines: [{ productId: PRODUCT_CONFIGURABLE, quantity: '1' }] }), makeCtx({ em: makeEm() })),
      )
      expectCrudHttpError(err, 422, 'proposal_empty')
      expect((err as { body: Row }).body.rejectedLines).toEqual([{ productId: PRODUCT_CONFIGURABLE, variantId: null, reason: 'variant_required' }])
    })

    it('resolves a simple product with exactly one active variant to that variant (#7709)', async () => {
      const result = await createHandler().execute(createInput({ lines: [{ productId: PRODUCT_SOLE, quantity: '1' }] }), makeCtx({ em: makeEm() }))
      expect(result.lines[0]).toMatchObject({ productId: PRODUCT_SOLE, variantId: VARIANT_SOLE, sku: 'SKU-205' })
    })

    it('creates the line at the variant when the variantId is given (PROP-19)', async () => {
      const result = await createHandler().execute(
        createInput({ lines: [{ productId: PRODUCT_MULTI, variantId: VARIANT_MULTI_B, quantity: '1' }] }),
        makeCtx({ em: makeEm() }),
      )
      expect(result.lines[0]).toMatchObject({ productId: PRODUCT_MULTI, variantId: VARIANT_MULTI_B })
      expect(result.rejectedLines).toEqual([])
    })

    it('prices a product without active variants from its product-level rows', async () => {
      const result = await createHandler().execute(createInput({ lines: [{ productId: PRODUCT_1, variantId: '', quantity: '1' }] }), makeCtx({ em: makeEm() }))
      expect(result.lines[0]).toMatchObject({ productId: PRODUCT_1, variantId: null })
    })

    it('rejects a variant of another product before pricing (product_unavailable)', async () => {
      const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice())
      const result = await createHandler().execute(
        createInput({ lines: [{ productId: PRODUCT_1, quantity: '1' }, { productId: PRODUCT_1, variantId: VARIANT_OF_2, quantity: '1' }] }),
        makeCtx({ em: makeEm(), catalogBuyerPricingService: { resolveLinePrice } }),
      )
      expect(result.rejectedLines).toEqual([{ productId: PRODUCT_1, variantId: VARIANT_OF_2, reason: 'product_unavailable' }])
      expect(resolveLinePrice).toHaveBeenCalledTimes(1)
      expect(seededCartLines.some((line) => line.variantId === VARIANT_OF_2)).toBe(false)
    })
  })

  describe('product_unavailable', () => {
    it('collapses an unknown product, a non-positive quantity, a quantity rule and a missing price row into product_unavailable', async () => {
      seededProducts = seededProducts.map((product) => (product.id === PRODUCT_2 ? { ...product, minOrderQty: 5 } : product))
      seededVariants = seededVariants.filter((variant) => variant.id !== VARIANT_OF_2)
      const resolveLinePrice = jest.fn(async (_em: unknown, _rows: unknown, context: Row) =>
        context.quantity === 3 ? makeResolvedLinePrice({ priceRow: null }) : makeResolvedLinePrice(),
      )
      const result = await createHandler().execute(
        createInput({
          lines: [
            { productId: PRODUCT_1, quantity: '1' },
            { productId: UNKNOWN_PRODUCT, quantity: '1' },
            { productId: PRODUCT_SOLE, quantity: '0' },
            { productId: PRODUCT_2, quantity: '1' },
            { productId: PRODUCT_SOLE, quantity: '3' },
          ],
        }),
        makeCtx({ em: makeEm(), catalogBuyerPricingService: { resolveLinePrice } }),
      )
      expect(result.lines.map((line) => line.productId)).toEqual([PRODUCT_1])
      expect(result.rejectedLines).toEqual([
        { productId: UNKNOWN_PRODUCT, variantId: null, reason: 'product_unavailable' },
        { productId: PRODUCT_SOLE, variantId: null, reason: 'product_unavailable' },
        { productId: PRODUCT_2, variantId: null, reason: 'product_unavailable' },
        { productId: PRODUCT_SOLE, variantId: null, reason: 'product_unavailable' },
      ])
      expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.line.visibility_rejected')).toBe(false)
    })

    it('refuses with 422 proposal_empty when no line can be priced, and creates nothing', async () => {
      const resolveLinePrice = jest.fn(async () => makeResolvedLinePrice({ priceRow: null }))
      const em = makeEm()
      const err = await captureError(() => createHandler().execute(createInput(), makeCtx({ em, catalogBuyerPricingService: { resolveLinePrice } })))
      expectCrudHttpError(err, 422, 'proposal_empty')
      expect(em.persist).not.toHaveBeenCalled()
      expect(seededCarts).toHaveLength(1)
      expect(emitCartEventMock.mock.calls.some(([eventId]) => eventId === 'cart.proposal.created')).toBe(false)
    })
  })
})

describe('every basket-only command still refuses a kind = proposal cart (regression guard)', () => {
  const PROPOSAL_ID = '00000000-0000-4000-8000-000000000900'

  beforeEach(() => {
    resetFixtures()
    seededCarts = [makeCartFixture({ id: PROPOSAL_ID, kind: 'proposal', proposedToCartId: TARGET_CART_ID })]
  })

  it('cart.get answers found: false for a proposal id', async () => {
    const handler = getHandler<Row, Row>('cart.get')
    const result = await handler.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, cartId: PROPOSAL_ID }, makeCtx({ em: makeEm() }))
    expect(result).toEqual({ found: false })
  })

  it('cart.lines.add answers 404 for a proposal id', async () => {
    const handler = getHandler<Row, Row>('cart.lines.add')
    const err = await captureError(() =>
      handler.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, cartId: PROPOSAL_ID, productId: PRODUCT_1, quantity: '1', addedByActorType: 'rep' },
        makeCtx({ em: makeEm() }),
      ),
    )
    expectCrudHttpError(err, 404)
  })
})


describe('cart.proposal.reject', () => {
  const PROPOSAL_ID = '00000000-0000-4000-8000-000000000800'
  const SECOND_AUTHOR = '00000000-0000-4000-8000-000000000801'
  const rejectHandler = () => getHandler<CartProposalRejectInput, CartProposalRejectResult>('cart.proposal.reject')
  const rejectInput = (rejectedBy: 'buyer' | 'author'): CartProposalRejectInput => ({
    proposalCartId: PROPOSAL_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    rejectedBy,
  })
  const proposalLine = (overrides: Row): Row => ({
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: PROPOSAL_ID,
    productId: PRODUCT_1,
    variantId: null,
    origin: 'customer',
    addedByActorType: 'rep',
    addedByActorId: AUTHOR_USER_ID,
    deletedAt: null,
    ...overrides,
  })

  beforeEach(() => {
    resetFixtures()
    seededCarts.push(makeCartFixture({ id: PROPOSAL_ID, kind: 'proposal', proposedToCartId: TARGET_CART_ID }))
    seededCartLines.push(
      proposalLine({ id: 'line-gift', lineNumber: 1, origin: 'promotion', addedByActorType: 'system', addedByActorId: null }),
      proposalLine({ id: 'line-3', lineNumber: 3, addedByActorId: SECOND_AUTHOR }),
      proposalLine({ id: 'line-2', lineNumber: 2 }),
      proposalLine({ id: 'line-deleted', lineNumber: 4, deletedAt: new Date() }),
    )
  })

  it('buyer side: abandons the proposal under its cart lock, sets resolvedAt, leaves the target untouched and emits a persistent, scoped event', async () => {
    const targetBefore = JSON.stringify(seededCarts[0])
    const em = makeEm()
    const result = await rejectHandler().execute(rejectInput('buyer'), makeCtx({ em, auth: null }))

    expect(result).toEqual({ proposalCartId: PROPOSAL_ID, status: 'abandoned', alreadyResolved: false })
    const proposal = seededCarts.find((cart) => cart.id === PROPOSAL_ID)!
    expect(proposal.status).toBe('abandoned')
    expect(proposal.resolvedAt).toBeInstanceOf(Date)
    expect(JSON.stringify(seededCarts[0])).toBe(targetBefore)
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_try_advisory_xact_lock'), [`cart:lines:${PROPOSAL_ID}`])
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      Cart,
      expect.objectContaining({ id: PROPOSAL_ID, kind: 'proposal', status: 'active', tenantId: TENANT_ID, organizationId: ORG_ID }),
      expect.objectContaining({ status: 'abandoned' }),
    )
    expect(emitCartEventMock).toHaveBeenCalledWith(
      'cart.proposal.rejected',
      {
        proposalCartId: PROPOSAL_ID,
        targetCartId: TARGET_CART_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        authoredByActorType: 'rep',
        authoredByActorId: AUTHOR_USER_ID,
        lineCount: 2,
        rejectedBy: 'buyer',
      },
      { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('author side: checks cart.proposals.author in the proposal organization and records rejectedBy author', async () => {
    const rbacService = makeRbacService()
    await rejectHandler().execute(rejectInput('author'), makeCtx({ em: makeEm(), rbacService }))
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(AUTHOR_USER_ID, ['cart.proposals.author'], { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.proposal.rejected', expect.objectContaining({ rejectedBy: 'author' }), expect.any(Object))
  })

  it('author side: refuses a principal without the feature (403), another tenant’s principal (404) and a context with neither auth nor systemActor (403)', async () => {
    const cases: Array<[CommandRuntimeContext, number]> = [
      [makeCtx({ em: makeEm(), rbacService: makeRbacService(false) }), 403],
      [makeCtx({ em: makeEm(), auth: { sub: AUTHOR_USER_ID, tenantId: '00000000-0000-4000-8000-000000000999', orgId: ORG_ID } }), 404],
      [makeCtx({ em: makeEm(), auth: null }), 403],
      [makeCtx({ em: makeEm(), auth: null, systemActor: false }), 403],
    ]
    for (const [ctx, expectedStatus] of cases) {
      expectCrudHttpError(await captureError(() => rejectHandler().execute(rejectInput('author'), ctx)), expectedStatus)
    }
    expect(seededCarts.find((cart) => cart.id === PROPOSAL_ID)!.status).toBe('active')
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('author side: accepts a trusted system context of the proposal tenant, and refuses one of another tenant', async () => {
    const otherTenant = buildTrustedCommandContext({ tenantId: '00000000-0000-4000-8000-000000000999', organizationId: ORG_ID, actorType: 'system', reason: 'test' })
    expectCrudHttpError(
      await captureError(() => rejectHandler().execute(rejectInput('author'), { ...otherTenant.ctx, container: makeContainer({ em: makeEm() }) as any })),
      404,
    )
    const trusted = buildTrustedCommandContext({ tenantId: TENANT_ID, organizationId: ORG_ID, actorType: 'system', reason: 'assisted_selling.withdraw' })
    const rbacService = makeRbacService(false)
    const result = await rejectHandler().execute(rejectInput('author'), { ...trusted.ctx, container: makeContainer({ em: makeEm(), rbacService }) as any })
    expect(result.status).toBe('abandoned')
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('is a no-op that returns the current status for a proposal that is not active', async () => {
    seededCarts.find((cart) => cart.id === PROPOSAL_ID)!.status = 'merged'
    const em = makeEm()
    const result = await rejectHandler().execute(rejectInput('buyer'), makeCtx({ em, auth: null }))
    expect(result).toEqual({ proposalCartId: PROPOSAL_ID, status: 'merged', alreadyResolved: true })
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('the loser of a race reports the winner status and emits nothing', async () => {
    const em = makeEm()
    em.nativeUpdate.mockImplementationOnce(async () => {
      seededCarts.find((cart) => cart.id === PROPOSAL_ID)!.status = 'merged'
      return 0
    })
    const codeService = { releaseCode: jest.fn(async () => undefined) }
    const result = await rejectHandler().execute(rejectInput('buyer'), makeCtx({ em, auth: null, codeService }))
    expect(result).toEqual({ proposalCartId: PROPOSAL_ID, status: 'merged', alreadyResolved: true })
    expect(em.refresh).toHaveBeenCalled()
    expect(codeService.releaseCode).not.toHaveBeenCalled()
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('answers 404 for a basket id, an unknown id and a malformed id', async () => {
    for (const input of [
      { ...rejectInput('buyer'), proposalCartId: TARGET_CART_ID },
      { ...rejectInput('buyer'), proposalCartId: UNKNOWN_PRODUCT },
      { ...rejectInput('buyer'), proposalCartId: 'not-a-uuid' },
    ]) {
      expectCrudHttpError(await captureError(() => rejectHandler().execute(input, makeCtx({ em: makeEm(), auth: null }))), 404)
    }
  })

  it('refuses either side from a context scoped to another tenant (404) or organization (403), before any read', async () => {
    const otherOrg = '00000000-0000-4000-8000-000000000777'
    const otherTenant = '00000000-0000-4000-8000-000000000999'
    const cases: Array<[CartProposalRejectInput, CommandRuntimeContext, number]> = [
      [{ ...rejectInput('buyer'), organizationId: otherOrg }, makeCtx({ em: makeEm(), auth: null }), 403],
      [rejectInput('buyer'), makeCtx({ em: makeEm(), auth: { sub: AUTHOR_USER_ID, tenantId: otherTenant, orgId: ORG_ID } }), 404],
    ]
    const trusted = buildTrustedCommandContext({ tenantId: TENANT_ID, organizationId: otherOrg, actorType: 'system', reason: 'test' })
    cases.push([rejectInput('author'), { ...trusted.ctx, container: makeContainer({ em: makeEm() }) as any }, 403])
    for (const [input, ctx, expectedStatus] of cases) {
      expectCrudHttpError(await captureError(() => rejectHandler().execute(input, ctx)), expectedStatus)
    }
    expect(seededCarts.find((cart) => cart.id === PROPOSAL_ID)!.status).toBe('active')
    expect(emitCartEventMock).not.toHaveBeenCalled()
  })

  it('writes no audit entry for a no-op reject', async () => {
    const handler = rejectHandler()
    const log = await handler.buildLog!({
      input: rejectInput('buyer'),
      result: { proposalCartId: PROPOSAL_ID, status: 'merged', alreadyResolved: true },
      ctx: makeCtx({ em: makeEm(), auth: null }),
      snapshots: {},
    } as never)
    expect(log).toBeNull()
  })

  it('releases the proposal code reservations after the transition, with the proposal scope', async () => {
    seededPromotionApplications = [
      { id: 'app-1', cartId: PROPOSAL_ID, codeId: 'code-1', tenantId: TENANT_ID, organizationId: ORG_ID },
      { id: 'app-2', cartId: PROPOSAL_ID, codeId: 'code-1', tenantId: TENANT_ID, organizationId: ORG_ID },
    ]
    const codeService = { releaseCode: jest.fn(async () => undefined) }
    await rejectHandler().execute(rejectInput('buyer'), makeCtx({ em: makeEm(), auth: null, codeService }))
    expect(codeService.releaseCode).toHaveBeenCalledTimes(1)
    expect(codeService.releaseCode).toHaveBeenCalledWith(expect.anything(), 'code-1', PROPOSAL_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('reports a failed code release and still completes the rejection', async () => {
    seededPromotionApplications = [{ id: 'app-1', cartId: PROPOSAL_ID, codeId: 'code-1', tenantId: TENANT_ID, organizationId: ORG_ID }]
    const codeService = { releaseCode: jest.fn(async () => { throw new Error('promotions down') }) }
    const result = await rejectHandler().execute(rejectInput('buyer'), makeCtx({ em: makeEm(), auth: null, codeService }))
    expect(result.status).toBe('abandoned')
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(expect.any(Error), { module: 'cart', code: 'cart.code_reservation_release_failed' })
    expect(emitCartEventMock).toHaveBeenCalledWith('cart.proposal.rejected', expect.any(Object), expect.any(Object))
  })

  it('reports a code service that fails to construct and still completes the rejection', async () => {
    const em = makeEm()
    const ctx = makeCtx({ em, auth: null })
    const resolve = ctx.container.resolve.bind(ctx.container)
    ;(ctx.container as any).resolve = (token: string, options?: unknown) => {
      if (token === 'promotionCodeService') throw new Error('construction failed')
      return resolve(token, options as never)
    }
    const result = await rejectHandler().execute(rejectInput('buyer'), ctx)
    expect(result.status).toBe('abandoned')
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(expect.any(Error), { module: 'cart', code: 'cart.code_reservation_release_failed' })
  })
})
