const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const runMock = jest.fn()
const createRunnerMock = jest.fn(() => ({ run: runMock }))
const runRouteMutationGuardsMock = jest.fn()
const reportTelemetryErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/aiToolScope'),
  resolveAiToolScope: require('./shared').resolveFixtureAiToolScope,
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(),
  loadCustomFieldDefinitionIndex: jest.fn(),
}))

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner')
  return {
    ...actual,
    createAiApiOperationRunner: (...args: unknown[]) => createRunnerMock(...args),
  }
})

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/route-mutation-guard'),
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import mutationAiTools from '../../ai-tools/mutation-pack'
import { CatalogPriceKind, CatalogProduct, CatalogProductPrice } from '../../data/entities'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const PRODUCT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PRODUCT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PRICE_A = '11111111-1111-4111-8111-111111111111'
const PRICE_B = '22222222-2222-4222-8222-222222222222'
const PRICE_KIND_REGULAR = '33333333-3333-4333-8333-333333333333'
const PRICE_KIND_SALE = '44444444-4444-4444-8444-444444444444'
const PRODUCT_UPDATED_AT = new Date('2026-10-15T10:00:00.000Z')
const PRICE_UPDATED_AT = new Date('2026-10-15T10:05:00.000Z')

function findTool(name: string) {
  const tool = mutationAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

function makeProduct(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: PRODUCT_A,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    title: 'Widget',
    subtitle: 'shiny',
    description: 'A widget.',
    sku: 'SKU-A',
    handle: 'widget',
    isActive: true,
    primaryCurrencyCode: 'USD',
    updatedAt: PRODUCT_UPDATED_AT,
    ...overrides,
  }
}

function makePriceKind(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: PRICE_KIND_REGULAR,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    code: 'regular',
    title: 'Regular',
    displayMode: 'including-tax',
    isPromotion: false,
    isActive: true,
    deletedAt: null,
    ...overrides,
  }
}

function makePrice(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: PRICE_A,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    product: PRODUCT_A,
    variant: null,
    offer: null,
    priceKind: makePriceKind(),
    currencyCode: 'USD',
    kind: 'regular',
    minQuantity: 1,
    maxQuantity: null,
    unitPriceGross: '10.00',
    unitPriceNet: '8.13',
    taxRate: '23',
    taxAmount: '1.87',
    channelId: null,
    userId: null,
    userGroupId: null,
    customerId: null,
    customerGroupId: null,
    startsAt: null,
    endsAt: null,
    updatedAt: PRICE_UPDATED_AT,
    ...overrides,
  }
}

type CtxOptions = {
  userFeatures?: string[]
  isSuperAdmin?: boolean
  expectedRecordVersions?: Record<string, string>
  userHasAllFeatures?: jest.Mock
  commandBus?: { execute: jest.Mock; undo: jest.Mock }
}

function makeCtx(options: CtxOptions = {}) {
  const userFeatures = options.userFeatures ?? ['catalog.products.manage', 'catalog.pricing.manage']
  const em = { flush: jest.fn().mockResolvedValue(undefined) }
  const commandBus = options.commandBus ?? {
    execute: jest.fn().mockResolvedValue({
      result: { priceId: PRICE_A },
      logEntry: { undoToken: 'undo-price-1' },
    }),
    undo: jest.fn().mockResolvedValue(undefined),
  }
  const rbacService = {
    loadAcl: jest.fn().mockResolvedValue({
      isSuperAdmin: options.isSuperAdmin ?? false,
      organizations: null,
      features: userFeatures,
    }),
    userHasAllFeatures: options.userHasAllFeatures ?? jest.fn().mockResolvedValue(true),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return commandBus
      if (name === 'rbacService') return rbacService
      if (name === 'currencyPrecisionService') return undefined
      throw new Error(`unexpected resolve: ${name}`)
    }),
  }
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    userId: 'user-1',
    container: container as never,
    userFeatures,
    isSuperAdmin: options.isSuperAdmin ?? false,
    ...(options.expectedRecordVersions ? { expectedRecordVersions: options.expectedRecordVersions } : {}),
    commandBus,
    rbacService,
  }
}

