import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CurrencyNotResolvedError, restoreMoney } from '@open-mercato/shared/lib/money'
import { createSalesCalculationRegistry } from '@open-mercato/core/modules/sales/lib/calculations'
import { buildCatalog, buildManifest } from '../catalog'
import { buildOrderBatch, buildQuoteBatch } from '../generator'
import {
  extractCatalogVariantCandidateIds,
  extractCustomersCandidateIds,
  fallbackSkuForVariant,
  loadSalesLinkedPools,
  moneyToLegacyMinorUnits,
  SalesPerfLinkUsageError,
  sanitizeLinkedReferences,
} from '../links'
import { computeSalesInputsChecksum } from '../state'
import { emptyManifestCounts, type LinkedCustomerRef, type LinkedProductRef, type PerfSeedDb } from '../types'
import { makeTestContext, makeTestCurrencyContainer, TEST_ANCHOR, TEST_SCOPE } from './fixtures'

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

afterEach(() => {
  jest.restoreAllMocks()
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

const CUSTOMER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CUSTOMER_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PRODUCT_1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const VARIANT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const VARIANT_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

function makeMockDb(rowsByTable: Record<string, Array<Record<string, unknown>>>): PerfSeedDb {
  const executeQuery = jest.fn(async (compiled: { sql: string }) => {
    const sqlText = compiled.sql.toLowerCase().replace(/\s+/g, ' ')
    if (sqlText.includes('from customer_entities')) return { rows: rowsByTable.customer_entities ?? [] }
    if (sqlText.includes('from customer_people')) return { rows: rowsByTable.customer_people ?? [] }
    if (sqlText.includes('from customer_companies')) return { rows: rowsByTable.customer_companies ?? [] }
    if (sqlText.includes('from customer_addresses')) return { rows: rowsByTable.customer_addresses ?? [] }
    if (sqlText.includes('from catalog_product_variants')) return { rows: rowsByTable.catalog_product_variants ?? [] }
    if (sqlText.includes('from catalog_product_variant_prices')) return { rows: rowsByTable.catalog_product_variant_prices ?? [] }
    return { rows: [] }
  })

  return {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => {
        const sqlParts: string[] = []
        const walk = (value: unknown): void => {
          if (!value) return
          if (typeof value === 'string') return
          if (typeof value !== 'object') return
          const rec = value as Record<string, unknown>
          if (rec.kind === 'RawNode') {
            const fragments = Array.isArray(rec.sqlFragments) ? rec.sqlFragments : []
            const params = Array.isArray(rec.parameters) ? rec.parameters : []
            for (let i = 0; i < fragments.length; i += 1) {
              sqlParts.push(String(fragments[i]))
              if (i < params.length) walk(params[i])
            }
            return
          }
          if (rec.kind === 'IdentifierNode' && typeof rec.name === 'string') {
            sqlParts.push(rec.name)
            return
          }
          if (rec.kind === 'TableNode') {
            walk(rec.table)
            return
          }
          if (rec.kind === 'SchemableIdentifierNode') {
            walk(rec.identifier)
            return
          }
          for (const child of Object.values(rec)) {
            if (Array.isArray(child)) child.forEach(walk)
            else if (child && typeof child === 'object') walk(child)
          }
        }
        walk(node)
        return { sql: sqlParts.join(' '), parameters: [], query: node }
      },
      executeQuery,
      provideConnection: async (fn: (conn: unknown) => Promise<unknown>) => fn({ executeQuery }),
    }),
  } as unknown as PerfSeedDb
}

const SAMPLE_CUSTOMER: LinkedCustomerRef = {
  id: CUSTOMER_1,
  contactId: '12121212-1212-4121-8121-121212121212',
  kind: 'company',
  displayName: 'Northwind Industrial',
  companyName: 'Northwind Industrial',
  firstName: 'Ada',
  lastName: 'Lovelace',
  primaryEmail: 'ada@northwind.example',
  primaryPhone: '+1-555-0101',
  billingAddress: {
    name: 'Accounts Payable',
    companyName: 'Northwind Industrial',
    addressLine1: '100 Market St',
    addressLine2: 'Floor 4',
    city: 'Austin',
    region: 'TX',
    postalCode: '78701',
    country: 'US',
    latitude: 30.2672,
    longitude: -97.7431,
  },
  shippingAddress: {
    name: 'Receiving Dock',
    companyName: 'Northwind Industrial',
    addressLine1: '200 Depot Rd',
    addressLine2: null,
    city: 'Dallas',
    region: 'TX',
    postalCode: '75201',
    country: 'US',
    latitude: null,
    longitude: null,
  },
}

