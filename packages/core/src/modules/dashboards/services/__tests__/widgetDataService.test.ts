/**
 * @jest-environment node
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  WidgetDataService,
  WidgetDataScanLimitError,
  WidgetDataEncryptionUnavailableError,
  WidgetDataValidationError,
  type WidgetDataRequest,
} from '../widgetDataService'
import { createAnalyticsRegistry, type AnalyticsRegistry } from '../analyticsRegistry'
import type { BaseCurrencyResolver, BaseCurrencyResolution } from '../../lib/optionalBaseCurrency'
import { analyticsConfig as salesAnalyticsConfig } from '../../../sales/analytics'
import { analyticsConfig as customersAnalyticsConfig } from '../../../customers/analytics'
import { buildAggregationQuery } from '../../lib/aggregations'
import { noteRoutedRead, registerReadReplicaRouter, withReadReplica } from '@open-mercato/shared/lib/db/read-routing'

jest.mock('../../lib/aggregations', () => ({
  ...jest.requireActual('../../lib/aggregations'),
  buildAggregationQuery: jest.fn(() => ({ sql: 'SELECT 1', params: [] })),
}))

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/customFieldValues'),
  resolveTenantEncryptionService: jest.fn(() => null),
}))

type ExecuteResult = Array<Record<string, unknown>>

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function createRegistry(): AnalyticsRegistry {
  return {
    getAllEntityConfigs: () => [],
    getEntityConfig: () => null,
    isValidEntityType: () => true,
    getEntityTypeConfig: () => null,
    getFieldMapping: () => ({ dbColumn: 'total', type: 'number' }),
    getRequiredFeatures: () => null,
    getLabelResolverConfig: () => null,
    getAllFieldMappings: () => null,
  }
}

/**
 * Registry for an entity that declares a per-row currency column, so the record-level
 * uniformity guard (#4676) is actually built instead of skipped.
 */
function createCurrencyAwareRegistry(currencyField: string | null = 'currencyCode'): AnalyticsRegistry {
  return {
    ...createRegistry(),
    getEntityTypeConfig: () => ({
      tableName: 'sales_orders',
      dateField: 'placed_at',
      defaultScopeFields: ['tenant_id', 'organization_id'],
      currencyField: currencyField ?? undefined,
    }),
    getFieldMapping: (_entityId: string, field: string) => {
      if (field === 'currencyCode') return { dbColumn: 'currency_code', type: 'text' as const }
      if (field === 'placedAt') return { dbColumn: 'placed_at', type: 'timestamp' as const }
      return { dbColumn: 'total', type: 'numeric' as const }
    },
  }
}

function isRowCurrencyQuery(sql: string): boolean {
  return sql.includes('SELECT DISTINCT UPPER(NULLIF(BTRIM(currency_code)')
}

function countAggregationCalls(execute: jest.Mock): number {
  return execute.mock.calls.filter(([sql]: [string]) => !isRowCurrencyQuery(sql)).length
}

function createBaseCurrencyResolver(
  result: BaseCurrencyResolution = { status: 'resolved', code: 'PLN' },
): BaseCurrencyResolver & { resolveBaseCurrency: jest.Mock } {
  return {
    resolveBaseCurrency: jest.fn(async () => result),
  }
}

function createService(
  execute: (sql: string, params: unknown[]) => Promise<ExecuteResult>,
  scope: { tenantId: string; organizationIds?: string[] } = { tenantId: 'tenant-1' },
  registry: AnalyticsRegistry = createRegistry(),
  baseCurrencyResolver?: BaseCurrencyResolver,
) {
  const em = {
    getConnection: () => ({ execute }),
  } as unknown as EntityManager
  return new WidgetDataService({
    em,
    scope,
    registry,
    baseCurrencyResolver,
  })
}

const comparisonRequest: WidgetDataRequest = {
  entityType: 'sales:orders',
  metric: { field: 'total', aggregate: 'sum' },
  dateRange: { field: 'created_at', preset: 'this_month' },
  comparison: { type: 'previous_period' },
}

