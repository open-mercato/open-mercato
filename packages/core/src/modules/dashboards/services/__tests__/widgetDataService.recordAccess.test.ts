/**
 * @jest-environment node
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { createRecordAccessFixture, type RecordAccessFixtureConfig } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import type { AccessSubject } from '@open-mercato/shared/lib/access/types'
import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'
import { WidgetDataService, type WidgetDataRequest } from '../widgetDataService'
import { createAnalyticsRegistry } from '../analyticsRegistry'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ENTITY = 'sales:sales_order'

const subject: AccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT_ID,
  apiKeyId: null,
  requiredFeatures: ['analytics.view'],
  effectiveOrganizationId: ORG_ID,
}

const kysely = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const analyticsConfig: AnalyticsModuleConfig = {
  entities: [
    {
      entityId: 'sales:orders',
      recordEntityId: ORDER_ENTITY,
      requiredFeatures: ['sales.orders.view'],
      entityConfig: {
        tableName: 'sales_orders',
        dateField: 'placed_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        grandTotalGrossAmount: { dbColumn: 'grand_total_gross_amount', type: 'numeric' },
        status: { dbColumn: 'status', type: 'text' },
      },
    },
  ],
}

const request: WidgetDataRequest = {
  entityType: 'sales:orders',
  metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
}

function createCache() {
  const store = new Map<string, unknown>()
  return {
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
  }
}

function createService(
  config?: RecordAccessFixtureConfig,
  options: { cache?: ReturnType<typeof createCache>; registryConfig?: AnalyticsModuleConfig } = {},
) {
  const execute = jest.fn(async () => [{ value: 42 }])
  const em = {
    getConnection: () => ({ execute }),
    getKysely: () => kysely,
  } as unknown as EntityManager
  const fixture = config ? createRecordAccessFixture(config) : null
  const container = {
    resolve: (name: string) => {
      if (name === 'accessScopeQueryHook') return fixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return fixture?.fieldHook ?? null
      return null
    },
  }
  const recordAccess = createRecordReadGuard(container as never, subject)
  const service = new WidgetDataService({
    em,
    scope: { tenantId: TENANT_ID, organizationIds: [ORG_ID] },
    registry: createAnalyticsRegistry([options.registryConfig ?? analyticsConfig]),
    cache: options.cache as never,
    recordAccess,
  })
  return { service, execute }
}

describe('WidgetDataService record access', () => {
  it('returns an empty result without querying when the entity is denied', async () => {
    const { service, execute } = createService({ decisions: { [ORDER_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })

    const result = await service.fetchWidgetData(request)

    expect(execute).not.toHaveBeenCalled()
    expect(result.value).toBeNull()
    expect(result.data).toEqual([])
    expect(result.metadata.recordCount).toBe(0)
  })

  it('adds the compiled row access predicate to the aggregation SQL', async () => {
    const { service, execute } = createService({
      decisions: { [ORDER_ENTITY]: { kind: 'terms', terms: [{ op: 'eq', column: 'status', value: 'open' }], fingerprint: 'open' } },
    })

    const result = await service.fetchWidgetData(request)

    expect(result.value).toBe(42)
    const [sqlText, params] = execute.mock.calls[0] as unknown as [string, unknown[]]
    expect(sqlText).toContain('"sales_orders"."status" = ?')
    expect(params).toContain('open')
    expect(sqlText).not.toMatch(/\$\d/)
  })

  it('leaves the SQL unchanged without a provider', async () => {
    const { service, execute } = createService()

    await service.fetchWidgetData(request)

    const [sqlText] = execute.mock.calls[0] as unknown as [string]
    expect(sqlText).not.toContain('"sales_orders"."status"')
  })

  it('bypasses the widget data cache while record access is active', async () => {
    const cache = createCache()
    const { service, execute } = createService(
      { decisions: { [ORDER_ENTITY]: { kind: 'unrestricted' } } },
      { cache },
    )

    await service.fetchWidgetData(request)
    await service.fetchWidgetData(request)

    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('keeps using the widget data cache without a provider', async () => {
    const cache = createCache()
    const { service, execute } = createService(undefined, { cache })

    await service.fetchWidgetData(request)
    await service.fetchWidgetData(request)

    expect(cache.set).toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('denies an analytics source without a resolvable record entity while record access is active', async () => {
    const unmappedConfig: AnalyticsModuleConfig = {
      entities: [
        {
          ...analyticsConfig.entities[0],
          recordEntityId: undefined,
          entityConfig: { ...analyticsConfig.entities[0].entityConfig, tableName: 'unmapped_rows' },
        },
      ],
    }
    const { service, execute } = createService(
      { decisions: { [ORDER_ENTITY]: { kind: 'unrestricted' } } },
      { registryConfig: unmappedConfig },
    )

    const result = await service.fetchWidgetData(request)

    expect(execute).not.toHaveBeenCalled()
    expect(result.value).toBeNull()
    expect(result.data).toEqual([])
  })
})