describe('catalog AI mutation tools — price updates (issue #7505)', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    runMock.mockReset()
    createRunnerMock.mockClear()
    runRouteMutationGuardsMock.mockReset()
    runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn().mockResolvedValue(undefined) })
    reportTelemetryErrorMock.mockReset()
  })

  it('single loadBeforeRecord projects before/after/display price diff including version token', async () => {
    const product = makeProduct()
    const price = makePrice()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    const ctx = makeCtx()

    const preview = await findTool('catalog.update_product').loadBeforeRecord!(
      {
        productId: PRODUCT_A,
        price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
      } as never,
      ctx as never,
    )

    expect(preview).toMatchObject({
      recordId: PRODUCT_A,
      recordVersion: PRODUCT_UPDATED_AT.toISOString(),
      before: {
        title: 'Widget',
        price: {
          priceId: PRICE_A,
          priceKindId: PRICE_KIND_REGULAR,
          currencyCode: 'USD',
          mode: 'gross',
          amount: '10',
          updatedAt: PRICE_UPDATED_AT.toISOString(),
        },
      },
      after: {
        title: 'Widget',
        price: {
          priceId: PRICE_A,
          priceKindId: PRICE_KIND_REGULAR,
          currencyCode: 'USD',
          mode: 'gross',
          amount: '12.5',
          updatedAt: PRICE_UPDATED_AT.toISOString(),
        },
      },
      display: {
        before: { price: 'USD 10.00 (regular)' },
        after: { price: 'USD 12.50 (regular)' },
      },
    })
  })

  it('single update_product applies a price-only patch through catalog.prices.update and skips PUT /catalog/products', async () => {
    const product = makeProduct()
    const beforePrice = makePrice({ unitPriceGross: '10.00' })
    const afterPrice = makePrice({ unitPriceGross: '12.50', updatedAt: new Date('2026-10-15T10:10:00.000Z') })
    let priceReads = 0
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProduct && where.id === PRODUCT_A) return product
      if (entity === CatalogProductPrice && where.id === PRICE_A) {
        priceReads += 1
        return priceReads >= 1 ? afterPrice : beforePrice
      }
      return null
    })
    findWithDecryptionMock.mockResolvedValue([beforePrice])
    const runAfterSuccess = jest.fn().mockResolvedValue(undefined)
    runRouteMutationGuardsMock.mockResolvedValue({ ok: true, runAfterSuccess })
    const ctx = makeCtx({ expectedRecordVersions: { [PRODUCT_A]: PRODUCT_UPDATED_AT.toISOString() } })

    const result = await findTool('catalog.update_product').handler(
      {
        productId: PRODUCT_A,
        price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
      } as never,
      ctx as never,
    )

    expect(runMock).not.toHaveBeenCalled()
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          resourceKind: 'catalog.price',
          resourceId: PRICE_A,
          operation: 'update',
          mutationPayload: {
            id: PRICE_A,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            unitPriceGross: '12.5',
          },
        },
      }),
    )
    const guardReq = runRouteMutationGuardsMock.mock.calls[0][0].req
    expect(guardReq).toBeInstanceOf(Request)
    expect(guardReq.method).toBe('PUT')
    expect(guardReq.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(
      PRICE_UPDATED_AT.toISOString(),
    )
    expect(ctx.commandBus.execute).toHaveBeenCalledWith(
      'catalog.prices.update',
      expect.objectContaining({
        input: {
          id: PRICE_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          unitPriceGross: '12.5',
        },
      }),
    )
    expect(runAfterSuccess).toHaveBeenCalledWith(PRICE_A)
    expect(result).toMatchObject({
      recordId: PRODUCT_A,
      before: { price: { priceId: PRICE_A, amount: '10', currencyCode: 'USD', mode: 'gross' } },
      after: { price: { priceId: PRICE_A, amount: '12.5', currencyCode: 'USD', mode: 'gross' } },
    })
  })

  it('uses unitPriceNet for excluding-tax price kinds', async () => {
    const product = makeProduct()
    const netKind = makePriceKind({ displayMode: 'excluding-tax' })
    const beforePrice = makePrice({ priceKind: netKind, unitPriceNet: '10.00', unitPriceGross: '12.30' })
    const afterPrice = makePrice({ priceKind: netKind, unitPriceNet: '15.25', unitPriceGross: '18.76' })
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProduct) return product
      if (entity === CatalogProductPrice && where.id === PRICE_A) return afterPrice
      return null
    })
    findWithDecryptionMock.mockResolvedValue([beforePrice])
    const ctx = makeCtx()

    await findTool('catalog.update_product').handler(
      {
        productId: PRODUCT_A,
        price: { amount: 15.25, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
      } as never,
      ctx as never,
    )

    expect(ctx.commandBus.execute).toHaveBeenCalledWith(
      'catalog.prices.update',
      expect.objectContaining({
        input: {
          id: PRICE_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          unitPriceNet: '15.25',
        },
      }),
    )
  })

  it('creates a new base price via catalog.prices.create when no price row exists yet for a valid priceKindId', async () => {
    const product = makeProduct()
    const priceKind = makePriceKind({ id: PRICE_KIND_SALE, code: 'sale', isPromotion: true })
    const createdPrice = makePrice({ id: PRICE_B, priceKind, kind: 'sale', unitPriceGross: '19.99' })
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProduct) return product
      if (entity === CatalogPriceKind && where.id === PRICE_KIND_SALE) return priceKind
      if (entity === CatalogProductPrice && where.id === PRICE_B) return createdPrice
      return null
    })
    findWithDecryptionMock.mockResolvedValue([])
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { priceId: PRICE_B }, logEntry: { undoToken: 'undo-create-1' } }),
      undo: jest.fn().mockResolvedValue(undefined),
    }
    const ctx = makeCtx({ commandBus })

    const result = await findTool('catalog.update_product').handler(
      {
        productId: PRODUCT_A,
        price: { amount: 19.99, currencyCode: 'USD', priceKindId: PRICE_KIND_SALE },
      } as never,
      ctx as never,
    )

    expect(commandBus.execute).toHaveBeenCalledWith(
      'catalog.prices.create',
      expect.objectContaining({
        input: {
          productId: PRODUCT_A,
          priceKindId: PRICE_KIND_SALE,
          currencyCode: 'USD',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          unitPriceGross: '19.99',
        },
      }),
    )
    expect(result).toMatchObject({
      recordId: PRODUCT_A,
      before: { price: null },
      after: { price: { priceId: PRICE_B, priceKindId: PRICE_KIND_SALE, amount: '19.99' } },
    })
  })

  it('skips redundant price write when amount is unchanged (10.00 vs 10)', async () => {
    const product = makeProduct()
    const price = makePrice({ unitPriceGross: '10.00' })
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProduct) return product
      if (entity === CatalogProductPrice && where.id === PRICE_A) return price
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    const ctx = makeCtx()

    await findTool('catalog.update_product').handler(
      {
        productId: PRODUCT_A,
        price: { amount: 10, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
      } as never,
      ctx as never,
    )

    expect(ctx.commandBus.execute).not.toHaveBeenCalled()
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
  })

  it('rejects price edits when caller lacks catalog.pricing.manage', async () => {
    const product = makeProduct()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    const ctx = makeCtx({ userFeatures: ['catalog.products.manage'] })

    await expect(
      findTool('catalog.update_product').loadBeforeRecord!(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'pricing_permission_denied' })

    await expect(
      findTool('catalog.update_product').handler(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'pricing_permission_denied' })

    expect(ctx.commandBus.execute).not.toHaveBeenCalled()
    expect(runMock).not.toHaveBeenCalled()
  })

  it('rejects price edits when rbacService denies org-scoped catalog.pricing.manage even with token feature', async () => {
    const product = makeProduct()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    const ctx = makeCtx({
      userFeatures: ['catalog.*'],
      userHasAllFeatures: jest.fn().mockResolvedValue(false),
    })

    await expect(
      findTool('catalog.update_product').handler(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'pricing_permission_denied' })
    expect(ctx.rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['catalog.pricing.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(ctx.commandBus.execute).not.toHaveBeenCalled()
  })

  it('rolls back price write via commandBus.undo when combined PUT /catalog/products fails', async () => {
    const product = makeProduct()
    const price = makePrice()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    runMock.mockResolvedValueOnce({
      success: false,
      statusCode: 409,
      error: 'record_modified',
      details: { code: 'optimistic_lock_conflict' },
    })
    const ctx = makeCtx({ expectedRecordVersions: { [PRODUCT_A]: PRODUCT_UPDATED_AT.toISOString() } })

    await expect(
      findTool('catalog.update_product').handler(
        {
          productId: PRODUCT_A,
          title: 'Renamed',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'optimistic_lock_conflict', message: 'record_modified' })

    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(1)
    expect(ctx.commandBus.undo).toHaveBeenCalledWith('undo-price-1', expect.objectContaining({ selectedOrganizationId: ORG_ID }))
  })

  it('single loadBeforeRecord throws on invalid price scope instead of emitting a raw fallback card', async () => {
    const product = makeProduct()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([makePrice({ currencyCode: 'USD' })])
    const ctx = makeCtx()

    await expect(
      findTool('catalog.update_product').loadBeforeRecord!(
        {
          productId: PRODUCT_A,
          price: { amount: 12.5, currencyCode: 'EUR', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'currency_out_of_scope' })
  })

  it('uses a forked EntityManager when executing writes to avoid stale confirm-recheck identity maps', async () => {
    const staleProduct = makeProduct({ updatedAt: PRODUCT_UPDATED_AT })
    const freshProduct = makeProduct({ updatedAt: new Date('2026-10-15T10:20:00.000Z') })
    const forkEm = { flush: jest.fn().mockResolvedValue(undefined) }
    const em = { flush: jest.fn().mockResolvedValue(undefined), fork: jest.fn(() => forkEm) }
    findOneWithDecryptionMock.mockImplementation(async (passedEm: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return passedEm === forkEm ? freshProduct : staleProduct
      return null
    })
    findWithDecryptionMock.mockResolvedValue([makePrice()])
    const ctx = makeCtx({ expectedRecordVersions: { [PRODUCT_A]: PRODUCT_UPDATED_AT.toISOString() } })
    ;(ctx.container as unknown as { resolve: jest.Mock }).resolve.mockImplementation((name: string) => {
      if (name === 'em') return em
      if (name === 'commandBus') return ctx.commandBus
      if (name === 'rbacService') return ctx.rbacService
      if (name === 'currencyPrecisionService') return undefined
      throw new Error(`unexpected resolve: ${name}`)
    })

    await expect(
      findTool('catalog.update_product').handler(
        {
          productId: PRODUCT_A,
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'optimistic_lock_conflict' })
    expect(em.fork).toHaveBeenCalled()
    expect(ctx.commandBus.execute).not.toHaveBeenCalled()
  })

  it('reports telemetry when combined product failure happens after a price write without an undoToken', async () => {
    const product = makeProduct()
    const price = makePrice()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    runMock.mockResolvedValueOnce({
      success: false,
      statusCode: 409,
      error: 'record_modified',
      details: { code: 'optimistic_lock_conflict' },
    })
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { priceId: PRICE_A }, logEntry: null }),
      undo: jest.fn(),
    }
    const ctx = makeCtx({ commandBus })

    await expect(
      findTool('catalog.update_product').handler(
        {
          productId: PRODUCT_A,
          title: 'Renamed',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({
      code: 'optimistic_lock_conflict',
      message: expect.stringContaining('price rollback unavailable'),
    })
    expect(commandBus.undo).not.toHaveBeenCalled()
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'catalog', code: 'catalog.ai_price_rollback_failed' }),
    )
  })

  it('rolls back price write when PUT /catalog/products throws and preserves scope/targeting keys after guard modification', async () => {
    const product = makeProduct()
    const price = makePrice()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      modifiedPayload: {
        tenantId: 'evil-tenant',
        organizationId: 'evil-org',
        id: 'evil-id',
        priceKindId: PRICE_KIND_SALE,
        currencyCode: 'EUR',
        variantId: 'evil-variant',
        offerId: 'evil-offer',
        unitPriceGross: '12.50',
      },
      runAfterSuccess: jest.fn().mockResolvedValue(undefined),
    })
    runMock.mockRejectedValueOnce(Object.assign(new Error('runner exploded'), { code: 'runner_crash' }))
    const ctx = makeCtx()

    await expect(
      findTool('catalog.update_product').handler(
        {
          productId: PRODUCT_A,
          title: 'Renamed',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'runner_crash', message: 'runner exploded' })

    const guardAuth = runRouteMutationGuardsMock.mock.calls[0][0].auth
    expect(guardAuth.organizationScope).toEqual({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    expect(guardAuth).not.toHaveProperty('userFeatures')
    expect(guardAuth).not.toHaveProperty('featurePrincipalId')
    expect(ctx.commandBus.execute).toHaveBeenCalledWith(
      'catalog.prices.update',
      expect.objectContaining({
        input: {
          id: PRICE_A,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          unitPriceGross: '12.50',
        },
      }),
    )
    expect(ctx.commandBus.undo).toHaveBeenCalledWith('undo-price-1', expect.objectContaining({ selectedOrganizationId: ORG_ID }))
  })

  it('reports rollback failure to telemetry while preserving original product error', async () => {
    const product = makeProduct()
    const price = makePrice()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    runMock.mockResolvedValueOnce({
      success: false,
      statusCode: 409,
      error: 'record_modified',
      details: { code: 'optimistic_lock_conflict' },
    })
    const commandBus = {
      execute: jest.fn().mockResolvedValue({ result: { priceId: PRICE_A }, logEntry: { undoToken: 'undo-price-1' } }),
      undo: jest.fn().mockRejectedValue(new Error('undo failed')),
    }
    const ctx = makeCtx({ commandBus })

    await expect(
      findTool('catalog.update_product').handler(
        {
          productId: PRODUCT_A,
          title: 'Renamed',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({
      code: 'optimistic_lock_conflict',
      message: expect.stringContaining('price rollback failed'),
    })
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'catalog', code: 'catalog.ai_price_rollback_failed' }),
    )
  })

  it('never touches product when price command fails', async () => {
    const product = makeProduct()
    const price = makePrice()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    const commandBus = {
      execute: jest.fn().mockRejectedValue(Object.assign(new Error('price db failed'), { code: 'price_write_failed' })),
      undo: jest.fn(),
    }
    const ctx = makeCtx({ commandBus })

    await expect(
      findTool('catalog.update_product').handler(
        {
          productId: PRODUCT_A,
          title: 'Renamed',
          price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
        } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'price_write_failed', message: 'price db failed' })
    expect(runMock).not.toHaveBeenCalled()
    expect(commandBus.undo).not.toHaveBeenCalled()
  })

  it('rejects currency_out_of_scope, price_ambiguous, and variant-only price rows without writing', async () => {
    const product = makeProduct()
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    const ctx = makeCtx()

    findWithDecryptionMock.mockResolvedValueOnce([makePrice({ currencyCode: 'USD' })])
    await expect(
      findTool('catalog.update_product').handler(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'EUR', priceKindId: PRICE_KIND_REGULAR } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'currency_out_of_scope' })

    findWithDecryptionMock.mockResolvedValueOnce([
      makePrice({ id: PRICE_A, priceKind: makePriceKind({ id: PRICE_KIND_REGULAR, code: 'regular' }) }),
      makePrice({ id: PRICE_B, priceKind: makePriceKind({ id: PRICE_KIND_SALE, code: 'sale', isPromotion: true }) }),
    ])
    await expect(
      findTool('catalog.update_product').handler(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD' } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'price_ambiguous' })

    findWithDecryptionMock.mockResolvedValueOnce([
      makePrice({ id: PRICE_A, variant: '55555555-5555-4555-8555-555555555555' }),
    ])
    await expect(
      findTool('catalog.update_product').handler(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'price_not_found' })

    expect(ctx.commandBus.execute).not.toHaveBeenCalled()
    expect(runMock).not.toHaveBeenCalled()
  })

  it('rejects stale price expectedRecordVersions with optimistic_lock_conflict', async () => {
    const product = makeProduct()
    const price = makePrice({ updatedAt: PRICE_UPDATED_AT })
    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProduct) return product
      return null
    })
    findWithDecryptionMock.mockResolvedValue([price])
    const ctx = makeCtx({ expectedRecordVersions: { [PRICE_A]: '2026-10-15T09:00:00.000Z' } })

    await expect(
      findTool('catalog.update_product').handler(
        { productId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ code: 'optimistic_lock_conflict' })
    expect(ctx.commandBus.execute).not.toHaveBeenCalled()
    expect(runMock).not.toHaveBeenCalled()
  })

  it('bulk_update_products applies valid title+price rows, isolates invalid-currency rows, and keeps ok=false when all fail', async () => {
    const productA = makeProduct({ id: PRODUCT_A, title: 'Old A' })
    const productB = makeProduct({ id: PRODUCT_B, title: 'Old B' })
    const priceA = makePrice({ id: PRICE_A, product: PRODUCT_A, currencyCode: 'USD', unitPriceGross: '10.00' })
    const priceAAfter = makePrice({ id: PRICE_A, product: PRODUCT_A, currencyCode: 'USD', unitPriceGross: '12.50' })
    const priceB = makePrice({ id: PRICE_B, product: PRODUCT_B, currencyCode: 'USD', unitPriceGross: '20.00' })

    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProduct && where.id === PRODUCT_A) return productA
      if (entity === CatalogProduct && where.id === PRODUCT_B) return productB
      if (entity === CatalogProductPrice && where.id === PRICE_A) return priceAAfter
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProductPrice && where.product === PRODUCT_A) return [priceA]
      if (entity === CatalogProductPrice && where.product === PRODUCT_B) return [priceB]
      return []
    })
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { ok: true } })
    const ctx = makeCtx()

    const partialResult = (await findTool('catalog.bulk_update_products').handler(
      {
        records: [
          {
            recordId: PRODUCT_A,
            title: 'New A',
            price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR },
          },
          {
            recordId: PRODUCT_B,
            title: 'New B',
            price: { amount: 99, currencyCode: 'EUR', priceKindId: PRICE_KIND_REGULAR },
          },
        ],
      } as never,
      ctx as never,
    )) as Record<string, unknown>

    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(1)
    expect(runMock).toHaveBeenCalledTimes(1)
    expect(partialResult.ok).toBeUndefined()
    expect(partialResult.failedRecordIds).toEqual([PRODUCT_B])
    expect(partialResult.records).toMatchObject([
      {
        recordId: PRODUCT_A,
        status: 'updated',
        after: { price: { priceId: PRICE_A, amount: '12.5', currencyCode: 'USD' } },
      },
      {
        recordId: PRODUCT_B,
        status: 'failed',
        error: { code: 'currency_out_of_scope' },
      },
    ])

    const allFailResult = (await findTool('catalog.bulk_update_products').handler(
      {
        records: [
          {
            recordId: PRODUCT_B,
            title: 'New B',
            price: { amount: 99, currencyCode: 'EUR', priceKindId: PRICE_KIND_REGULAR },
          },
        ],
      } as never,
      ctx as never,
    )) as Record<string, unknown>

    expect(allFailResult).toMatchObject({
      ok: false,
      failedRecordIds: [PRODUCT_B],
      error: { code: 'all_records_failed' },
    })
  })

  it('enforces per-organization catalog.pricing.manage in All-organizations mode', async () => {
    const ORG_A = 'org-a'
    const ORG_B = 'org-b'
    const productA = makeProduct({ id: PRODUCT_A, organizationId: ORG_A })
    const productB = makeProduct({ id: PRODUCT_B, organizationId: ORG_B })
    const priceA = makePrice({ id: PRICE_A, product: PRODUCT_A, organizationId: ORG_A })
    const priceB = makePrice({ id: PRICE_B, product: PRODUCT_B, organizationId: ORG_B })
    const priceAAfter = makePrice({ id: PRICE_A, product: PRODUCT_A, organizationId: ORG_A, unitPriceGross: '12.50' })

    findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProduct && where.id === PRODUCT_A) return productA
      if (entity === CatalogProduct && where.id === PRODUCT_B) return productB
      if (entity === CatalogProductPrice && where.id === PRICE_A) return priceAAfter
      return null
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CatalogProductPrice && where.product === PRODUCT_A) return [priceA]
      if (entity === CatalogProductPrice && where.product === PRODUCT_B) return [priceB]
      return []
    })

    const userHasAllFeatures = jest.fn(async (_subject: string, _features: string[], scope: { organizationId: string | null }) =>
      scope.organizationId === ORG_A,
    )
    const ctx = {
      ...makeCtx({ userFeatures: ['catalog.products.manage', 'catalog.pricing.manage'], userHasAllFeatures }),
      organizationId: null,
      allowedOrganizationIds: [ORG_A, ORG_B],
    }

    const result = (await findTool('catalog.bulk_update_products').handler(
      {
        records: [
          { recordId: PRODUCT_A, price: { amount: 12.5, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } },
          { recordId: PRODUCT_B, price: { amount: 15, currencyCode: 'USD', priceKindId: PRICE_KIND_REGULAR } },
        ],
      } as never,
      ctx as never,
    )) as Record<string, unknown>

    expect(ctx.commandBus.execute).toHaveBeenCalledTimes(1)
    expect(runRouteMutationGuardsMock.mock.calls[0][0].auth).toMatchObject({
      organizationId: ORG_A,
      organizationScope: {
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: [ORG_A, ORG_B],
        tenantId: TENANT_ID,
      },
    })
    expect(result).toMatchObject({
      failedRecordIds: [PRODUCT_B],
      records: [
        { recordId: PRODUCT_A, status: 'updated' },
        { recordId: PRODUCT_B, status: 'failed', error: { code: 'pricing_permission_denied' } },
      ],
    })
  })
})