describe('WidgetDataService comparison fetching', () => {
  test('runs the primary and comparison queries in parallel', async () => {
    const deferreds = [createDeferred<ExecuteResult>(), createDeferred<ExecuteResult>()]
    let started = 0
    const execute = jest.fn(async () => {
      const deferred = deferreds[started]
      started += 1
      return deferred.promise
    })

    const service = createService(execute)
    const pending = service.fetchWidgetData(comparisonRequest)

    await Promise.resolve()
    await Promise.resolve()

    expect(countAggregationCalls(execute)).toBe(2)

    deferreds[0].resolve([{ value: 200 }])
    deferreds[1].resolve([{ value: 100 }])

    const response = await pending
    expect(response.value).toBe(200)
    expect(response.comparison).toEqual({
      value: 100,
      change: 100,
      direction: 'up',
    })
  })

  test('preserves the comparison response shape and math', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => {
      return countAggregationCalls(execute) === 1 ? [{ value: 80 }] : [{ value: 100 }]
    })

    const service = createService(execute)
    const response = await service.fetchWidgetData(comparisonRequest)

    expect(countAggregationCalls(execute)).toBe(2)
    expect(response.value).toBe(80)
    expect(response.data).toEqual([])
    expect(response.metadata.recordCount).toBe(1)
    expect(response.comparison).toEqual({
      value: 100,
      change: -20,
      direction: 'down',
    })
  })

  test('runs a single query and omits comparison when none is requested', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [{ value: 42 }])
    const service = createService(execute)

    const response = await service.fetchWidgetData({
      entityType: 'sales:orders',
      metric: { field: 'total', aggregate: 'sum' },
      dateRange: { field: 'created_at', preset: 'this_month' },
    })

    expect(countAggregationCalls(execute)).toBe(1)
    expect(response.value).toBe(42)
    expect(response.comparison).toBeUndefined()
  })
})

describe('WidgetDataService encrypted group guard', () => {
  test('rejects grouping by an encrypted field before running any query', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [{ value: 1 }])
    const em = { getConnection: () => ({ execute }) } as unknown as EntityManager
    const registry = {
      ...createRegistry(),
      getFieldMapping: (_entityType: string, field: string) =>
        field === 'displayName'
          ? { dbColumn: 'display_name', type: 'text', encrypted: true }
          : { dbColumn: 'id', type: 'uuid' },
    } as unknown as AnalyticsRegistry
    const service = new WidgetDataService({ em, scope: { tenantId: 'tenant-1' }, registry })

    await expect(
      service.fetchWidgetData({
        entityType: 'customers:entities',
        metric: { field: 'id', aggregate: 'count' },
        groupBy: { field: 'displayName', resolveLabels: true },
      }),
    ).rejects.toThrow(/encrypted/i)
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('WidgetDataService base currency resolution', () => {
  const request: WidgetDataRequest = {
    entityType: 'sales:orders',
    metric: { field: 'total', aggregate: 'sum' },
    dateRange: { field: 'created_at', preset: 'this_month' },
  }

  const execute = jest.fn(async (): Promise<ExecuteResult> => [{ value: 10 }])

  test('reports the code resolved by the currencies-owned service', async () => {
    const resolver = createBaseCurrencyResolver()
    const service = createService(
      execute,
      { tenantId: 'tenant-1', organizationIds: ['org-1'] },
      createRegistry(),
      resolver,
    )

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBe('PLN')
    expect(resolver.resolveBaseCurrency).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationIds: ['org-1'],
    })
  })

  test.each<BaseCurrencyResolution>([
    { status: 'missing' },
    { status: 'ambiguous' },
    { status: 'unavailable' },
  ])('leaves the amount unlabelled for a $status resolution', async (result) => {
    const service = createService(
      execute,
      { tenantId: 'tenant-1', organizationIds: ['org-1'] },
      createRegistry(),
      createBaseCurrencyResolver(result),
    )

    await expect(service.fetchWidgetData(request)).resolves.toMatchObject({
      metadata: { currency: null },
    })
  })

  test('leaves an unbounded organization scope unlabelled without calling the resolver', async () => {
    const resolver = createBaseCurrencyResolver()
    const service = createService(execute, { tenantId: 'tenant-1' }, createRegistry(), resolver)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBeNull()
    expect(resolver.resolveBaseCurrency).not.toHaveBeenCalled()
  })

  test('degrades to null when the currencies module is disabled', async () => {
    const service = createService(execute, {
      tenantId: 'tenant-1',
      organizationIds: ['org-1'],
    })

    const response = await service.fetchWidgetData(request)

    expect(response.value).toBe(10)
    expect(response.metadata.currency).toBeNull()
  })

  test('resolves the base currency once per service instance', async () => {
    const resolver = createBaseCurrencyResolver()
    const service = createService(
      execute,
      { tenantId: 'tenant-1', organizationIds: ['org-1'] },
      createRegistry(),
      resolver,
    )

    await service.fetchWidgetData(request)
    await service.fetchWidgetData({ ...request, metric: { field: 'total', aggregate: 'avg' } })

    expect(resolver.resolveBaseCurrency).toHaveBeenCalledTimes(1)
  })
})

