/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { asClass, asFunction, asValue } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { attachTrustedAuthContext } from '@open-mercato/shared/lib/auth/server'
import { getOrm, registerOrmEntities } from '@open-mercato/shared/lib/db/mikro'
import { registerAppDiRegistrar, registerDiRegistrars } from '@open-mercato/shared/lib/di/container'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ActionLog, CommandRecoveryNamespace } from '@open-mercato/core/modules/audit_logs/data/entities'
import { AuditCommandOperationLedger } from '@open-mercato/core/modules/audit_logs/services/commandOperationLedger'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldEntityConfig,
  CustomFieldValue,
} from '@open-mercato/core/modules/entities/data/entities'
import type { CalculateTaxInput, TaxCalculationResult, TaxCalculationService } from '@open-mercato/core/modules/sales/services/taxCalculationService'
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
} from '../../data/entities'
import '../../commands/prices'
import { POST, PUT } from '../prices/route'
import { POST as postPriceBatch } from '../prices/batch/route'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'catalog_prices_provider_failure_test'
const DATABASE_USER = 'catalog_prices_provider_failure'
const DATABASE_PASSWORD = 'catalog_prices_provider_failure'
const CASE_TIMEOUT_MS = 30_000

const CATALOG_PRICE_ENTITIES = [
  Tenant,
  Organization,
  ActionLog,
  CommandRecoveryNamespace,
  Currency,
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldEntityConfig,
  CustomFieldValue,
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
]

type StoredPriceRow = {
  id: string
  unit_price_net: string | null
  unit_price_gross: string | null
  tax_rate: string | null
  tax_amount: string | null
}

type StoredHistoryRow = {
  id: string
  price_id: string | null
  change_type: string
  unit_price_net: string | null
  unit_price_gross: string | null
  tax_rate: string | null
  tax_amount: string | null
}

