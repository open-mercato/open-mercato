/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { asFunction, asValue } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { createMemoryStrategy } from '@open-mercato/cache'
import { getOrm, registerOrmEntities } from '@open-mercato/shared/lib/db/mikro'
import { registerAppDiRegistrar, registerDiRegistrars } from '@open-mercato/shared/lib/di/container'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Attachment, AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import {
  CatalogOffer,
  CatalogOptionSchemaTemplate,
  CatalogPriceHistoryEntry,
  CatalogPriceKind,
  CatalogProduct,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductPrice,
  CatalogProductTag,
  CatalogProductTagAssignment,
  CatalogProductUnitConversion,
  CatalogProductVariant,
  CatalogProductVariantRelation,
} from '@open-mercato/core/modules/catalog/data/entities'
import type { PriceRow, PricingContext } from '@open-mercato/core/modules/catalog/lib/pricing'
import type { CatalogPricingService } from '@open-mercato/core/modules/catalog/services/catalogPricingService'
import { CustomerGroup, CustomerGroupMembership, CustomerGroupTerms } from '@open-mercato/core/modules/customer_groups/data/entities'
import { createCustomerGroupsService } from '@open-mercato/core/modules/customer_groups/services/customerGroupsService'
import {
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldEntityConfig,
  CustomFieldValue,
} from '@open-mercato/core/modules/entities/data/entities'
import { SalesChannel, SalesTaxRate } from '@open-mercato/core/modules/sales/data/entities'
import { EntityTranslation } from '@open-mercato/core/modules/translations/data/entities'
import {
  EcommerceStore,
  EcommerceStoreChannelBinding,
  EcommerceStoreDomainBinding,
} from '../../../../data/entities'
import { ecommerceStoreSettingsSchema } from '../../../../data/validators'
import { createStoreContextService } from '../../../../lib/storeContextService'
import { GET as listProductsGET } from '../route'
import { GET as productDetailGET } from '../[idOrHandle]/route'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'ecommerce_storefront_provider_failure_test'
const DATABASE_USER = 'ecommerce_storefront_provider_failure'
const DATABASE_PASSWORD = 'ecommerce_storefront_provider_failure'
const CASE_TIMEOUT_MS = 30_000
const STORE_HOST = 'shop.example.com'

const STOREFRONT_ENTITIES = [
  AttachmentPartition,
  Attachment,
  EntityTranslation,
  CustomerGroup,
  CustomerGroupMembership,
  CustomerGroupTerms,
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldEntityConfig,
  CustomFieldValue,
  SalesChannel,
  SalesTaxRate,
  CatalogOptionSchemaTemplate,
  CatalogProduct,
  CatalogProductUnitConversion,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductTag,
  CatalogProductTagAssignment,
  CatalogOffer,
  CatalogProductVariant,
  CatalogProductVariantRelation,
  CatalogPriceKind,
  CatalogProductPrice,
  CatalogPriceHistoryEntry,
  EcommerceStore,
  EcommerceStoreDomainBinding,
  EcommerceStoreChannelBinding,
]