describe('WidgetDataService record-level currency uniformity (#4676)', () => {
  const scope = { tenantId: 'tenant-1', organizationIds: ['org-1'] }

  const request: WidgetDataRequest = {
    entityType: 'sales:orders',
    metric: { field: 'total', aggregate: 'sum' },
    dateRange: { field: 'placedAt', preset: 'this_month' },
  }

  function createExecute(rowCurrencyRows: ExecuteResult) {
    return jest.fn(async (sql: string): Promise<ExecuteResult> => {
      if (isRowCurrencyQuery(sql)) return rowCurrencyRows
      return [{ value: 1000 }]
    })
  }

  const basePln = createBaseCurrencyResolver()

  test('keeps the base currency when every aggregated row carries it', async () => {
    const execute = createExecute([{ code: 'PLN' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBe('PLN')
  })

  test('does not label a total whose rows span several currencies', async () => {
    const execute = createExecute([{ code: 'PLN' }, { code: 'EUR' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.value).toBe(1000)
    expect(response.metadata.currency).toBeNull()
  })

  test('does not label a total whose only row currency differs from the base currency', async () => {
    const execute = createExecute([{ code: 'EUR' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBeNull()
  })

  test('does not label a total whose rows have no recorded currency', async () => {
    const execute = createExecute([{ code: null }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBeNull()
  })

  test('does not label a total when an unset currency sits alongside the base one', async () => {
    const execute = createExecute([{ code: null }, { code: '' }, { code: 'PLN' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBeNull()
  })

  test('drops the label when an unset currency sits alongside a foreign one', async () => {
    const execute = createExecute([{ code: null }, { code: 'PLN' }, { code: 'EUR' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBeNull()
  })

  test('keeps the base currency when the range aggregates no rows at all', async () => {
    const execute = createExecute([])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBe('PLN')
  })

  test('scopes the row-currency lookup to the same tenant, organizations and date range', async () => {
    const execute = createExecute([{ code: 'PLN' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    await service.fetchWidgetData(request)

    const call = execute.mock.calls.find(([sql]: [string]) => isRowCurrencyQuery(sql))
    expect(call?.[0]).toContain('FROM "sales_orders"')
    expect(call?.[0]).toContain('deleted_at IS NULL')
    expect(call?.[0]).toContain('placed_at >= ?')
    expect(call?.[0]).toContain("UPPER(NULLIF(BTRIM(currency_code), ''))")
    expect(call?.[0]).toContain('LIMIT 2')
    expect(call?.[1]?.[0]).toBe('tenant-1')
    expect(call?.[1]?.[1]).toBe('{org-1}')
  })

  test('checks the comparison range as well, so a mixed comparison period is not labelled', async () => {
    let rowCurrencyCalls = 0
    const execute = jest.fn(async (sql: string): Promise<ExecuteResult> => {
      if (isRowCurrencyQuery(sql)) {
        rowCurrencyCalls += 1
        return rowCurrencyCalls === 1 ? [{ code: 'PLN' }] : [{ code: 'PLN' }, { code: 'EUR' }]
      }
      return [{ value: 1000 }]
    })
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData({
      ...request,
      comparison: { type: 'previous_period' },
    })

    expect(rowCurrencyCalls).toBe(2)
    expect(response.metadata.currency).toBeNull()
  })

  test('drops the label when the row-currency lookup fails', async () => {
    const execute = jest.fn(async (sql: string): Promise<ExecuteResult> => {
      if (isRowCurrencyQuery(sql)) throw new Error('column "currency_code" does not exist')
      return [{ value: 1000 }]
    })
    const service = createService(execute, scope, createCurrencyAwareRegistry(), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.value).toBe(1000)
    expect(response.metadata.currency).toBeNull()
  })

  test('keeps the base currency for an entity that declares no per-row currency column', async () => {
    const execute = createExecute([{ code: 'EUR' }])
    const service = createService(execute, scope, createCurrencyAwareRegistry(null), basePln)

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBe('PLN')
    expect(execute.mock.calls.some(([sql]: [string]) => isRowCurrencyQuery(sql))).toBe(false)
  })

  test('does not query row currencies when no base currency resolved in the first place', async () => {
    const execute = createExecute([{ code: 'PLN' }])
    const service = createService(
      execute,
      scope,
      createCurrencyAwareRegistry(),
      createBaseCurrencyResolver({ status: 'missing' }),
    )

    const response = await service.fetchWidgetData(request)

    expect(response.metadata.currency).toBeNull()
    expect(execute.mock.calls.some(([sql]: [string]) => isRowCurrencyQuery(sql))).toBe(false)
  })
})

// Regression coverage for #4622: grouping by a column that is encrypted at rest must never bucket
// or render ciphertext.
describe('WidgetDataService encrypted group sources', () => {
  const salesRegistry = createAnalyticsRegistry([salesAnalyticsConfig])
  const dek = generateDek()
  const otherDek = generateDek()

  const regionRequest: WidgetDataRequest = {
    entityType: 'sales:orders',
    metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
    groupBy: { field: 'shippingAddressSnapshot.region', limit: 5 },
  }

  const encryptSnapshot = (snapshot: Record<string, unknown>, key = dek): string =>
    encryptWithAesGcm(JSON.stringify(snapshot), key).value as string

  function createEncryptedService(
    execute: (sql: string, params: unknown[]) => Promise<ExecuteResult>,
    encryptedFields: string[] | (() => Promise<string[]>) = ['shipping_address_snapshot'],
    tenantDek: string | readonly string[] | null = dek,
    options: { isEnabled?: boolean; emptyOrmMetadata?: boolean } = {},
  ) {
    const readKeys = typeof tenantDek === 'string' ? [tenantDek] : tenantDek ?? []
    ;(resolveTenantEncryptionService as jest.Mock).mockReturnValue({
      isEnabled: () => options.isEnabled ?? true,
      getEncryptedFieldNames: jest.fn(async () =>
        typeof encryptedFields === 'function' ? encryptedFields() : encryptedFields,
      ),
      getReadDeks: jest.fn(async () => readKeys.map((key) => ({ key }))),
    })

    const em = {
      getConnection: () => ({ execute }),
      getMetadata: () => ({
        getAll: () =>
          options.emptyOrmMetadata ? [] : [{ className: 'SalesOrder', tableName: 'sales_orders', properties: {} }],
      }),
    } as unknown as EntityManager

    return new WidgetDataService({ em, scope: { tenantId: 'tenant-1' }, registry: salesRegistry })
  }

  beforeAll(() => {
    registerEntityIds({ sales: { sales_order: 'sales:sales_order' } })
  })

  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveTenantEncryptionService as jest.Mock).mockReturnValue(null)
    ;(buildAggregationQuery as jest.Mock).mockReturnValue({ sql: 'SELECT 1', params: [] })
  })

  test('groups by the decrypted region instead of the ciphertext', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Mazowieckie', city: 'Warszawa' }), metric_value: '100.5' },
      { group_source: encryptSnapshot({ region: 'Mazowieckie', city: 'Płock' }), metric_value: '200' },
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '50' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData(regionRequest)

    expect(response.data).toEqual([
      { groupKey: 'Mazowieckie', value: 300.5 },
      { groupKey: 'Pomorskie', value: 50 },
    ])
    expect(response.value).toBe(350.5)
    expect(JSON.stringify(response)).not.toContain(':v1')
  })

  test('decrypts v2 AAD-bound group values into separate buckets with unchanged totals', async () => {
    const { buildEncryptionAad } = await import('@open-mercato/shared/lib/encryption/aes')
    const aad = buildEncryptionAad({
      keyId: 'tenant-1',
      entityId: 'sales:sales_order',
      field: 'shipping_address_snapshot',
    })
    const v2Mazowieckie = encryptWithAesGcm(JSON.stringify({ region: 'Mazowieckie' }), dek, { aad }).value
    const v2Pomorskie = encryptWithAesGcm(JSON.stringify({ region: 'Pomorskie' }), dek, { aad }).value
    expect(v2Mazowieckie.endsWith(':v2')).toBe(true)

    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: v2Mazowieckie, metric_value: '125' },
      { group_source: v2Pomorskie, metric_value: '75.5' },
      { group_source: v2Mazowieckie, metric_value: '25' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData(regionRequest)

    expect(response.data).toEqual([
      { groupKey: 'Mazowieckie', value: 150 },
      { groupKey: 'Pomorskie', value: 75.5 },
    ])
    expect(response.value).toBe(225.5)
    expect(JSON.stringify(response)).not.toContain(':v2')
  })

  test('groups rows that only the second read key opens together with rows the first key opens', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Mazowieckie' }, otherDek), metric_value: '100.5' },
      { group_source: encryptSnapshot({ region: 'Mazowieckie' }), metric_value: '200' },
      { group_source: encryptSnapshot({ region: 'Pomorskie' }, otherDek), metric_value: '50' },
    ])

    const service = createEncryptedService(execute, ['shipping_address_snapshot'], [dek, otherDek])
    const response = await service.fetchWidgetData(regionRequest)

    expect(response.data).toEqual([
      { groupKey: 'Mazowieckie', value: 300.5 },
      { groupKey: 'Pomorskie', value: 50 },
    ])
    expect(JSON.stringify(response)).not.toContain(':v1')
  })

  test('scans rows instead of grouping in SQL', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [])
    const service = createEncryptedService(execute)

    await service.fetchWidgetData(regionRequest)

    expect(buildAggregationQuery).not.toHaveBeenCalled()
    const [sql] = execute.mock.calls[0]
    expect(sql).toContain('shipping_address_snapshot AS group_source')
    expect(sql).not.toContain('GROUP BY')
  })

  test('matches a camelCase encryption map entry against the analytics column', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '10' },
    ])
    const service = createEncryptedService(execute, ['shippingAddressSnapshot'])

    const response = await service.fetchWidgetData(regionRequest)

    expect(response.data).toEqual([{ groupKey: 'Pomorskie', value: 10 }])
  })

  test('keeps the SQL aggregation path when the group column is not encrypted', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [{ group_key: 'paid', value: 10 }])
    const service = createEncryptedService(execute, ['internal_notes'])

    const response = await service.fetchWidgetData({
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      groupBy: { field: 'status' },
    })

    expect(buildAggregationQuery).toHaveBeenCalled()
    expect(response.data).toEqual([{ groupKey: 'paid', value: 10 }])
  })

  test('buckets rows it cannot decrypt as unknown rather than leaking ciphertext', async () => {
    const foreignCiphertext = encryptSnapshot({ region: 'Śląskie' }, otherDek)
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: foreignCiphertext, metric_value: '75' },
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '25' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData({
      ...regionRequest,
      groupBy: { field: 'shippingAddressSnapshot.region', limit: 5, resolveLabels: true },
    })

    expect(response.data).toEqual([
      { groupKey: null, value: 75, groupLabel: undefined },
      { groupKey: 'Pomorskie', value: 25, groupLabel: 'Pomorskie' },
    ])
    expect(JSON.stringify(response)).not.toContain(foreignCiphertext)
  })

  test('handles plaintext rows written before encryption was enabled', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: { region: 'Pomorskie' }, metric_value: '10' },
      { group_source: null, metric_value: '5' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData(regionRequest)

    expect(response.data).toEqual([
      { groupKey: 'Pomorskie', value: 10 },
      { groupKey: null, value: 5 },
    ])
  })

  test('counts rows rather than numeric values for the count aggregate', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: 'e2ba0f2e-1f0f-4e0e-9f0f-1f0f4e0e9f0f' },
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '9f0f4e0e-1f0f-4e0e-9f0f-1f0f4e0e9f0f' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData({
      ...regionRequest,
      metric: { field: 'id', aggregate: 'count' },
    })

    expect(response.data).toEqual([{ groupKey: 'Pomorskie', value: 2 }])
  })

  test('fails loudly instead of charting a truncated scan', async () => {
    const ciphertext = encryptSnapshot({ region: 'Pomorskie' })
    const rows = Array.from({ length: 20_001 }, () => ({ group_source: ciphertext, metric_value: '1' }))
    const execute = jest.fn(async (): Promise<ExecuteResult> => rows)

    const service = createEncryptedService(execute)

    await expect(service.fetchWidgetData(regionRequest)).rejects.toBeInstanceOf(WidgetDataScanLimitError)
  })

  test('detects the encrypted column when the request EntityManager reports no ORM metadata', async () => {
    // A forked request EM regularly returns an empty metadata registry; keying the encryption
    // lookup off it alone sent every production request back to the ciphertext SQL path (#4622).
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '10' },
    ])
    const service = createEncryptedService(execute, ['shipping_address_snapshot'], dek, {
      emptyOrmMetadata: true,
    })

    const response = await service.fetchWidgetData(regionRequest)

    expect(buildAggregationQuery).not.toHaveBeenCalled()
    expect(response.data).toEqual([{ groupKey: 'Pomorskie', value: 10 }])
  })

  test('refuses the SQL fallback when the KMS is unhealthy', async () => {
    const ciphertext = encryptSnapshot({ region: 'Pomorskie' })
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: ciphertext, metric_value: '25' },
    ])

    // An unhealthy KMS makes `isEnabled()` false and leaves no tenant DEK, but the encryption map
    // still proves the column holds ciphertext.
    const service = createEncryptedService(execute, ['shipping_address_snapshot'], null, { isEnabled: false })

    await expect(service.fetchWidgetData(regionRequest)).rejects.toBeInstanceOf(
      WidgetDataEncryptionUnavailableError,
    )
    expect(buildAggregationQuery).not.toHaveBeenCalled()
    const [sql] = execute.mock.calls[0]
    expect(sql).not.toContain('GROUP BY')
  })

  test('refuses the SQL fallback when the encryption map lookup fails', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [])
    const service = createEncryptedService(execute, async () => {
      throw new Error('encryption_maps unavailable')
    })

    await expect(service.fetchWidgetData(regionRequest)).rejects.toBeInstanceOf(
      WidgetDataEncryptionUnavailableError,
    )
    expect(buildAggregationQuery).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  test('sums fractional money exactly instead of in binary floating point', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '0.1' },
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '0.2' },
      { group_source: encryptSnapshot({ region: 'Mazowieckie' }), metric_value: '1234567890.12' },
      { group_source: encryptSnapshot({ region: 'Mazowieckie' }), metric_value: '0.03' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData(regionRequest)

    expect(response.data).toEqual([
      { groupKey: 'Mazowieckie', value: 1234567890.15 },
      { groupKey: 'Pomorskie', value: 0.3 },
    ])
    // The float path would produce 0.30000000000000004 here.
    expect(response.data[1].value).toBe(0.3)
  })

  test('averages fractional money without float drift', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '0.1' },
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: '0.2' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData({
      ...regionRequest,
      metric: { field: 'grandTotalGrossAmount', aggregate: 'avg' },
    })

    expect(response.data).toEqual([{ groupKey: 'Pomorskie', value: 0.15 }])
  })

  test.each(['sum', 'avg'] as const)(
    'reports %s over an all-null bucket as 0, mirroring COALESCE in the SQL path',
    async (aggregate) => {
      // buildAggregateExpression wraps SUM/AVG in COALESCE(..., 0), so a bucket whose metric column
      // is null for every row must not read as "no value" only because the group source is
      // encrypted — the same data would chart 0 for a plaintext tenant.
      const execute = jest.fn(async (): Promise<ExecuteResult> => [
        { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: null },
        { group_source: encryptSnapshot({ region: 'Mazowieckie' }), metric_value: '5' },
      ])

      const service = createEncryptedService(execute)
      const response = await service.fetchWidgetData({
        ...regionRequest,
        metric: { field: 'grandTotalGrossAmount', aggregate },
      })

      expect(response.data).toEqual([
        { groupKey: 'Mazowieckie', value: 5 },
        { groupKey: 'Pomorskie', value: 0 },
      ])
    },
  )

  test('orders buckets without a value last, mirroring ORDER BY value DESC NULLS LAST', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: null },
      { group_source: encryptSnapshot({ region: 'Mazowieckie' }), metric_value: '-40' },
      { group_source: encryptSnapshot({ region: 'Śląskie' }), metric_value: '0' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData({
      ...regionRequest,
      metric: { field: 'grandTotalGrossAmount', aggregate: 'min' },
    })

    expect(response.data).toEqual([
      { groupKey: 'Śląskie', value: 0 },
      { groupKey: 'Mazowieckie', value: -40 },
      { groupKey: 'Pomorskie', value: null },
    ])
  })

  test('keeps a group limit on the highest-value buckets rather than the empty ones', async () => {
    const execute = jest.fn(async (): Promise<ExecuteResult> => [
      { group_source: encryptSnapshot({ region: 'Pomorskie' }), metric_value: null },
      { group_source: encryptSnapshot({ region: 'Mazowieckie' }), metric_value: '5' },
    ])

    const service = createEncryptedService(execute)
    const response = await service.fetchWidgetData({
      ...regionRequest,
      groupBy: { field: 'shippingAddressSnapshot.region', limit: 1 },
    })

    expect(response.data).toEqual([{ groupKey: 'Mazowieckie', value: 5 }])
  })
})

