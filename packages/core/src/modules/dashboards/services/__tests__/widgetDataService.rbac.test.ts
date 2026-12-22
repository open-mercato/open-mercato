/**
 * @jest-environment node
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import {
  WidgetDataForbiddenError,
  WidgetDataService,
  WidgetDataValidationError,
  createWidgetDataService,
  type WidgetDataFeatureAccess,
  type WidgetDataRequest,
} from '../widgetDataService'
import { createAnalyticsRegistry, type AnalyticsRegistry } from '../analyticsRegistry'
import type { BaseCurrencyResolver } from '../../lib/optionalBaseCurrency'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const USER_ID = '33333333-3333-4333-8333-333333333333'

const analyticsConfig: AnalyticsModuleConfig = {
  entities: [
    {
      entityId: 'sales:orders',
      requiredFeatures: ['sales.orders.view'],
      legacyRequiredFeatures: [['sales.orders.read_legacy']],
      entityConfig: {
        tableName: 'sales_orders',
        dateField: 'placed_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
        currencyField: 'currencyCode',
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        grandTotalGrossAmount: { dbColumn: 'grand_total_gross_amount', type: 'numeric' },
        currencyCode: { dbColumn: 'currency_code', type: 'text' },
      },
    },
    {
      entityId: 'hr:payroll',
      requiredFeatures: ['hr.payroll.view'],
      entityConfig: {
        tableName: 'hr_payroll',
        dateField: 'created_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
        totalAmount: { dbColumn: 'total_amount', type: 'numeric' },
      },
    },
    {
      entityId: 'public:summary',
      requiredFeatures: [],
      entityConfig: {
        tableName: 'public_summary',
        dateField: 'created_at',
        defaultScopeFields: ['tenant_id', 'organization_id'],
      },
      fieldMappings: {
        id: { dbColumn: 'id', type: 'uuid' },
      },
    },
  ],
}

const ordersRequest: WidgetDataRequest = {
  entityType: 'sales:orders',
  metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
}

const payrollRequest: WidgetDataRequest = {
  entityType: 'hr:payroll',
  metric: { field: 'totalAmount', aggregate: 'sum' },
}

function createInMemoryCache() {
  const store = new Map<string, unknown>()
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
  }
}

function createRbacService(grantsByOrg: Record<string, readonly string[]>) {
  return {
    userHasAllFeatures: jest.fn(async (
      _subject: string,
      required: string[],
      scope: { tenantId: string | null; organizationId: string | null },
    ) => {
      const key = scope.organizationId ?? '__tenant__'
      return hasAllFeatures(grantsByOrg[key], required)
    }),
  }
}

function createHarness(options: {
  featureAccess?: WidgetDataFeatureAccess
  organizationIds?: string[]
  cache?: ReturnType<typeof createInMemoryCache>
  registry?: AnalyticsRegistry
  baseCurrencyResolver?: BaseCurrencyResolver
} = {}) {
  const execute = jest.fn(async (sql: string) => (sql.includes('SELECT DISTINCT') ? [{ code: 'EUR' }] : [{ value: 123 }]))
  const em = { getConnection: () => ({ execute }) } as unknown as EntityManager
  const registry = options.registry ?? createAnalyticsRegistry([analyticsConfig])
  const scope = { tenantId: TENANT_ID, organizationIds: options.organizationIds ?? [ORG_A] }
  const service = new WidgetDataService({
    em,
    scope,
    registry,
    cache: options.cache as never,
    baseCurrencyResolver: options.baseCurrencyResolver,
    featureAccess: options.featureAccess,
  })
  return { service, execute, em, registry, scope }
}

describe('WidgetDataService entity requiredFeatures enforcement (#6350)', () => {
  it('allows exact feature grants and executes the query', async () => {
    const rbacService = createRbacService({ [ORG_A]: ['sales.orders.view'] })
    const { service, execute } = createHarness({
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    const result = await service.fetchWidgetData(ordersRequest)

    expect(result.value).toBe(123)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      USER_ID,
      ['sales.orders.view'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
  })

  it.each(['sales.*', '*'])('allows RBAC wildcard grant %s', async (grant) => {
    const rbacService = createRbacService({ [ORG_A]: [grant] })
    const { service, execute } = createHarness({
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    const result = await service.fetchWidgetData(ordersRequest)

    expect(result.value).toBe(123)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('allows legacyRequiredFeatures alternative when primary feature is missing', async () => {
    const rbacService = createRbacService({ [ORG_A]: ['sales.orders.read_legacy'] })
    const { service, execute } = createHarness({
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    const result = await service.fetchWidgetData(ordersRequest)

    expect(result.value).toBe(123)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(rbacService.userHasAllFeatures).toHaveBeenNthCalledWith(
      1,
      USER_ID,
      ['sales.orders.view'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
    expect(rbacService.userHasAllFeatures).toHaveBeenNthCalledWith(
      2,
      USER_ID,
      ['sales.orders.read_legacy'],
      { tenantId: TENANT_ID, organizationId: ORG_A },
    )
  })

  it('denies an unauthorized caller on cache miss without querying SQL or cache', async () => {
    const cache = createInMemoryCache()
    const rbacService = createRbacService({ [ORG_A]: ['analytics.view'] })
    const { service, execute } = createHarness({
      cache,
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    await expect(service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('denies an unauthorized caller on a warm cache hit populated by an authorized caller', async () => {
    const sharedCache = createInMemoryCache()
    const adminRbac = createRbacService({ [ORG_A]: ['*'] })
    const deniedRbac = createRbacService({ [ORG_A]: ['analytics.view'] })

    const admin = createHarness({
      cache: sharedCache,
      featureAccess: { rbacService: adminRbac, subject: USER_ID, rbacOrganizationId: ORG_A },
    })
    const denied = createHarness({
      cache: sharedCache,
      featureAccess: { rbacService: deniedRbac, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    const warm = await admin.service.fetchWidgetData(ordersRequest)
    expect(warm.value).toBe(123)
    expect(sharedCache.store.size).toBeGreaterThan(0)
    sharedCache.get.mockClear()

    await expect(denied.service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(sharedCache.get).not.toHaveBeenCalled()
    expect(denied.execute).not.toHaveBeenCalled()
  })

  it('checks requiredFeatures before validating metric fields to prevent field probing', async () => {
    const rbacService = createRbacService({ [ORG_A]: ['analytics.view'] })
    const { service, execute } = createHarness({
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    await expect(
      service.fetchWidgetData({ entityType: 'hr:payroll', metric: { field: 'nonExistentField', aggregate: 'sum' } }),
    ).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(execute).not.toHaveBeenCalled()
  })

  it('denies an interceptor-rewritten entityType the caller lacks features for', async () => {
    const cache = createInMemoryCache()
    const rbacService = createRbacService({ [ORG_A]: ['sales.orders.view'] })
    const { service, execute } = createHarness({
      cache,
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    // First call succeeds for the allowed entity; simulated rewrite to hr:payroll must fail closed.
    await expect(service.fetchWidgetData(ordersRequest)).resolves.toMatchObject({ value: 123 })
    execute.mockClear()
    cache.get.mockClear()

    await expect(service.fetchWidgetData(payrollRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(cache.get).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('narrows multi-org scope to approved organizations for the target entity without mutating service scope', async () => {
    const rbacService = createRbacService({
      [ORG_A]: ['sales.orders.view', 'hr.payroll.view'],
      [ORG_B]: ['sales.orders.view'],
    })
    const baseCurrencyResolver: BaseCurrencyResolver = {
      resolveBaseCurrency: jest.fn(async () => ({ status: 'resolved', code: 'EUR', source: 'organization' })),
    }
    const { service, execute, scope } = createHarness({
      organizationIds: [ORG_A, ORG_B],
      baseCurrencyResolver,
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: null },
    })

    await service.fetchWidgetData(payrollRequest)
    const [, payrollParams] = execute.mock.calls[0] as [string, unknown[]]
    expect(payrollParams).toContain(`{${ORG_A}}`)
    expect(JSON.stringify(payrollParams)).not.toContain(ORG_B)
    expect(baseCurrencyResolver.resolveBaseCurrency).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationIds: [ORG_A],
    })
    expect(scope.organizationIds).toEqual([ORG_A, ORG_B])

    execute.mockClear()
    await service.fetchWidgetData(ordersRequest)
    const [, ordersParams] = execute.mock.calls[0] as [string, unknown[]]
    expect(JSON.stringify(ordersParams)).toContain(ORG_A)
    expect(JSON.stringify(ordersParams)).toContain(ORG_B)
  })

  it('supports checkFeatures callback with wildcard matching and legacy feature fallback', async () => {
    const granted = ['sales.*']
    const checkFeatures = jest.fn((features: string[]) => hasAllFeatures(granted, features))
    const { service, execute } = createHarness({
      featureAccess: { checkFeatures },
    })

    await expect(service.fetchWidgetData(ordersRequest)).resolves.toMatchObject({ value: 123 })
    await expect(service.fetchWidgetData(payrollRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(execute).toHaveBeenCalledTimes(1)

    const legacyCheck = jest.fn((features: string[]) => hasAllFeatures(['sales.orders.read_legacy'], features))
    const legacyHarness = createHarness({
      featureAccess: { checkFeatures: legacyCheck },
    })
    await expect(legacyHarness.service.fetchWidgetData(ordersRequest)).resolves.toMatchObject({ value: 123 })
    expect(legacyCheck).toHaveBeenNthCalledWith(1, ['sales.orders.view'])
    expect(legacyCheck).toHaveBeenNthCalledWith(2, ['sales.orders.read_legacy'])
  })

  it('denies feature-gated entities when organizationIds is an explicit empty array', async () => {
    const checkFeatures = jest.fn(() => true)
    const rbacService = createRbacService({ [ORG_A]: ['*'] })
    const byCallback = createHarness({ organizationIds: [], featureAccess: { checkFeatures } })
    const byRbac = createHarness({
      organizationIds: [],
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: null },
    })

    await expect(byCallback.service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    await expect(byRbac.service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(checkFeatures).not.toHaveBeenCalled()
    expect(byCallback.execute).not.toHaveBeenCalled()
    expect(byRbac.execute).not.toHaveBeenCalled()
  })

  it('allows entities that declare an empty requiredFeatures array', async () => {
    const rbacService = createRbacService({ [ORG_A]: [] })
    const { service, execute } = createHarness({
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    await expect(
      service.fetchWidgetData({ entityType: 'public:summary', metric: { field: 'id', aggregate: 'count' } }),
    ).resolves.toMatchObject({ value: 123 })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(rbacService.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('fails closed on missing requiredFeatures, blank subject, or malformed featureAccess', async () => {
    const stubRegistry: AnalyticsRegistry = {
      ...createAnalyticsRegistry([analyticsConfig]),
      isValidEntityType: () => true,
      getRequiredFeatures: () => null,
    }
    const rbacService = createRbacService({ [ORG_A]: ['*'] })

    const missingFeatures = createHarness({
      registry: stubRegistry,
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })
    const blankSubject = createHarness({
      featureAccess: { rbacService, subject: '   ', rbacOrganizationId: ORG_A },
    })
    const malformed = createHarness({
      featureAccess: {} as WidgetDataFeatureAccess,
    })

    await expect(missingFeatures.service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    await expect(blankSubject.service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    await expect(malformed.service.fetchWidgetData(ordersRequest)).rejects.toBeInstanceOf(WidgetDataForbiddenError)
    expect(missingFeatures.execute).not.toHaveBeenCalled()
    expect(blankSubject.execute).not.toHaveBeenCalled()
    expect(malformed.execute).not.toHaveBeenCalled()
  })

  it('preserves backward compatibility for trusted internal callers omitting featureAccess', async () => {
    const cache = createInMemoryCache()
    const { service, execute, em, registry, scope } = createHarness({ cache })

    await expect(service.fetchWidgetData(ordersRequest)).resolves.toMatchObject({ value: 123 })
    expect(execute).toHaveBeenCalledTimes(1)

    const fromFactory = createWidgetDataService(em, scope, registry, cache as never)
    await expect(fromFactory.fetchWidgetData(ordersRequest)).resolves.toMatchObject({ value: 123 })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('rejects unregistered entity types with WidgetDataValidationError', async () => {
    const rbacService = createRbacService({ [ORG_A]: ['*'] })
    const { service, execute } = createHarness({
      featureAccess: { rbacService, subject: USER_ID, rbacOrganizationId: ORG_A },
    })

    await expect(
      service.fetchWidgetData({ entityType: 'unknown:entity', metric: { field: 'id', aggregate: 'count' } }),
    ).rejects.toBeInstanceOf(WidgetDataValidationError)
    expect(execute).not.toHaveBeenCalled()
  })
})