describeWithPostgres('Storefront pricing routes with failing then recovering catalogPricingService (real PostgreSQL)', () => {
  let postgres: StartedTestContainer | null = null
  let previousDatabaseUrl: string | undefined
  let previousEncryption: string | undefined

  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const storeId = randomUUID()
  const domainMappingId = randomUUID()
  const salesChannelId = randomUUID()
  const priceKindId = randomUUID()
  const productId = randomUUID()
  const listPriceId = randomUUID()
  const customProviderPriceId = randomUUID()
  const productHandle = 'pricing-provider-widget'

  const reportErrorMock = jest.fn()
  const resolvePriceManyMock = jest.fn<Promise<Array<PriceRow | null>>, [Array<{ rows: PriceRow[]; context: PricingContext }>]>()
  let cache = createMemoryStrategy()
  let pricingProviderMode: 'failing' | 'recovered' | 'unregistered' = 'recovered'
  let providerFailure = new Error('[internal] pricing provider initialization failed: secret-dsn')

  function configureDi() {
    registerAppDiRegistrar(null)
    registerDiRegistrars([
      (container) => {
        container.register({
          cache: asValue(cache),
          customerGroupsService: asFunction(() => createCustomerGroupsService(container.resolve('em'))).scoped(),
          eventBus: asValue({ emitEvent: async () => undefined }),
          domainMappingService: asValue({
            resolveByHostname: async (hostname: string) =>
              hostname === STORE_HOST
                ? {
                    domainMappingId,
                    hostname: STORE_HOST,
                    tenantId,
                    organizationId,
                    status: 'active',
                  }
                : null,
          }),
          storeContextService: asFunction(() => createStoreContextService(container)).scoped(),
        })
        if (pricingProviderMode !== 'unregistered') {
          container.register({
            catalogPricingService: asFunction((): CatalogPricingService => {
              if (pricingProviderMode === 'failing') {
                throw providerFailure
              }
              return {
                resolvePrice: async (rows, context) => (await resolvePriceManyMock([{ rows, context }]))[0] ?? null,
                resolvePriceMany: (entries) => resolvePriceManyMock(entries),
              }
            }).scoped(),
          })
        }
      },
    ])
  }

  function listRequest(query = ''): Request {
    return new Request(`https://${STORE_HOST}/api/ecommerce/storefront/products${query}`, {
      headers: { host: STORE_HOST },
    })
  }

  function detailRequest(idOrHandle: string): Request {
    return new Request(`https://${STORE_HOST}/api/ecommerce/storefront/products/${idOrHandle}`, {
      headers: { host: STORE_HOST },
    })
  }

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL
    previousEncryption = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'no'

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    process.env.DATABASE_URL = `postgresql://${DATABASE_USER}:${DATABASE_PASSWORD}@${postgres.getHost()}:${postgres.getMappedPort(5432)}/${DATABASE_NAME}`
    registerOrmEntities(STOREFRONT_ENTITIES)
    const orm = await getOrm()
    await orm.schema.create()

    const em = orm.em.fork()
    em.create(SalesChannel, {
      id: salesChannelId,
      tenantId,
      organizationId,
      name: 'Main Storefront Channel',
      code: 'storefront-main',
    })
    em.create(EcommerceStore, {
      id: storeId,
      tenantId,
      organizationId,
      code: 'main',
      name: 'Main Store',
      slug: 'main',
      status: 'active',
      defaultLocale: 'en',
      supportedLocales: ['en'],
      defaultCurrencyCode: 'EUR',
      isPrimary: true,
      settings: ecommerceStoreSettingsSchema.parse({}),
    })
    em.create(EcommerceStoreDomainBinding, {
      tenantId,
      organizationId,
      storeId,
      domainMappingId,
      pathPrefix: null,
      isPrimary: true,
    })
    em.create(EcommerceStoreChannelBinding, {
      tenantId,
      organizationId,
      storeId,
      salesChannelId,
      priceKindId,
      assortmentScope: null,
      priceSortFallback: 'approximate',
      isDefault: true,
      requireAuthentication: false,
    })
    const priceKind = em.create(CatalogPriceKind, {
      id: priceKindId,
      tenantId,
      code: 'regular',
      title: 'Regular',
      displayMode: 'including-tax',
      currencyCode: 'EUR',
      isPromotion: false,
      isActive: true,
    })
    const product = em.create(CatalogProduct, {
      id: productId,
      tenantId,
      organizationId,
      title: 'Pricing Provider Widget',
      handle: productHandle,
      sku: 'PPW-001',
      productType: 'simple',
      isConfigurable: false,
      isActive: true,
    })
    // Default channel-scoped price (100 EUR) would win selectBestPrice fallback;
    // the custom provider deliberately picks the alternate 60 EUR price row on recovery.
    em.create(CatalogProductPrice, {
      id: listPriceId,
      tenantId,
      organizationId,
      product,
      priceKind,
      kind: 'regular',
      currencyCode: 'EUR',
      minQuantity: 1,
      unitPriceNet: '81.3000',
      unitPriceGross: '100.0000',
      taxRate: '23.0000',
      taxAmount: '18.7000',
      channelId: salesChannelId,
    })
    em.create(CatalogProductPrice, {
      id: customProviderPriceId,
      tenantId,
      organizationId,
      product,
      priceKind,
      kind: 'regular',
      currencyCode: 'EUR',
      minQuantity: 1,
      unitPriceNet: '48.7800',
      unitPriceGross: '60.0000',
      taxRate: '23.0000',
      taxAmount: '11.2200',
      channelId: null,
    })
    await em.flush()

    registerTelemetryRuntime({
      reportError: reportErrorMock,
    } as unknown as TelemetryRuntime)
    configureDi()
  }, 120_000)

  afterAll(async () => {
    resetTelemetryRuntime()
    try {
      const orm = await getOrm().catch(() => null)
      await orm?.close(true)
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('@open-mercato/shared.ormStates')]
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = previousDatabaseUrl
      if (previousEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previousEncryption
      await postgres?.stop()
    }
  }, 30_000)

  beforeEach(() => {
    cache = createMemoryStrategy()
    reportErrorMock.mockReset()
    resolvePriceManyMock.mockReset()
    resolvePriceManyMock.mockImplementation(async (entries) =>
      entries.map((entry) => entry.rows.find((row) => row.id === customProviderPriceId) ?? null),
    )
    pricingProviderMode = 'recovered'
    providerFailure = new Error('[internal] pricing provider initialization failed: secret-dsn')
    configureDi()
  })

  it(
    'GET /api/ecommerce/storefront/products returns sanitized uncached 500 while catalogPricingService fails, then returns registered provider price on recovery',
    async () => {
      pricingProviderMode = 'failing'
      const failedRes = await listProductsGET(listRequest())
      expect(failedRes.status).toBe(500)
      expect(failedRes.headers.get('cache-control')).toBe('no-store')
      const failedBody = (await failedRes.json()) as Record<string, unknown>
      expect(failedBody).toEqual({ error: 'internal_error' })
      expect(JSON.stringify(failedBody)).not.toContain('secret-dsn')
      expect(reportErrorMock).toHaveBeenCalledWith(
        providerFailure,
        expect.objectContaining({ module: 'ecommerce', code: 'ecommerce.storefront_products_failed' }),
      )
      expect(resolvePriceManyMock).not.toHaveBeenCalled()

      // Same cache instance and request after provider recovers: must not serve a cached failure or default 100 EUR price.
      pricingProviderMode = 'recovered'
      const recoveredRes = await listProductsGET(listRequest())
      expect(recoveredRes.status).toBe(200)
      const recoveredBody = (await recoveredRes.json()) as {
        items: Array<{ id: string; handle: string; price: { amount: number; currencyCode: string } | null }>
      }
      expect(recoveredBody.items).toHaveLength(1)
      expect(recoveredBody.items[0]).toMatchObject({
        id: productId,
        handle: productHandle,
        price: {
          amount: 60,
          currencyCode: 'EUR',
        },
      })
      expect(resolvePriceManyMock).toHaveBeenCalled()
    },
    CASE_TIMEOUT_MS,
  )

  it(
    'GET /api/ecommerce/storefront/products/[idOrHandle] returns sanitized uncached 500 while catalogPricingService fails, then returns registered provider price on recovery',
    async () => {
      pricingProviderMode = 'failing'
      const failedRes = await productDetailGET(detailRequest(productHandle), {
        params: { idOrHandle: productHandle },
      })
      expect(failedRes.status).toBe(500)
      expect(failedRes.headers.get('cache-control')).toBe('no-store')
      expect(await failedRes.json()).toEqual({ error: 'internal_error' })
      expect(reportErrorMock).toHaveBeenCalledWith(
        providerFailure,
        expect.objectContaining({ module: 'ecommerce', code: 'ecommerce.storefront_product_detail_failed' }),
      )
      expect(resolvePriceManyMock).not.toHaveBeenCalled()

      pricingProviderMode = 'recovered'
      const recoveredRes = await productDetailGET(detailRequest(productHandle), {
        params: { idOrHandle: productHandle },
      })
      expect(recoveredRes.status).toBe(200)
      const recoveredBody = (await recoveredRes.json()) as {
        id: string
        handle: string
        price: { amount: number; currencyCode: string } | null
      }
      expect(recoveredBody).toMatchObject({
        id: productId,
        handle: productHandle,
        price: {
          amount: 60,
          currencyCode: 'EUR',
        },
      })
      expect(resolvePriceManyMock).toHaveBeenCalled()
    },
    CASE_TIMEOUT_MS,
  )

  it(
    'GET /api/ecommerce/storefront/products returns sanitized 500 when catalogPricingService is unregistered',
    async () => {
      pricingProviderMode = 'unregistered'
      configureDi()

      const res = await listProductsGET(listRequest())
      expect(res.status).toBe(500)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.json()).toEqual({ error: 'internal_error' })
      expect(reportErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('catalogPricingService') }),
        expect.objectContaining({ module: 'ecommerce', code: 'ecommerce.storefront_products_failed' }),
      )
    },
    CASE_TIMEOUT_MS,
  )
})
