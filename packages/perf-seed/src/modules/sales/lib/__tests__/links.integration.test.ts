/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue } from 'awilix'
import { CurrencyNotResolvedError } from '@open-mercato/shared/lib/money'
import { sql } from 'kysely'
import type { StartedTestContainer } from 'testcontainers'
import * as catalogEntities from '@open-mercato/core/modules/catalog/data/entities'
import * as customerEntities from '@open-mercato/core/modules/customers/data/entities'
import customerEncryptionMaps from '@open-mercato/core/modules/customers/encryption'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { getEntityIds, registerEntityIds, type EntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createSalesCalculationRegistry } from '@open-mercato/core/modules/sales/lib/calculations'
import * as salesEntities from '@open-mercato/core/modules/sales/data/entities'
import { SalesOrder, SalesOrderAdjustment, SalesOrderLine } from '@open-mercato/core/modules/sales/data/entities'
import salesEncryptionMaps from '@open-mercato/core/modules/sales/encryption'
import { buildOrderBatch, parseAnchorDate } from '../generator'
import * as insertModule from '../insert'
import { loadSalesLinkedPools } from '../links'
import { PERF_PROFILES } from '../profile'
import { orderBatchCounts, runPerfSeed, SEED_PERF_EXIT } from '../run'
import { ensurePerfSetup } from '../setup'
import { computeLegacySalesInputsChecksum, STATE_FILE_NAME } from '../state'
import { emptyManifestCounts, ORDER_BATCH_TABLES, type GeneratorContext, type PerfSeedDatabase } from '../types'
import { makeTestCurrencyContainer, TEST_ANCHOR } from './fixtures'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