describeWithPostgres('Catalog price write routes with failing then recovering tax provider (real PostgreSQL)', () => {
  let postgres: StartedTestContainer | null = null
  let previousDatabaseUrl: string | undefined
  let previousEncryption: string | undefined
  let previousPoolMax: string | undefined
  let previousPoolMin: string | undefined

  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const productId = randomUUID()
  const priceKindId = randomUUID()

  const reportErrorMock = jest.fn()
  const calculateUnitAmountsMock = jest.fn<Promise<TaxCalculationResult>, [CalculateTaxInput]>()
  let taxProviderMode: 'failing' | 'recovered' | 'unregistered' = 'recovered'
  let providerFailure = new Error('[internal] tax provider initialization failed: secret-dsn')

  function configureDi() {
    registerAppDiRegistrar(null)
    registerDiRegistrars([
      (container) => {
        container.register({
          rbacService: asValue({
            loadAcl: async () => ({
              isSuperAdmin: true,
              features: ['catalog.pricing.manage', 'catalog.products.view'],
              organizations: [organizationId],
            }),
            userHasAllFeatures: async () => true,
          }),
          eventBus: asValue({ emitEvent: async () => undefined }),
          cache: asValue(null),
          crudMutationGuardService: asValue(null),
          featureTogglesService: asValue(null),
          actionLogService: asValue(null),
          tenantEncryptionService: asValue(null),
          commandOperationLedger: asClass(AuditCommandOperationLedger).scoped(),
        })
        if (taxProviderMode !== 'unregistered') {
          container.register({
            taxCalculationService: asFunction((): TaxCalculationService => {
              if (taxProviderMode === 'failing') {
                throw providerFailure
              }
              return {
                calculateUnitAmounts: (input) => calculateUnitAmountsMock(input),
              }
            }).scoped(),
          })
        }
      },
    ])
  }

  function authedRequest(method: 'POST' | 'PUT', body: Record<string, unknown>, path = '/api/catalog/prices'): Request {
    const req = new Request(new URL(path, 'http://localhost'), {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: `om_selected_org=${organizationId}`,
      },
      body: JSON.stringify(body),
    })
    return attachTrustedAuthContext(req, {
      auth: {
        sub: userId,
        tenantId,
        orgId: organizationId,
        roles: ['superadmin'],
        isSuperAdmin: true,
      },
    })
  }

  async function readStoredPrice(id: string): Promise<StoredPriceRow | null> {
    const orm = await getOrm()
    const rows = await orm.em.fork().execute<StoredPriceRow[]>(
      `select id, unit_price_net, unit_price_gross, tax_rate, tax_amount
       from catalog_product_variant_prices
       where id = ? and tenant_id = ? and organization_id = ?`,
      [id, tenantId, organizationId],
    )
    return rows[0] ?? null
  }

  async function readAllPrices(): Promise<StoredPriceRow[]> {
    const orm = await getOrm()
    return orm.em.fork().execute<StoredPriceRow[]>(
      `select id, unit_price_net, unit_price_gross, tax_rate, tax_amount
       from catalog_product_variant_prices
       where tenant_id = ? and organization_id = ?
       order by created_at asc, id asc`,
      [tenantId, organizationId],
    )
  }

  async function readHistoryEntries(priceId?: string): Promise<StoredHistoryRow[]> {
    const orm = await getOrm()
    if (priceId) {
      return orm.em.fork().execute<StoredHistoryRow[]>(
        `select id, price_id, change_type, unit_price_net, unit_price_gross, tax_rate, tax_amount
         from catalog_price_history_entries
         where price_id = ? and tenant_id = ? and organization_id = ?
         order by recorded_at asc, id asc`,
        [priceId, tenantId, organizationId],
      )
    }
    return orm.em.fork().execute<StoredHistoryRow[]>(
      `select id, price_id, change_type, unit_price_net, unit_price_gross, tax_rate, tax_amount
       from catalog_price_history_entries
       where tenant_id = ? and organization_id = ?
       order by recorded_at asc, id asc`,
      [tenantId, organizationId],
    )
  }

  beforeAll(async () => {
    previousDatabaseUrl = process.env.DATABASE_URL
    previousEncryption = process.env.TENANT_DATA_ENCRYPTION
    previousPoolMax = process.env.DB_POOL_MAX
    previousPoolMin = process.env.DB_POOL_MIN
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    process.env.DB_POOL_MAX = '1'
    process.env.DB_POOL_MIN = '0'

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
    registerOrmEntities(CATALOG_PRICE_ENTITIES)
    const orm = await getOrm()
    await orm.schema.create()

    const em = orm.em.fork()
    const now = new Date()
    const tenant = em.create(Tenant, { id: tenantId, name: 'Pricing Integration Tenant', isActive: true, createdAt: now, updatedAt: now })
    em.create(Organization, {
      id: organizationId,
      tenant,
      name: 'Pricing Integration Org',
      isActive: true,
      logoPreserveAspectRatio: true,
      depth: 0,
      ancestorIds: [],
      childIds: [],
      descendantIds: [],
      createdAt: now,
      updatedAt: now,
    })
    em.create(CatalogProduct, {
      id: productId,
      tenantId,
      organizationId,
      title: 'Integration Widget',
      productType: 'simple',
      isConfigurable: false,
      isActive: true,
    })
    em.create(CatalogPriceKind, {
      id: priceKindId,
      tenantId,
      code: 'regular',
      title: 'Regular',
      displayMode: 'excluding-tax',
      currencyCode: 'EUR',
      isPromotion: false,
      isActive: true,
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
      if (previousPoolMax === undefined) delete process.env.DB_POOL_MAX
      else process.env.DB_POOL_MAX = previousPoolMax
      if (previousPoolMin === undefined) delete process.env.DB_POOL_MIN
      else process.env.DB_POOL_MIN = previousPoolMin
      await postgres?.stop()
    }
  }, 30_000)

  beforeEach(() => {
    reportErrorMock.mockReset()
    calculateUnitAmountsMock.mockReset()
    taxProviderMode = 'recovered'
    providerFailure = new Error('[internal] tax provider initialization failed: secret-dsn')
    configureDi()
  })

  it(
    'PUT /api/catalog/prices returns sanitized 500 with unchanged price and history while tax provider fails, then applies registered provider on recovery',
    async () => {
      // Seed an existing price via the real POST route with a known initial provider result.
      calculateUnitAmountsMock.mockResolvedValueOnce({
        netAmount: 100,
        grossAmount: 123,
        taxAmount: 23,
        taxRate: 23,
      })
      const createRes = await POST(
        authedRequest('POST', {
          productId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceNet: 100,
          taxRate: 23,
        }),
      )
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { id: string }
      expect(created.id).toBeTruthy()

      const initialPrice = await readStoredPrice(created.id)
      expect(initialPrice).toMatchObject({
        id: created.id,
        unit_price_net: '100',
        unit_price_gross: '123',
        tax_rate: '23.0000',
        tax_amount: '23',
      })
      const initialHistory = await readHistoryEntries(created.id)
      expect(initialHistory).toHaveLength(1)
      expect(initialHistory[0]).toMatchObject({
        change_type: 'create',
        unit_price_net: '100',
        unit_price_gross: '123',
      })

      // Attempt 1: registered taxCalculationService factory throws on initialization.
      taxProviderMode = 'failing'
      reportErrorMock.mockReset()
      const failedRes = await PUT(
        authedRequest('PUT', {
          id: created.id,
          unitPriceNet: 200,
        }),
      )
      const failedBody = (await failedRes.json()) as Record<string, unknown>
      expect({ status: failedRes.status, body: failedBody }).toMatchObject({
        status: 500,
        body: {
          error: 'Internal server error',
          code: 'INTERNAL_ERROR',
        },
      })
      expect(JSON.stringify(failedBody)).not.toContain('secret-dsn')
      expect(JSON.stringify(failedBody)).not.toContain('[internal]')
      expect(reportErrorMock).toHaveBeenCalledWith(
        providerFailure,
        expect.objectContaining({ module: 'crud' }),
      )

      // Persisted price amounts and history must be completely unchanged.
      expect(await readStoredPrice(created.id)).toEqual(initialPrice)
      expect(await readHistoryEntries(created.id)).toEqual(initialHistory)

      // Attempt 2: taxCalculationService recovers with a custom calculation distinct from local 23% math.
      taxProviderMode = 'recovered'
      calculateUnitAmountsMock.mockResolvedValueOnce({
        netAmount: 200,
        grossAmount: 220,
        taxAmount: 20,
        taxRate: 10,
      })
      const recoveredRes = await PUT(
        authedRequest('PUT', {
          id: created.id,
          unitPriceNet: 200,
        }),
      )
      expect(recoveredRes.status).toBe(200)
      expect(await recoveredRes.json()).toEqual({ ok: true })
      expect(calculateUnitAmountsMock).toHaveBeenCalledTimes(2)

      // Persisted price and appended history reflect the recovered registered provider.
      expect(await readStoredPrice(created.id)).toMatchObject({
        id: created.id,
        unit_price_net: '200',
        unit_price_gross: '220',
        tax_rate: '10.0000',
        tax_amount: '20',
      })
      const historyAfterRecovery = await readHistoryEntries(created.id)
      expect(historyAfterRecovery).toHaveLength(2)
      expect(historyAfterRecovery[0]).toEqual(initialHistory[0])
      expect(historyAfterRecovery[1]).toMatchObject({
        price_id: created.id,
        change_type: 'update',
        unit_price_net: '200',
        unit_price_gross: '220',
        tax_rate: '10.0000',
        tax_amount: '20',
      })
    },
    CASE_TIMEOUT_MS,
  )

  it(
    'POST /api/catalog/prices persists neither price nor history while tax provider fails, then creates with registered provider on recovery',
    async () => {
      const pricesBefore = await readAllPrices()
      const historyBefore = await readHistoryEntries()

      taxProviderMode = 'failing'
      const failedRes = await POST(
        authedRequest('POST', {
          productId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceNet: 150,
          taxRate: 23,
        }),
      )
      expect(failedRes.status).toBe(500)
      const failedBody = (await failedRes.json()) as Record<string, unknown>
      expect(failedBody).toMatchObject({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      })
      expect(JSON.stringify(failedBody)).not.toContain('secret-dsn')
      expect(reportErrorMock).toHaveBeenCalledWith(
        providerFailure,
        expect.objectContaining({ module: 'crud' }),
      )
      expect(await readAllPrices()).toEqual(pricesBefore)
      expect(await readHistoryEntries()).toEqual(historyBefore)

      taxProviderMode = 'recovered'
      calculateUnitAmountsMock.mockResolvedValueOnce({
        netAmount: 150,
        grossAmount: 165,
        taxAmount: 15,
        taxRate: 10,
      })
      const recoveredRes = await POST(
        authedRequest('POST', {
          productId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceNet: 150,
          taxRate: 23,
        }),
      )
      expect(recoveredRes.status).toBe(201)
      const created = (await recoveredRes.json()) as { id: string }
      expect(calculateUnitAmountsMock).toHaveBeenCalledTimes(1)
      expect(await readStoredPrice(created.id)).toMatchObject({
        id: created.id,
        unit_price_net: '150',
        unit_price_gross: '165',
        tax_rate: '10.0000',
        tax_amount: '15',
      })
      const historyForCreated = await readHistoryEntries(created.id)
      expect(historyForCreated).toHaveLength(1)
      expect(historyForCreated[0]).toMatchObject({
        price_id: created.id,
        change_type: 'create',
        unit_price_net: '150',
        unit_price_gross: '165',
        tax_rate: '10.0000',
        tax_amount: '15',
      })
    },
    CASE_TIMEOUT_MS,
  )

  it(
    'supports standalone Catalog without Sales registered: calculates numeric tax rates locally and returns 400 for a taxRateId without persisting',
    async () => {
      taxProviderMode = 'unregistered'
      configureDi()

      const numericRes = await POST(
        authedRequest('POST', {
          productId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceNet: 100,
          taxRate: 23,
        }),
      )
      expect(numericRes.status).toBe(201)
      const created = (await numericRes.json()) as { id: string }
      expect(await readStoredPrice(created.id)).toMatchObject({
        unit_price_net: '100',
        unit_price_gross: '123',
        tax_rate: '23.0000',
        tax_amount: '23',
      })

      const pricesBeforeTaxClass = await readAllPrices()
      const historyBeforeTaxClass = await readHistoryEntries()

      const taxClassRes = await POST(
        authedRequest('POST', {
          productId,
          priceKindId,
          currencyCode: 'EUR',
          unitPriceNet: 100,
          taxRateId: randomUUID(),
        }),
      )
      expect(taxClassRes.status).toBe(400)
      expect(await readAllPrices()).toEqual(pricesBeforeTaxClass)
      expect(await readHistoryEntries()).toEqual(historyBeforeTaxClass)
    },
    CASE_TIMEOUT_MS,
  )

  function postBatch(upserts: Record<string, unknown>[]) {
    const auth = { sub: userId, tenantId, orgId: organizationId, roles: ['superadmin'], isSuperAdmin: true }
    return postPriceBatch(authedRequest('POST', { upserts }, '/api/catalog/prices/batch'), { auth })
  }

  it('allows only one concurrent batch update for the same price version', async () => {
    taxProviderMode = 'unregistered'
    configureDi()
    const seeded = await postBatch([{
      productId, priceKindId, currencyCode: 'EUR', taxRate: 0, unitPriceNet: 50,
      startsAt: '2026-01-06T00:00:00.000Z',
    }])
    const { results: [created] } = await seeded.json()
    expect(created).toMatchObject({ ok: true, id: expect.any(String), updatedAt: expect.any(String) })

    const attempts = await Promise.all([61, 62].map(async (unitPriceNet) => {
      const response = await postBatch([{ id: created.id, expectedUpdatedAt: created.updatedAt, unitPriceNet }])
      expect(response.status).toBe(200)
      const { results: [result] } = await response.json()
      return { result, unitPriceNet }
    }))

    const winner = attempts.find(({ result }) => result.ok)
    const loser = attempts.find(({ result }) => !result.ok)
    expect(winner?.result).toMatchObject({ ok: true, id: created.id, updatedAt: expect.any(String) })
    expect(loser?.result).toMatchObject({
      ok: false, status: 409, code: 'optimistic_lock_conflict',
      expectedUpdatedAt: created.updatedAt, currentUpdatedAt: winner?.result.updatedAt,
    })
    expect(await readStoredPrice(created.id)).toMatchObject({ unit_price_net: String(winner?.unitPriceNet) })
    expect(await readHistoryEntries(created.id)).toHaveLength(2)
  }, CASE_TIMEOUT_MS)

  it('rolls back a batch price and its version if history fails, then saves the next row', async () => {
    taxProviderMode = 'unregistered'
    configureDi()
    const input = { productId, priceKindId, currencyCode: 'EUR', taxRate: 0 }
    const seeded = await postBatch([{ ...input, unitPriceNet: 50, startsAt: '2026-01-04T00:00:00.000Z' }])
    expect(seeded.status).toBe(200)
    const { results: [created] } = await seeded.json()
    expect(created).toMatchObject({ ok: true, id: expect.any(String), updatedAt: expect.any(String) })
    const before = await readStoredPrice(created.id)
    const historyBefore = await readHistoryEntries(created.id)
    expect(historyBefore).toHaveLength(1)

    const orm = await getOrm()
    await orm.em.fork().execute(
      'alter table catalog_price_history_entries add constraint batch_test_price_history_failure check (unit_price_net <> 901)',
    )
    try {
      const response = await postBatch([
        { id: created.id, expectedUpdatedAt: created.updatedAt, unitPriceNet: 901 },
        { ...input, unitPriceNet: 70, startsAt: '2026-01-05T00:00:00.000Z' },
      ])
      expect(response.status).toBe(200)
      const { results: [failed, saved] } = await response.json()
      expect(failed).toMatchObject({ ok: false, status: 500 })
      expect(saved).toMatchObject({ ok: true })
      expect(await readStoredPrice(created.id)).toEqual(before)
      expect(await readHistoryEntries(created.id)).toEqual(historyBefore)
      expect(await readStoredPrice(saved.id)).toMatchObject({ unit_price_net: '70' })

      const retry = await postBatch([{ id: created.id, expectedUpdatedAt: created.updatedAt, unitPriceNet: 80 }])
      const { results: [retried] } = await retry.json()
      expect(retried).toMatchObject({ ok: true, updatedAt: expect.any(String) })
      expect(retried.updatedAt).not.toBe(created.updatedAt)
      expect(await readStoredPrice(created.id)).toMatchObject({ unit_price_net: '80' })
    } finally {
      await orm.em.fork().execute(
        'alter table catalog_price_history_entries drop constraint batch_test_price_history_failure',
      )
    }
  }, CASE_TIMEOUT_MS)
})