describe('WidgetDataService declared filters', () => {
  const declaredRegistry = createAnalyticsRegistry([salesAnalyticsConfig, customersAnalyticsConfig])
  const OWNER_ID = '11111111-1111-4111-8111-111111111111'
  const CHANNEL_ID = '22222222-2222-4222-8222-222222222222'
  const countOrders: WidgetDataRequest = { entityType: 'sales:orders', metric: { field: 'id', aggregate: 'count' } }

  function lastQueryOptions(): Record<string, unknown> {
    const calls = (buildAggregationQuery as jest.Mock).mock.calls
    return calls[calls.length - 1][0] as Record<string, unknown>
  }

  it('passes the resolved conditions to the query and reports the view filters it could not apply', async () => {
    const service = createService(async () => [{ value: 5 }], { tenantId: 'tenant-1' }, declaredRegistry)

    const response = await service.fetchWidgetData({
      ...countOrders,
      viewFilters: [
        { dimension: 'owner', operator: 'in', values: [OWNER_ID] },
        { dimension: 'salesChannel', operator: 'in', values: [CHANNEL_ID] },
      ],
      fieldFilters: [{ filterId: 'paymentStatus', operator: 'not_in', values: ['paid'] }],
    })

    expect(response.skippedViewFilters).toEqual(['owner'])
    expect(lastQueryOptions().declaredConditions).toEqual([
      { dbColumn: 'payment_status', operator: 'not_in', values: ['paid'], includeEmpty: false },
      { dbColumn: 'channel_id', operator: 'in', values: [CHANNEL_ID], includeEmpty: false },
    ])
  })

  it('leaves skippedViewFilters out when every view filter applies or none is sent', async () => {
    const service = createService(async () => [{ value: 5 }], { tenantId: 'tenant-1' }, declaredRegistry)

    const narrowed = await service.fetchWidgetData({
      ...countOrders,
      viewFilters: [{ dimension: 'salesChannel', operator: 'in', values: [CHANNEL_ID] }],
    })
    const plain = await service.fetchWidgetData(countOrders)

    expect(narrowed).not.toHaveProperty('skippedViewFilters')
    expect(plain).not.toHaveProperty('skippedViewFilters')
    expect(lastQueryOptions().declaredConditions).toEqual([])
  })

  it('rejects an unknown block filter as a validation error before any query runs', async () => {
    const execute = jest.fn(async () => [{ value: 5 }])
    const service = createService(execute, { tenantId: 'tenant-1' }, declaredRegistry)

    await expect(
      service.fetchWidgetData({ ...countOrders, fieldFilters: [{ filterId: 'owner', operator: 'in', values: [OWNER_ID] }] }),
    ).rejects.toBeInstanceOf(WidgetDataValidationError)
    expect(execute).not.toHaveBeenCalled()
  })

  it('never shares a cache entry between requests that differ only in filters or sort', async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    } as unknown as CacheStrategy
    const execute = jest.fn(async () => [{ group_key: 'open', value: 5 }])
    const service = new WidgetDataService({
      em: { getConnection: () => ({ execute }) } as unknown as EntityManager,
      scope: { tenantId: 'tenant-1' },
      registry: declaredRegistry,
      cache,
    })
    const grouped: WidgetDataRequest = { ...countOrders, groupBy: { field: 'status' } }
    const variants: WidgetDataRequest[] = [
      grouped,
      { ...grouped, viewFilters: [{ dimension: 'salesChannel', operator: 'in', values: [CHANNEL_ID] }] },
      { ...grouped, fieldFilters: [{ filterId: 'paymentStatus', operator: 'in', values: ['paid'] }] },
      { ...grouped, groupBy: { field: 'status', sort: { by: 'value', direction: 'asc' } } },
    ]

    for (const variant of variants) await service.fetchWidgetData(variant)
    expect(execute).toHaveBeenCalledTimes(variants.length)

    for (const variant of variants) await service.fetchWidgetData(variant)
    expect(execute).toHaveBeenCalledTimes(variants.length)
  })

  it('orders groups by label when asked', async () => {
    const execute = async () => [
      { group_key: 'paid', value: 9 },
      { group_key: 'draft', value: 4 },
      { group_key: 'open', value: 1 },
    ]
    const service = createService(execute, { tenantId: 'tenant-1' }, declaredRegistry)

    const ascending = await service.fetchWidgetData({
      ...countOrders,
      groupBy: { field: 'status', resolveLabels: true, sort: { by: 'label', direction: 'asc' } },
    })
    const descending = await service.fetchWidgetData({
      ...countOrders,
      groupBy: { field: 'status', sort: { by: 'label', direction: 'desc' } },
    })

    expect(ascending.data.map((item) => item.groupKey)).toEqual(['draft', 'open', 'paid'])
    expect(descending.data.map((item) => item.groupKey)).toEqual(['paid', 'open', 'draft'])
  })
})