function extractEntityClasses(mod: Record<string, unknown>): Array<new (...args: unknown[]) => unknown> {
  return Object.values(mod).filter(
    (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
  )
}

function makeInMemoryKms(deksByTenant: Map<string, TenantDek>): KmsService {
  return {
    isHealthy: () => true,
    isConfigured: () => true,
    describeMode: () => 'local',
    getTenantDek: async (tenantId: string) => deksByTenant.get(tenantId) ?? null,
    createTenantDek: async (tenantId: string) => {
      const existing = deksByTenant.get(tenantId)
      if (existing) return existing
      const created: TenantDek = { tenantId, key: generateDek(), fetchedAt: Date.now() }
      deksByTenant.set(tenantId, created)
      return created
    },
    getCachedTenantDek: (tenantId: string) => deksByTenant.get(tenantId) ?? null,
  } as unknown as KmsService
}

describeWithPostgres('sales perfSeed --link-existing against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  const originalEncryption = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_perf_seed_links', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    const entities = [
      ...extractEntityClasses(salesEntities),
      ...extractEntityClasses(customerEntities),
      ...extractEntityClasses(catalogEntities),
      Tenant,
      Organization,
      Dictionary,
      DictionaryEntry,
      EncryptionMap,
    ]
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_perf_seed_links',
      user: 'postgres',
      password,
      entities,
      pool: { min: 0, max: 6 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    if (originalEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryption
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryption
  })

  async function seedTenantOrg(tenantId: string, organizationId: string): Promise<void> {
    const em = orm.em.fork()
    const tenant = em.create(Tenant, {
      id: tenantId,
      name: `Perf Tenant ${tenantId.slice(0, 6)}`,
      isActive: true,
    })
    const org = em.create(Organization, {
      id: organizationId,
      tenant,
      name: `Perf Org ${organizationId.slice(0, 6)}`,
      isActive: true,
    })
    em.persist([tenant, org])
    await em.flush()
  }

  async function seedEncryptionMaps(tenantId: string, organizationId: string): Promise<void> {
    const em = orm.em.fork()
    for (const map of [...customerEncryptionMaps, ...salesEncryptionMaps]) {
      em.persist(
        em.create(EncryptionMap, {
          entityId: map.entityId,
          tenantId,
          organizationId,
          fieldsJson: map.fields.map((rule) => ({
            field: rule.field,
            ...(rule.hashField ? { hashField: rule.hashField } : {}),
          })),
          isActive: true,
        }),
      )
    }
    await em.flush()
  }

  it('loads strictly scoped, active, decrypted customers and prioritized base catalog prices from PostgreSQL', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const otherTenantId = randomUUID()
    const otherOrgId = randomUUID()
    await seedTenantOrg(tenantId, orgId)
    await seedTenantOrg(otherTenantId, otherOrgId)
    await seedEncryptionMaps(tenantId, orgId)

    const dek = generateDek()
    const deks = new Map<string, TenantDek>([[tenantId, { tenantId, key: dek, fetchedAt: Date.now() }]])
    const em = orm.em.fork()
    const encryptionService = new TenantDataEncryptionService(em, {
      kms: makeInMemoryKms(deks),
      isolatedKeyCache: true,
      defaultEncryptionMaps: [...customerEncryptionMaps, ...salesEncryptionMaps],
    })
    const db = em.getKysely<PerfSeedDatabase>()
    const now = new Date('2026-12-21T12:00:00.000Z')

    const activeCompanyId = randomUUID()
    const activePersonId = randomUUID()
    const personProfileId = randomUUID()
    const inactiveCustomerId = randomUUID()
    const deletedCustomerId = randomUUID()
    const foreignCustomerId = randomUUID()

    const sealedCompanyName = encryptWithAesGcm('Northwind Industrial', dek).raw
    const sealedCompanyEmail = encryptWithAesGcm('billing@northwind.example', dek).raw
    const sealedPersonName = encryptWithAesGcm('Ada Lovelace', dek).raw
    const sealedFirstName = encryptWithAesGcm('Ada', dek).raw
    const sealedLastName = encryptWithAesGcm('Lovelace', dek).raw
    const sealedAddrLine1 = encryptWithAesGcm('100 Market St', dek).raw

    await sql`
      insert into customer_entities (id, organization_id, tenant_id, kind, display_name, primary_email, primary_phone, is_active, created_at, updated_at, deleted_at)
      values
        (${activeCompanyId}, ${orgId}, ${tenantId}, 'company', ${sealedCompanyName}, ${sealedCompanyEmail}, null, true, ${now}, ${now}, null),
        (${activePersonId}, ${orgId}, ${tenantId}, 'person', ${sealedPersonName}, null, null, true, ${now}, ${now}, null),
        (${inactiveCustomerId}, ${orgId}, ${tenantId}, 'company', 'Inactive Co', null, null, false, ${now}, ${now}, null),
        (${deletedCustomerId}, ${orgId}, ${tenantId}, 'company', 'Deleted Co', null, null, true, ${now}, ${now}, ${now}),
        (${foreignCustomerId}, ${otherOrgId}, ${otherTenantId}, 'company', 'Foreign Co', null, null, true, ${now}, ${now}, null)
    `.execute(db)

    await sql`
      insert into customer_people (id, organization_id, tenant_id, entity_id, first_name, last_name, do_not_contact, do_not_email, created_at, updated_at)
      values (${personProfileId}, ${orgId}, ${tenantId}, ${activePersonId}, ${sealedFirstName}, ${sealedLastName}, false, false, ${now}, ${now})
    `.execute(db)

    await sql`
      insert into customer_addresses (id, organization_id, tenant_id, entity_id, purpose, address_line1, city, region, postal_code, country, is_primary, created_at, updated_at)
      values (${randomUUID()}, ${orgId}, ${tenantId}, ${activeCompanyId}, 'billing', ${sealedAddrLine1}, 'Austin', 'TX', '78701', 'US', true, ${now}, ${now})
    `.execute(db)

    const priceKindId = randomUUID()
    await sql`
      insert into catalog_price_kinds (id, organization_id, tenant_id, code, title, display_mode, currency_code, is_promotion, is_active, created_at, updated_at)
      values (${priceKindId}, ${orgId}, ${tenantId}, 'regular', 'Regular', 'excluding-tax', 'USD', false, true, ${now}, ${now})
    `.execute(db)

    const productId = randomUUID()
    const deletedProductId = randomUUID()
    const foreignProductId = randomUUID()
    await sql`
      insert into catalog_products (id, organization_id, tenant_id, title, sku, default_unit, is_configurable, is_active, created_at, updated_at, deleted_at)
      values
        (${productId}, ${orgId}, ${tenantId}, 'Precision Sensor', 'PROD-001', 'box', false, true, ${now}, ${now}, null),
        (${deletedProductId}, ${orgId}, ${tenantId}, 'Deleted Product', 'PROD-DEL', 'pcs', false, true, ${now}, ${now}, ${now}),
        (${foreignProductId}, ${otherOrgId}, ${otherTenantId}, 'Foreign Product', 'PROD-FOR', 'pcs', false, true, ${now}, ${now}, null)
    `.execute(db)

    const variantA = randomUUID()
    const variantB = randomUUID()
    const inactiveVariant = randomUUID()
    const variantOfDeletedProduct = randomUUID()
    const foreignVariant = randomUUID()
    await sql`
      insert into catalog_product_variants (id, product_id, organization_id, tenant_id, name, sku, is_default, is_active, created_at, updated_at, deleted_at)
      values
        (${variantA}, ${productId}, ${orgId}, ${tenantId}, 'Standard', 'SKU-A', true, true, ${now}, ${now}, null),
        (${variantB}, ${productId}, ${orgId}, ${tenantId}, 'Lite', 'SKU-B', false, true, ${now}, ${now}, null),
        (${inactiveVariant}, ${productId}, ${orgId}, ${tenantId}, 'Off', 'SKU-OFF', false, false, ${now}, ${now}, null),
        (${variantOfDeletedProduct}, ${deletedProductId}, ${orgId}, ${tenantId}, 'Orphan', 'SKU-ORPHAN', false, true, ${now}, ${now}, null),
        (${foreignVariant}, ${foreignProductId}, ${otherOrgId}, ${otherTenantId}, 'Foreign', 'SKU-FOR', true, true, ${now}, ${now}, null)
    `.execute(db)

    // Seed competing prices:
    // - user_id-scoped and user_group_id-scoped prices must be ignored
    // - a sale price with lexicographically smallest UUID must lose to regular undated price
    // - variantB has no variant price so it falls back to product-level price
    await sql`
      insert into catalog_product_variant_prices (
        id, variant_id, product_id, offer_id, price_kind_id, organization_id, tenant_id,
        currency_code, kind, min_quantity, unit_price_net, unit_price_gross,
        channel_id, user_id, user_group_id, customer_id, customer_group_id, starts_at, ends_at, created_at, updated_at
      )
      values
        ('00000000-0000-4000-8000-000000000001', ${variantA}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'regular', 1, '1.00', '1.07', null, ${randomUUID()}, null, null, null, null, null, ${now}, ${now}),
        ('00000000-0000-4000-8000-000000000002', ${variantA}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'regular', 1, '2.00', '2.14', null, null, ${randomUUID()}, null, null, null, null, ${now}, ${now}),
        ('00000000-0000-4000-8000-000000000003', ${variantA}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'sale', 1, '50.00', '53.50', null, null, null, null, null, ${now}, ${now}, ${now}, ${now}),
        ('ffffffff-ffff-4fff-8fff-ffffffffffff', ${variantA}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'regular', 1, '125.00', '133.75', null, null, null, null, null, null, null, ${now}, ${now}),
        ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', ${variantA}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'EUR', 'regular', 1, '110.00', '130.90', null, null, null, null, null, null, null, ${now}, ${now}),
        ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', null, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'regular', 1, '75.00', '80.25', null, null, null, null, null, null, null, ${now}, ${now})
    `.execute(db)

    await expect(loadSalesLinkedPools({
      db,
      scope: { tenantId, organizationId: orgId },
      container: makeTestCurrencyContainer({ tenantId, organizationId: orgId }, {}),
      customersCatalog: null,
      catalogCatalog: null,
      encryptionService,
      em,
      profileCurrencies: PERF_PROFILES['perf-v1'].currencies,
    })).rejects.toThrow(CurrencyNotResolvedError)

    const pools = await loadSalesLinkedPools({
      db,
      scope: { tenantId, organizationId: orgId },
      container: makeTestCurrencyContainer({ tenantId, organizationId: orgId }),
      customersCatalog: null,
      catalogCatalog: null,
      encryptionService,
      em,
    })

    expect(pools.customers.ids).toEqual([activeCompanyId, activePersonId].sort())
    const company = pools.customers.rows.find((row) => row.id === activeCompanyId)!
    const person = pools.customers.rows.find((row) => row.id === activePersonId)!
    expect(company.displayName).toBe('Northwind Industrial')
    expect(company.primaryEmail).toBe('billing@northwind.example')
    expect(company.billingAddress.addressLine1).toBe('100 Market St')
    expect(company.contactId).toBeNull()
    expect(person.displayName).toBe('Ada Lovelace')
    expect(person.firstName).toBe('Ada')
    expect(person.contactId).toBe(personProfileId)

    expect(pools.products.ids).toEqual([variantA, variantB].sort())
    const loadedA = pools.products.rows.find((row) => row.variantId === variantA)!
    const loadedB = pools.products.rows.find((row) => row.variantId === variantB)!
    expect(loadedA.unitPriceMinor).toBe(12_500)
    expect(loadedA.pricesByCurrency?.USD?.amount.toFixed(2)).toBe('125.00')
    expect(loadedA.pricesByCurrency?.USD?.currency.code).toBe('USD')
    expect(loadedA.pricesByCurrency?.EUR?.amount.toFixed(2)).toBe('110.00')
    expect(loadedA.pricesByCurrency?.EUR?.currency.code).toBe('EUR')
    expect(loadedB.unitPriceMinor).toBe(7_500)

    // Fail closed when a row is sealed with an unknown DEK
    const wrongDek = generateDek()
    const wrongService = new TenantDataEncryptionService(em, {
      kms: makeInMemoryKms(new Map([[tenantId, { tenantId, key: wrongDek, fetchedAt: Date.now() }]])),
      isolatedKeyCache: true,
      defaultEncryptionMaps: [...customerEncryptionMaps, ...salesEncryptionMaps],
    })
    await expect(
      loadSalesLinkedPools({
        db,
        scope: { tenantId, organizationId: orgId },
        container: makeTestCurrencyContainer({ tenantId, organizationId: orgId }),
        customersCatalog: null,
        catalogCatalog: null,
        encryptionService: wrongService,
        em,
      }),
    ).rejects.toThrow(/sealed/i)

    // Upstream catalog filtering restricts to the valid in-scope intersection
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-pg-filter-'))
    try {
      const customersCatalog = path.join(dir, 'customers.json')
      const catalogCatalog = path.join(dir, 'catalog.json')
      await writeFile(
        customersCatalog,
        JSON.stringify({
          tenantId,
          organizationId: orgId,
          companies: { hot: [activeCompanyId, inactiveCustomerId, foreignCustomerId] },
        }),
        'utf8',
      )
      await writeFile(
        catalogCatalog,
        JSON.stringify({
          tenantId,
          organizationId: orgId,
          suite: 'catalog',
          variants: { ids: [variantA, inactiveVariant, foreignVariant] },
        }),
        'utf8',
      )
      const filtered = await loadSalesLinkedPools({
        db,
        scope: { tenantId, organizationId: orgId },
        container: makeTestCurrencyContainer({ tenantId, organizationId: orgId }),
        customersCatalog,
        catalogCatalog,
        encryptionService,
        em,
      })
      expect(filtered.customers.ids).toEqual([activeCompanyId])
      expect(filtered.products.ids).toEqual([variantA])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs full --link-existing seed, resumes after interruption, verifies calculation parity, and rejects EUR price drift on --resume', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const tenantId = randomUUID()
    const orgId = randomUUID()
    await seedTenantOrg(tenantId, orgId)

    const em = orm.em.fork()
    const db = em.getKysely<PerfSeedDatabase>()
    const now = new Date('2026-12-21T12:00:00.000Z')
    const customerId = randomUUID()
    const productId = randomUUID()
    const variantId = randomUUID()
    const priceKindId = randomUUID()
    const eurPriceId = randomUUID()

    await sql`
      insert into customer_entities (id, organization_id, tenant_id, kind, display_name, primary_email, primary_phone, is_active, created_at, updated_at, deleted_at)
      values (${customerId}, ${orgId}, ${tenantId}, 'company', 'Meridian Supply', 'orders@meridian.example', '+1-555-0199', true, ${now}, ${now}, null)
    `.execute(db)
    await sql`
      insert into customer_addresses (id, organization_id, tenant_id, entity_id, purpose, address_line1, city, region, postal_code, country, is_primary, created_at, updated_at)
      values (${randomUUID()}, ${orgId}, ${tenantId}, ${customerId}, 'billing', '500 Harbor Way', 'Seattle', 'WA', '98101', 'US', true, ${now}, ${now})
    `.execute(db)
    await sql`
      insert into catalog_price_kinds (id, organization_id, tenant_id, code, title, display_mode, currency_code, is_promotion, is_active, created_at, updated_at)
      values (${priceKindId}, ${orgId}, ${tenantId}, 'regular', 'Regular', 'excluding-tax', 'USD', false, true, ${now}, ${now})
    `.execute(db)
    await sql`
      insert into catalog_products (id, organization_id, tenant_id, title, sku, default_unit, is_configurable, is_active, created_at, updated_at, deleted_at)
      values (${productId}, ${orgId}, ${tenantId}, 'Thermal Gateway', 'TG-100', 'box', false, true, ${now}, ${now}, null)
    `.execute(db)
    await sql`
      insert into catalog_product_variants (id, product_id, organization_id, tenant_id, name, sku, is_default, is_active, created_at, updated_at, deleted_at)
      values (${variantId}, ${productId}, ${orgId}, ${tenantId}, 'Pro', 'TG-100-PRO', true, true, ${now}, ${now}, null)
    `.execute(db)
    await sql`
      insert into catalog_product_variant_prices (
        id, variant_id, product_id, offer_id, price_kind_id, organization_id, tenant_id,
        currency_code, kind, min_quantity, unit_price_net, unit_price_gross,
        channel_id, user_id, user_group_id, customer_id, customer_group_id, created_at, updated_at
      )
      values
        (${randomUUID()}, ${variantId}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'regular', 1, '80.00', '85.60', null, null, null, null, null, ${now}, ${now}),
        (${eurPriceId}, ${variantId}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'EUR', 'regular', 1, '72.00', '85.68', null, null, null, null, null, ${now}, ${now})
    `.execute(db)

    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-pg-e2e-'))
    const makeContainer = async (): Promise<AppContainer> => {
      const container = makeTestCurrencyContainer({ tenantId, organizationId: orgId })
      container.register({ em: asValue(orm.em.fork()) })
      return container as unknown as AppContainer
    }

    try {
      // Interrupt the second order batch to prove crash-safe --resume against real Postgres
      const realInsertRows = insertModule.insertRows
      let orderBatchCalls = 0
      const insertSpy = jest.spyOn(insertModule, 'insertRows').mockImplementation(async (trx, table, rows) => {
        if (table === 'sales_orders') {
          orderBatchCalls += 1
          if (orderBatchCalls === 2) throw new Error('simulated mid-seed disconnect')
        }
        return realInsertRows(trx, table, rows)
      })

      const baseArgs = [
        '--tenant', tenantId,
        '--org', orgId,
        '--tier', 'XS',
        '--scale', '0.02',
        '--batch', '5',
        '--anchor', TEST_ANCHOR,
        '--link-existing',
        '--out-dir', dir,
      ]
      const firstExit = await runPerfSeed(baseArgs, {
        createContainer: makeContainer,
        writeLine: jest.fn(),
        writeError: jest.fn(),
      })
      expect(firstExit).toBe(SEED_PERF_EXIT.resumable)
      insertSpy.mockRestore()

      const errors: string[] = []
      const resumeExit = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: makeContainer,
        writeLine: jest.fn(),
        writeError: (line) => errors.push(line),
      })
      expect(errors).toEqual([])
      expect(resumeExit).toBe(SEED_PERF_EXIT.ok)

      const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
      expect(manifest.counts.orders).toBe(10)
      expect(manifest.counts.quotes).toBe(4)
      expect(manifest.linkedReferences.customers.count).toBe(1)
      expect(manifest.linkedReferences.catalogProducts.count).toBe(1)
      expect(manifest.linkedReferences.customers.catalogPath).toBeUndefined()

      // Verify persisted orders reference real customer/variant IDs and match salesCalculationService
      const verifyEm = orm.em.fork()
      const orders = await verifyEm.find(SalesOrder, { tenantId, organizationId: orgId })
      expect(orders).toHaveLength(10)
      expect(orders.every((order) => order.customerEntityId === customerId)).toBe(true)
      expect(orders.every((order) => order.customerContactId === null)).toBe(true)

      const firstOrder = orders[0]
      const lines = await verifyEm.find(SalesOrderLine, { order: firstOrder.id, tenantId, organizationId: orgId })
      const adjustments = await verifyEm.find(SalesOrderAdjustment, { order: firstOrder.id, tenantId, organizationId: orgId })
      expect(lines.every((line) => line.productId === productId && line.productVariantId === variantId)).toBe(true)

      const registry = createSalesCalculationRegistry()
      const calculated = await registry.calculateDocument({
        documentKind: 'order',
        lines: lines.map((line) => ({
          id: line.id,
          kind: 'product',
          quantity: Number(line.quantity),
          currencyCode: line.currencyCode,
          unitPriceNet: Number(line.unitPriceNet),
          unitPriceGross: Number(line.unitPriceGross),
          discountPercent: Number(line.discountPercent),
          taxRate: Number(line.taxRate),
          taxAmount: Number(line.taxAmount),
        })),
        adjustments: adjustments.map((adj) => ({
          id: adj.id,
          scope: adj.scope as 'order' | 'line',
          kind: adj.kind,
          amountNet: Number(adj.amountNet),
          amountGross: Number(adj.amountGross),
          currencyCode: adj.currencyCode,
          position: adj.position,
          metadata: adj.metadata ?? null,
        })),
        context: {
          tenantId,
          organizationId: orgId,
          currencyCode: firstOrder.currencyCode,
          amountDecimalPlaces: 2,
        },
        existingTotals: {
          paidTotalAmount: Number(firstOrder.paidTotalAmount),
          refundedTotalAmount: Number(firstOrder.refundedTotalAmount),
        },
      })
      expect(Number(firstOrder.grandTotalNetAmount)).toBeCloseTo(calculated.totals.grandTotalNetAmount, 2)
      expect(Number(firstOrder.grandTotalGrossAmount)).toBeCloseTo(calculated.totals.grandTotalGrossAmount, 2)

      // Mutating EUR price in PostgreSQL must trigger inputsChecksum drift rejection on --resume
      await sql`
        update catalog_product_variant_prices
        set unit_price_net = '79.00', unit_price_gross = '94.01'
        where id = ${eurPriceId}
      `.execute(db)

      const driftExit = await runPerfSeed([...baseArgs, '--resume'], {
        createContainer: makeContainer,
        writeLine: jest.fn(),
        writeError: jest.fn(),
      })
      expect(driftExit).toBe(SEED_PERF_EXIT.usage)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('runs standalone and encrypted --link-existing end-to-end against PostgreSQL with ciphertext-at-rest verification', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const tenantId = randomUUID()
    const orgId = randomUUID()
    await seedTenantOrg(tenantId, orgId)
    await seedEncryptionMaps(tenantId, orgId)

    const dek = generateDek()
    const deks = new Map<string, TenantDek>([[tenantId, { tenantId, key: dek, fetchedAt: Date.now() }]])
    const kms = makeInMemoryKms(deks)
    const em = orm.em.fork()
    const db = em.getKysely<PerfSeedDatabase>()
    const now = new Date('2026-12-21T12:00:00.000Z')

    const customerId = randomUUID()
    const productId = randomUUID()
    const variantId = randomUUID()
    const priceKindId = randomUUID()

    await sql`
      insert into customer_entities (id, organization_id, tenant_id, kind, display_name, primary_email, primary_phone, is_active, created_at, updated_at, deleted_at)
      values (${customerId}, ${orgId}, ${tenantId}, 'company', ${encryptWithAesGcm('Encrypted Buyer Co', dek).raw}, ${encryptWithAesGcm('buyer@enc.example', dek).raw}, null, true, ${now}, ${now}, null)
    `.execute(db)
    await sql`
      insert into customer_addresses (id, organization_id, tenant_id, entity_id, purpose, address_line1, city, region, postal_code, country, is_primary, created_at, updated_at)
      values (${randomUUID()}, ${orgId}, ${tenantId}, ${customerId}, 'billing', ${encryptWithAesGcm('42 Cipher Way', dek).raw}, ${encryptWithAesGcm('Warsaw', dek).raw}, null, ${encryptWithAesGcm('00-542', dek).raw}, ${encryptWithAesGcm('PL', dek).raw}, true, ${now}, ${now})
    `.execute(db)
    await sql`
      insert into catalog_price_kinds (id, organization_id, tenant_id, code, title, display_mode, currency_code, is_promotion, is_active, created_at, updated_at)
      values (${priceKindId}, ${orgId}, ${tenantId}, 'regular', 'Regular', 'excluding-tax', 'USD', false, true, ${now}, ${now})
    `.execute(db)
    await sql`
      insert into catalog_products (id, organization_id, tenant_id, title, sku, default_unit, is_configurable, is_active, created_at, updated_at, deleted_at)
      values (${productId}, ${orgId}, ${tenantId}, 'Encrypted SKU', 'ENC-100', 'pcs', false, true, ${now}, ${now}, null)
    `.execute(db)
    await sql`
      insert into catalog_product_variants (id, product_id, organization_id, tenant_id, name, sku, is_default, is_active, created_at, updated_at, deleted_at)
      values (${variantId}, ${productId}, ${orgId}, ${tenantId}, 'Std', 'ENC-100-STD', true, true, ${now}, ${now}, null)
    `.execute(db)
    await sql`
      insert into catalog_product_variant_prices (
        id, variant_id, product_id, offer_id, price_kind_id, organization_id, tenant_id,
        currency_code, kind, min_quantity, unit_price_net, unit_price_gross,
        channel_id, user_id, user_group_id, customer_id, customer_group_id, created_at, updated_at
      )
      values (${randomUUID()}, ${variantId}, ${productId}, null, ${priceKindId}, ${orgId}, ${tenantId}, 'USD', 'regular', 1, '45.00', '48.15', null, null, null, null, null, ${now}, ${now})
    `.execute(db)

    const linkedDir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-pg-enc-'))
    const standaloneDir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-pg-standalone-'))
    const previousEntityIds = getEntityIds(false)
    registerEntityIds({
      customers: {
        customer_entity: 'customers:customer_entity',
        customer_person_profile: 'customers:customer_person_profile',
        customer_company_profile: 'customers:customer_company_profile',
        customer_address: 'customers:customer_address',
      },
      sales: {
        sales_channel: 'sales:sales_channel',
        sales_order: 'sales:sales_order',
        sales_quote: 'sales:sales_quote',
        sales_document_address: 'sales:sales_document_address',
        sales_note: 'sales:sales_note',
      },
    } as unknown as EntityIds)
    const rootEncryptionService = new TenantDataEncryptionService(orm.em, {
      kms,
      isolatedKeyCache: true,
      defaultEncryptionMaps: [...customerEncryptionMaps, ...salesEncryptionMaps],
    })
    registerTenantEncryptionSubscriber(orm.em, rootEncryptionService)
    const makeEncryptedContainer = async (): Promise<AppContainer> => {
      const containerEm = orm.em.fork()
      const service = new TenantDataEncryptionService(containerEm, {
        kms,
        isolatedKeyCache: true,
        defaultEncryptionMaps: [...customerEncryptionMaps, ...salesEncryptionMaps],
      })
      const container = makeTestCurrencyContainer({ tenantId, organizationId: orgId })
      container.register({
        em: asValue(containerEm),
        tenantEncryptionService: asValue(service),
      })
      return container as unknown as AppContainer
    }

    try {
      const linkedErrors: string[] = []
      const linkedExit = await runPerfSeed(
        [
          '--tenant', tenantId,
          '--org', orgId,
          '--tier', 'XS',
          '--scale', '0.01',
          '--anchor', TEST_ANCHOR,
          '--link-existing',
          '--out-dir', linkedDir,
        ],
        { createContainer: makeEncryptedContainer, writeLine: jest.fn(), writeError: (line) => linkedErrors.push(line) },
      )
      expect(linkedErrors).toEqual([])
      expect(linkedExit).toBe(SEED_PERF_EXIT.ok)

      // Raw DB row must store encrypted ciphertext (not plaintext 'Encrypted Buyer Co')
      const rawOrders = await sql<{ customer_snapshot: unknown }>`
        select customer_snapshot from sales_orders where tenant_id = ${tenantId} and organization_id = ${orgId} limit 1
      `.execute(db)
      expect(typeof rawOrders.rows[0]?.customer_snapshot).toBe('string')
      expect(String(rawOrders.rows[0]?.customer_snapshot)).not.toContain('Encrypted Buyer Co')

      // Standalone run in a separate org (verifies default standalone mode + real Postgres jsonb + encryption)
      const standaloneOrgId = randomUUID()
      const standaloneEm = orm.em.fork()
      const tenant = await standaloneEm.findOneOrFail(Tenant, { id: tenantId })
      standaloneEm.persist(standaloneEm.create(Organization, { id: standaloneOrgId, tenant, name: 'Standalone Org', isActive: true }))
      await standaloneEm.flush()
      await seedEncryptionMaps(tenantId, standaloneOrgId)

      const standaloneErrors: string[] = []
      const standaloneExit = await runPerfSeed(
        [
          '--tenant', tenantId,
          '--org', standaloneOrgId,
          '--tier', 'XS',
          '--scale', '0.01',
          '--anchor', TEST_ANCHOR,
          '--out-dir', standaloneDir,
        ],
        { createContainer: makeEncryptedContainer, writeLine: jest.fn(), writeError: (line) => standaloneErrors.push(line) },
      )
      expect(standaloneErrors).toEqual([])
      expect(standaloneExit).toBe(SEED_PERF_EXIT.ok)
      const standaloneManifest = JSON.parse(await readFile(path.join(standaloneDir, 'manifest.json'), 'utf8'))
      expect(standaloneManifest.linkedReferences).toBeUndefined()
      expect(standaloneManifest.counts.orders).toBe(5)
    } finally {
      registerEntityIds(previousEntityIds ?? ({} as EntityIds))
      await rm(linkedDir, { recursive: true, force: true })
      await rm(standaloneDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('resumes a base-version standalone partial dataset on PostgreSQL and upgrades the checkpoint cleanly', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const tenantId = randomUUID()
    const orgId = randomUUID()
    await seedTenantOrg(tenantId, orgId)

    const dir = await mkdtemp(path.join(os.tmpdir(), 'sales-perf-pg-legacy-resume-'))
    const profile = PERF_PROFILES['perf-v1']
    const scope = { tenantId, organizationId: orgId }
    const makeContainer = async (): Promise<AppContainer> => {
      const container = makeTestCurrencyContainer({ tenantId, organizationId: orgId })
      container.register({ em: asValue(orm.em.fork()) })
      return container as unknown as AppContainer
    }

    try {
      // Simulate a pre-migration standalone run interrupted after inserting orders 0..5
      const setupEm = orm.em.fork()
      const setup = await ensurePerfSetup(setupEm, scope, profile, [], new Date('2026-12-21T12:00:00.000Z'))
      const ctx: GeneratorContext = {
        profile,
        tier: 'XS',
        seed: 42,
        anchor: parseAnchorDate(TEST_ANCHOR),
        scale: 0.02,
        scope,
        orderCount: 10,
        quoteCount: 4,
        refs: setup.refs,
      }
      const firstBatch = buildOrderBatch(ctx, 0, 5)
      const db = setupEm.getKysely<PerfSeedDatabase>()
      await db.transaction().execute(async (trx) => {
        for (const table of ORDER_BATCH_TABLES) {
          await insertModule.insertRows(trx, table, firstBatch.rows[table])
        }
      })

      const partialCounts = {
        ...emptyManifestCounts(),
        channels: setup.refs.channels.length,
        shippingMethods: setup.refs.shippingMethods.length,
        deliveryWindows: setup.refs.deliveryWindows.length,
        paymentMethods: setup.refs.paymentMethods.length,
        taxRates: setup.refs.taxRates.length,
        tags: setup.refs.tags.length,
        ...orderBatchCounts(firstBatch),
      }
      const legacyState = {
        version: 1,
        identity: {
          suite: 'sales',
          profile: 'perf-v1',
          tier: 'XS',
          seed: 42,
          anchor: TEST_ANCHOR,
          scale: 0.02,
          tenantId,
          organizationId: orgId,
          orderCount: 10,
          quoteCount: 4,
        },
        nextOrderIndex: 5,
        nextQuoteIndex: 0,
        counts: partialCounts,
        baseline: emptyManifestCounts(),
        inputsChecksum: computeLegacySalesInputsChecksum({ refs: setup.refs, encryptionEnabled: false }),
        startedAt: `${TEST_ANCHOR}T08:00:00.000Z`,
        updatedAt: `${TEST_ANCHOR}T08:01:00.000Z`,
        insertFinishedAt: null,
      }
      await writeFile(path.join(dir, STATE_FILE_NAME), `${JSON.stringify(legacyState, null, 2)}\n`, 'utf8')

      const errors: string[] = []
      const exit = await runPerfSeed(
        [
          '--tenant', tenantId,
          '--org', orgId,
          '--tier', 'XS',
          '--scale', '0.02',
          '--batch', '5',
          '--resume',
          '--out-dir', dir,
        ],
        {
          createContainer: makeContainer,
          writeLine: jest.fn(),
          writeError: (line) => errors.push(line),
        },
      )
      expect(errors).toEqual([])
      expect(exit).toBe(SEED_PERF_EXIT.ok)

      const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'))
      expect(manifest.counts.orders).toBe(10)
      expect(manifest.counts.quotes).toBe(4)
      expect(manifest.linkedReferences).toBeUndefined()

      const upgradedState = JSON.parse(await readFile(path.join(dir, STATE_FILE_NAME), 'utf8'))
      expect(upgradedState.nextOrderIndex).toBeUndefined()
      expect(upgradedState.progress).toEqual({ orders: 10, quotes: 4 })
      expect(upgradedState.identity.referenceMode).toBe('standalone')

      const verifyEm = orm.em.fork()
      const orders = await verifyEm.find(SalesOrder, { tenantId, organizationId: orgId })
      expect(orders).toHaveLength(10)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