const SAMPLE_PRODUCT: LinkedProductRef = {
  productId: PRODUCT_1,
  variantId: VARIANT_1,
  sku: 'SKU-REAL-001',
  name: 'Precision Sensor - Standard',
  description: 'Linked catalog product for integration benchmarking.',
  unitPriceMinor: 12_500,
  pricesByCurrency: {
    USD: restoreMoney({ amount: '125.00', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
    EUR: restoreMoney({ amount: '112.00', currencyCode: 'EUR', currencyDecimalPlaces: 2 }),
    PLN: restoreMoney({ amount: '499.00', currencyCode: 'PLN', currencyDecimalPlaces: 2 }),
  },
  quantityUnit: 'box',
}

describe('sales perfSeed --link-existing helpers', () => {
  it('extracts deduplicated sorted UUIDs from upstream customers and catalog catalogs', () => {
    expect(
      extractCustomersCandidateIds({
        tenantId: TEST_SCOPE.tenantId,
        organizationId: TEST_SCOPE.organizationId,
        companies: { hot: [CUSTOMER_2.toUpperCase(), 'not-a-uuid'] },
        people: { light: [CUSTOMER_1, CUSTOMER_2] },
      }),
    ).toEqual([CUSTOMER_1, CUSTOMER_2])

    expect(
      extractCatalogVariantCandidateIds({
        tenantId: TEST_SCOPE.tenantId,
        organizationId: TEST_SCOPE.organizationId,
        suite: 'catalog',
        variants: {
          ids: [VARIANT_2.toUpperCase(), 'bad'],
          byProduct: { [PRODUCT_1]: [VARIANT_1, VARIANT_2] },
        },
      }),
    ).toEqual([VARIANT_1, VARIANT_2])

    expect(fallbackSkuForVariant(VARIANT_1, '  REAL-SKU  ')).toBe('REAL-SKU')
    expect(fallbackSkuForVariant(VARIANT_1, null)).toBe(`SKU-${VARIANT_1.slice(0, 8)}`)
  })

  it('loads real scoped customers and products/variants and decrypts encrypted customer payloads', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-links-'))
    try {
      const customersCatalog = path.join(dir, 'customers-catalog.json')
      const catalogCatalog = path.join(dir, 'catalog-catalog.json')
      await writeFile(
        customersCatalog,
        JSON.stringify({
          tenantId: TEST_SCOPE.tenantId,
          organizationId: TEST_SCOPE.organizationId,
          companies: { hot: [CUSTOMER_1] },
        }),
        'utf8',
      )
      await writeFile(
        catalogCatalog,
        JSON.stringify({
          tenantId: TEST_SCOPE.tenantId,
          organizationId: TEST_SCOPE.organizationId,
          suite: 'catalog',
          variants: { ids: [VARIANT_1] },
        }),
        'utf8',
      )

      const db = makeMockDb({
        customer_entities: [
          {
            id: CUSTOMER_1,
            kind: 'company',
            display_name: 'enc:company-name',
            primary_email: 'enc:email',
            primary_phone: 'enc:phone',
          },
        ],
        customer_people: [],
        customer_companies: [
          { id: 'c1', entity_id: CUSTOMER_1, legal_name: 'enc:legal-name', brand_name: null },
        ],
        customer_addresses: [
          {
            id: 'a1',
            entity_id: CUSTOMER_1,
            name: 'enc:addr-name',
            recipient_name: null,
            company_name: 'enc:company-name',
            purpose: 'billing',
            address_line1: 'enc:line1',
            address_line2: null,
            city: 'Austin',
            region: 'TX',
            postal_code: '78701',
            country: 'US',
            latitude: 30.26,
            longitude: -97.74,
            is_primary: true,
          },
        ],
        catalog_product_variants: [
          {
            variant_id: VARIANT_1,
            product_id: PRODUCT_1,
            variant_sku: 'SKU-REAL-001',
            variant_name: 'Standard',
            product_sku: 'PROD-001',
            product_title: 'Precision Sensor',
            product_description: 'Sensor desc',
            default_sales_unit: 'box',
            default_unit: 'pcs',
          },
        ],
        catalog_product_variant_prices: [
          { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'USD', unit_price_net: '125.00', unit_price_gross: '153.75' },
          { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'EUR', unit_price_net: '112.00', unit_price_gross: '137.76' },
        ],
      })

      const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => {
        const next: Record<string, unknown> = { ...payload }
        for (const [key, value] of Object.entries(next)) {
          if (typeof value === 'string' && value.startsWith('enc:')) {
            next[key] = `dec:${value.slice(4)}`
          }
        }
        return next
      })
      const service = { decryptEntityPayload } as unknown as TenantDataEncryptionService

      const pools = await loadSalesLinkedPools({
        db,
        scope: TEST_SCOPE,
        container: makeTestCurrencyContainer(TEST_SCOPE),
        customersCatalog,
        catalogCatalog,
        encryptionService: service,
      })

      expect(decryptEntityPayload).toHaveBeenCalledTimes(3)
      expect(pools.customers.rows[0].contactId).toBeNull()
      expect(pools.customers.rows[0].displayName).toBe('dec:company-name')
      expect(pools.customers.rows[0].primaryEmail).toBe('dec:email')
      expect(pools.customers.rows[0].billingAddress.addressLine1).toBe('dec:line1')
      expect(pools.products.rows[0]).toMatchObject({
        productId: PRODUCT_1,
        variantId: VARIANT_1,
        sku: 'SKU-REAL-001',
        name: 'Precision Sensor - Standard',
        unitPriceMinor: 12_500,
        quantityUnit: 'box',
      })
      expect(pools.products.rows[0].pricesByCurrency?.USD?.amount.toFixed(2)).toBe('125.00')
      expect(pools.products.rows[0].pricesByCurrency?.USD?.currency.code).toBe('USD')
      expect(pools.products.rows[0].pricesByCurrency?.EUR?.amount.toFixed(2)).toBe('112.00')
      expect(pools.products.rows[0].pricesByCurrency?.EUR?.currency.code).toBe('EUR')

      const sanitized = sanitizeLinkedReferences([pools.customers, pools.products])
      expect(sanitized.customers.catalogPath).toBeUndefined()
      expect(sanitized.catalogProducts.catalogPath).toBeUndefined()
      expect(sanitized.customers.count).toBe(1)
      expect(sanitized.catalogProducts.count).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('fails closed when encryption is enabled without TenantDataEncryptionService', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const db = makeMockDb({
      customer_entities: [{ id: CUSTOMER_1, kind: 'company', display_name: 'enc:name', primary_email: null, primary_phone: null }],
      catalog_product_variants: [
        {
          variant_id: VARIANT_1,
          product_id: PRODUCT_1,
          variant_sku: 'SKU-1',
          variant_name: null,
          product_sku: null,
          product_title: 'Widget',
          product_description: null,
          default_sales_unit: null,
          default_unit: 'pcs',
        },
      ],
    })

    await expect(
      loadSalesLinkedPools({
        db,
        scope: TEST_SCOPE,
        container: makeTestCurrencyContainer(TEST_SCOPE),
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: null,
      }),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/)
  })

  it('fails clearly when target scope has no eligible customers or products', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const emptyCustomersDb = makeMockDb({
      customer_entities: [],
      catalog_product_variants: [{ variant_id: VARIANT_1, product_id: PRODUCT_1, product_title: 'Widget' }],
    })
    await expect(
      loadSalesLinkedPools({
        db: emptyCustomersDb,
        scope: TEST_SCOPE,
        container: makeTestCurrencyContainer(TEST_SCOPE),
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: null,
      }),
    ).rejects.toThrow(SalesPerfLinkUsageError)

    const emptyProductsDb = makeMockDb({
      customer_entities: [{ id: CUSTOMER_1, kind: 'company', display_name: 'Acme' }],
      catalog_product_variants: [],
    })
    await expect(
      loadSalesLinkedPools({
        db: emptyProductsDb,
        scope: TEST_SCOPE,
        container: makeTestCurrencyContainer(TEST_SCOPE),
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: null,
      }),
    ).rejects.toThrow(SalesPerfLinkUsageError)
  })

  it('uses createFieldDecryptor when available, fails closed on still-sealed ciphertext, and rejects wrong customers catalog suite', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const sealed = encryptWithAesGcm('Northwind Industrial', generateDek()).raw
    const db = makeMockDb({
      customer_entities: [{ id: CUSTOMER_1, kind: 'company', display_name: sealed, primary_email: null, primary_phone: null }],
      catalog_product_variants: [
        {
          variant_id: VARIANT_1,
          product_id: PRODUCT_1,
          variant_sku: 'SKU-1',
          variant_name: null,
          product_sku: null,
          product_title: 'Widget',
          product_description: null,
          default_sales_unit: null,
          default_unit: 'pcs',
        },
      ],
    })

    const createFieldDecryptor = jest.fn(async () => ({
      decrypt: (payload: Record<string, unknown>) => ({
        payload: { ...payload, display_name: 'Northwind Industrial' },
        needsSlowPath: false as const,
      }),
    }))
    const pools = await loadSalesLinkedPools({
      db,
      scope: TEST_SCOPE,
      container: makeTestCurrencyContainer(TEST_SCOPE),
      customersCatalog: null,
      catalogCatalog: null,
      encryptionService: { createFieldDecryptor } as unknown as TenantDataEncryptionService,
    })
    expect(createFieldDecryptor).toHaveBeenCalledTimes(1)
    expect(pools.customers.rows[0].displayName).toBe('Northwind Industrial')

    const sealedService = {
      decryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload),
    } as unknown as TenantDataEncryptionService
    await expect(
      loadSalesLinkedPools({
        db,
        scope: TEST_SCOPE,
        container: makeTestCurrencyContainer(TEST_SCOPE),
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: sealedService,
      }),
    ).rejects.toThrow(/left .* sealed/i)

    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-suite-'))
    try {
      const wrongSuitePath = path.join(dir, 'wrong-suite.json')
      await writeFile(
        wrongSuitePath,
        JSON.stringify({
          tenantId: TEST_SCOPE.tenantId,
          organizationId: TEST_SCOPE.organizationId,
          suite: 'catalog',
          companies: { hot: [CUSTOMER_1] },
        }),
        'utf8',
      )
      await expect(
        loadSalesLinkedPools({
          db,
          scope: TEST_SCOPE,
          container: makeTestCurrencyContainer(TEST_SCOPE),
          customersCatalog: wrongSuitePath,
          catalogCatalog: null,
          encryptionService: null,
        }),
      ).rejects.toThrow(SalesPerfLinkUsageError)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('changes linked pool fingerprints when currency-specific prices or customer addresses change', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const makePools = (eurPrice: string, billingCity: string) =>
      loadSalesLinkedPools({
        db: makeMockDb({
          customer_entities: [{ id: CUSTOMER_1, kind: 'company', display_name: 'Acme', primary_email: 'a@b.test', primary_phone: '+1-555-0100' }],
          customer_addresses: [{ id: 'a1', entity_id: CUSTOMER_1, purpose: 'billing', address_line1: '1 Main', city: billingCity, region: 'TX', postal_code: '78701', country: 'US', is_primary: true }],
          catalog_product_variants: [{ variant_id: VARIANT_1, product_id: PRODUCT_1, variant_sku: 'SKU-1', product_title: 'Widget', default_unit: 'pcs' }],
          catalog_product_variant_prices: [
            { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'USD', unit_price_net: '100.00', unit_price_gross: '107.00' },
            { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'EUR', unit_price_net: eurPrice, unit_price_gross: eurPrice },
          ],
        }),
        scope: TEST_SCOPE,
        container: makeTestCurrencyContainer(TEST_SCOPE),
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: null,
      })

    const baseline = await makePools('90.00', 'Austin')
    const eurChanged = await makePools('95.00', 'Austin')
    const eurSubCentChanged = await makePools('90.004', 'Austin')
    const eurSubCentHalfUp = await makePools('90.005', 'Austin')
    const cityChanged = await makePools('90.00', 'Dallas')

    expect(baseline.products.fingerprint).not.toBe(eurChanged.products.fingerprint)
    expect(baseline.products.fingerprint).not.toBe(eurSubCentChanged.products.fingerprint)
    expect(eurSubCentChanged.products.fingerprint).not.toBe(eurSubCentHalfUp.products.fingerprint)
    expect(baseline.customers.fingerprint).not.toBe(cityChanged.customers.fingerprint)
  })

  it.each(['missing container', 'missing resolver', 'unknown or inactive currency', 'lookup failure'])(
    'refuses catalog prices when scoped Currency resolution fails: %s',
    async (failure) => {
      process.env.TENANT_DATA_ENCRYPTION = 'false'
      const container = failure === 'missing container'
        ? undefined
        : failure === 'missing resolver'
          ? { resolve: () => null } as unknown as AppContainer
          : failure === 'lookup failure'
            ? {
                resolve: () => ({
                  getCurrency: async () => { throw new Error('[internal] currency lookup unavailable') },
                  getDecimalPlaces: async () => 2,
                }),
              } as unknown as AppContainer
            : makeTestCurrencyContainer(TEST_SCOPE, {})
      await expect(loadSalesLinkedPools({
        db: makeMockDb({
          customer_entities: [{ id: CUSTOMER_1, kind: 'company', display_name: 'Acme' }],
          catalog_product_variants: [{ variant_id: VARIANT_1, product_id: PRODUCT_1, product_title: 'Widget' }],
          catalog_product_variant_prices: [
            { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'USD', unit_price_net: '12.345' },
          ],
        }),
        scope: TEST_SCOPE,
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: null,
        container,
        profileCurrencies: [{ code: 'USD', decimalPlaces: 2, weight: 1 }],
      })).rejects.toThrow(CurrencyNotResolvedError)
    },
  )

  it('parses catalog prices into exact Money with resolved tenant Currency, rounds half-up at the legacy boundary, and enforces range bounds', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const mockContainer = {
      resolve: jest.fn((name: string) => {
        if (name !== 'currencyPrecisionService') return null
        return {
          getCurrency: async ({ code }: { code: string }) => {
            if (code === 'KWD') return { code: 'KWD', decimalPlaces: 3, symbol: 'KD' }
            if (code === 'USD') return { code: 'USD', decimalPlaces: 2, symbol: '$' }
            if (code === 'EUR') return { code: 'EUR', decimalPlaces: 2, symbol: '€' }
            if (code === 'PLN') return { code: 'PLN', decimalPlaces: 2, symbol: 'zł' }
            return null
          },
        }
      }),
    } as unknown as AppContainer

    const pools = await loadSalesLinkedPools({
      db: makeMockDb({
        customer_entities: [{ id: CUSTOMER_1, kind: 'company', display_name: 'Acme' }],
        catalog_product_variants: [{ variant_id: VARIANT_1, product_id: PRODUCT_1, variant_sku: 'SKU-1', product_title: 'Widget', default_unit: 'pcs' }],
        catalog_product_variant_prices: [
          // 1.005 * 100 in IEEE-754 float is 100.49999999999999 (Math.round -> 100); exact Money halfUp -> 101
          { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'USD', unit_price_net: '1.005', unit_price_gross: '1.08' },
          { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'EUR', unit_price_net: '19.995', unit_price_gross: '23.79' },
          { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'PLN', unit_price_net: '49.90', unit_price_gross: '61.38' },
          { variant_id: VARIANT_1, product_id: PRODUCT_1, currency_code: 'KWD', unit_price_net: '12.345', unit_price_gross: '12.345' },
        ],
      }),
      scope: TEST_SCOPE,
      customersCatalog: null,
      catalogCatalog: null,
      encryptionService: null,
      container: mockContainer,
    })

    const product = pools.products.rows[0]
    expect(product.pricesByCurrency?.USD?.amount.toFixed()).toBe('1.005')
    expect(product.pricesByCurrency?.EUR?.amount.toFixed()).toBe('19.995')
    expect(product.pricesByCurrency?.KWD?.amount.toFixed()).toBe('12.345')
    expect(product.pricesByCurrency?.KWD?.currency.decimalPlaces).toBe(3)
    expect(product.pricesByCurrency?.KWD?.currency.symbol).toBe('KD')
    expect(product.unitPriceMinor).toBe(101)

    expect(
      moneyToLegacyMinorUnits(restoreMoney({ amount: '1.005', currencyCode: 'USD', currencyDecimalPlaces: 2 })),
    ).toBe(101)
    expect(() =>
      moneyToLegacyMinorUnits(restoreMoney({ amount: '-0.01', currencyCode: 'USD', currencyDecimalPlaces: 2 })),
    ).toThrow(RangeError)
    expect(() =>
      moneyToLegacyMinorUnits(
        restoreMoney({ amount: '999999999999999.99', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
      ),
    ).toThrow(RangeError)

    // Generated orders apply each currency's exact Money price with explicit halfUp rounding
    const ctx = {
      ...makeTestContext({ orderCount: 25, quoteCount: 5 }),
      referenceMode: 'linked' as const,
      linkedCustomers: [SAMPLE_CUSTOMER],
      linkedProducts: [product],
    }
    const batch = buildOrderBatch(ctx, 0, 25)
    const currenciesSeen = new Set<string>()
    for (const line of batch.rows.sales_order_lines) {
      const code = String(line.currency_code)
      currenciesSeen.add(code)
      if (code === 'USD') expect(line.unit_price_net).toBe('1.01')
      if (code === 'EUR') expect(line.unit_price_net).toBe('20.00')
      if (code === 'PLN') expect(line.unit_price_net).toBe('49.90')
    }
    expect(currenciesSeen.has('USD')).toBe(true)
    expect(currenciesSeen.has('EUR')).toBe(true)
    expect(currenciesSeen.has('PLN')).toBe(true)
  })

  it('uses linked customer and product pools across orders, quotes, catalog.json, manifest.json, and keeps salesCalculationService parity', async () => {
    const baseCtx = makeTestContext({ orderCount: 5, quoteCount: 3 })
    const linkedReferences = {
      customers: { source: 'database' as const, table: 'customer_entities', count: 1, fingerprint: '1'.repeat(64) },
      catalogProducts: { source: 'database' as const, table: 'catalog_product_variants', count: 1, fingerprint: '2'.repeat(64) },
    }
    const ctx = {
      ...baseCtx,
      referenceMode: 'linked' as const,
      linkedCustomers: [SAMPLE_CUSTOMER],
      linkedProducts: [SAMPLE_PRODUCT],
      linkedReferences,
    }

    const orderBatch = buildOrderBatch(ctx, 0, 5)
    expect(orderBatch.rows.sales_orders.every((row) => row.customer_entity_id === CUSTOMER_1)).toBe(true)
    expect(orderBatch.rows.sales_order_lines.every((row) => row.product_id === PRODUCT_1)).toBe(true)
    expect(orderBatch.rows.sales_order_lines.every((row) => row.product_variant_id === VARIANT_1)).toBe(true)
    expect(orderBatch.rows.sales_order_lines.every((row) => row.quantity_unit === 'box')).toBe(true)
    expect(orderBatch.rows.sales_order_lines.every((row) => row.name === SAMPLE_PRODUCT.name)).toBe(true)
    expect(orderBatch.rows.sales_order_lines.every((row) => row.catalog_snapshot !== null)).toBe(true)

    const quoteBatch = buildQuoteBatch(ctx, 0, 3)
    expect(quoteBatch.rows.sales_quotes.every((row) => row.customer_entity_id === CUSTOMER_1)).toBe(true)
    expect(quoteBatch.rows.sales_quote_lines.every((row) => row.product_id === PRODUCT_1)).toBe(true)
    expect(quoteBatch.rows.sales_quote_lines.every((row) => row.product_variant_id === VARIANT_1)).toBe(true)

    const catalog = buildCatalog(ctx)
    expect(catalog.customers.ids).toEqual([CUSTOMER_1])

    const manifest = buildManifest(ctx, emptyManifestCounts(), {
      startedAt: `${TEST_ANCHOR}T08:00:00.000Z`,
      finishedAt: new Date(`${TEST_ANCHOR}T08:01:00.000Z`),
    })
    expect(manifest.linkedReferences).toEqual(linkedReferences)

    // Verify salesCalculationService parity for the first linked order
    const order = orderBatch.rows.sales_orders[0]
    const lines = orderBatch.rows.sales_order_lines.filter((line) => line.order_id === order.id)
    const adjustments = orderBatch.rows.sales_order_adjustments.filter((adj) => adj.order_id === order.id)
    const registry = createSalesCalculationRegistry()
    const calculated = await registry.calculateDocument({
      documentKind: 'order',
      lines: lines.map((line) => ({
        id: String(line.id),
        kind: 'product',
        quantity: Number(line.quantity),
        currencyCode: String(line.currency_code),
        unitPriceNet: Number(line.unit_price_net),
        unitPriceGross: Number(line.unit_price_gross),
        discountPercent: Number(line.discount_percent),
        taxRate: Number(line.tax_rate),
        taxAmount: Number(line.tax_amount),
      })),
      adjustments: adjustments.map((adj) => ({
        id: String(adj.id),
        scope: adj.scope as 'order' | 'line',
        kind: String(adj.kind),
        amountNet: Number(adj.amount_net),
        amountGross: Number(adj.amount_gross),
        currencyCode: String(adj.currency_code),
        position: Number(adj.position),
        metadata: adj.metadata ? JSON.parse(String(adj.metadata)) : null,
      })),
      context: {
        tenantId: ctx.scope.tenantId,
        organizationId: ctx.scope.organizationId,
        currencyCode: String(order.currency_code),
        amountDecimalPlaces: 2,
      },
      existingTotals: {
        paidTotalAmount: Number(order.paid_total_amount),
        refundedTotalAmount: Number(order.refunded_total_amount),
      },
    })

    expect(Number(order.grand_total_net_amount)).toBeCloseTo(calculated.totals.grandTotalNetAmount, 2)
    expect(Number(order.grand_total_gross_amount)).toBeCloseTo(calculated.totals.grandTotalGrossAmount, 2)
  })

  it('detects linked pool drift in inputsChecksum while ignoring machine-local catalogPath', () => {
    const ctx = makeTestContext()
    const basePool = {
      key: 'customers',
      source: 'catalog' as const,
      table: 'customer_entities',
      ids: [CUSTOMER_1],
      rows: [SAMPLE_CUSTOMER],
      count: 1,
      fingerprint: 'a'.repeat(64),
    }

    const checksumA = computeSalesInputsChecksum({
      refs: ctx.refs,
      encryptionEnabled: false,
      referenceMode: 'linked',
      catalogInputs: { customers: true, catalog: false },
      linkedPools: [{ ...basePool, catalogPath: '/machine-a/customers/catalog.json' }],
    })
    const checksumB = computeSalesInputsChecksum({
      refs: ctx.refs,
      encryptionEnabled: false,
      referenceMode: 'linked',
      catalogInputs: { customers: true, catalog: false },
      linkedPools: [{ ...basePool, catalogPath: '/machine-b/customers/catalog.json' }],
    })
    const checksumDrifted = computeSalesInputsChecksum({
      refs: ctx.refs,
      encryptionEnabled: false,
      referenceMode: 'linked',
      catalogInputs: { customers: true, catalog: false },
      linkedPools: [{ ...basePool, fingerprint: 'b'.repeat(64), catalogPath: '/machine-a/customers/catalog.json' }],
    })
    const checksumStandalone = computeSalesInputsChecksum({
      refs: ctx.refs,
      encryptionEnabled: false,
      referenceMode: 'standalone',
      catalogInputs: { customers: false, catalog: false },
      linkedPools: null,
    })

    expect(checksumA).toBe(checksumB)
    expect(checksumA).not.toBe(checksumDrifted)
    expect(checksumA).not.toBe(checksumStandalone)
  })
})