describe('WidgetDataService read-replica routing', () => {
  const request: WidgetDataRequest = {
    entityType: 'sales:orders',
    metric: { field: 'total', aggregate: 'sum' },
    dateRange: { field: 'created_at', preset: 'this_month' },
  }

  function createCachedService(onExecute: () => void) {
    const getConnection = jest.fn(() => ({
      execute: jest.fn(async (): Promise<ExecuteResult> => {
        onExecute()
        return [{ value: 7 }]
      }),
    }))
    const cache = {
      get: jest.fn(async () => null),
      set: jest.fn(async () => undefined),
    }
    const service = new WidgetDataService({
      em: { getConnection } as unknown as EntityManager,
      scope: { tenantId: 'tenant-1' },
      registry: createRegistry(),
      cache: cache as never,
    })
    return { service, cache, getConnection }
  }

  afterEach(() => {
    registerReadReplicaRouter(undefined)
  })

  test('asks for a read connection, which is the primary unless replicas are routed', async () => {
    const { service, getConnection, cache } = createCachedService(() => undefined)
    await service.fetchWidgetData(request)
    expect(getConnection).toHaveBeenCalledWith('read')
    expect(cache.set).toHaveBeenCalled()
  })

  test('does not cache a result a replica served', async () => {
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const { service, cache } = createCachedService(() => noteRoutedRead())
    await withReadReplica(async () => {
      const response = await service.fetchWidgetData(request)
      expect(response.value).toBe(7)
    }, { source: 'api' })
    expect(cache.set).not.toHaveBeenCalled()
  })
})
