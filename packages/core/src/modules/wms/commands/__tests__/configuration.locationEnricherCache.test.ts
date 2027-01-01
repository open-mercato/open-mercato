/** @jest-environment node */

import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { WMS_INVENTORY_CACHE_TAG } from '../../lib/enricherCacheTags'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

const reportError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
  findWithDecryption: (emInstance: { find: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.find(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '12121212-1212-4212-8212-121212121212'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const LOCATION_ID = '55555555-5555-4555-8555-555555555555'
const STOCK_KEY = 'catalog-product-stock-summary'

type Resolver = { resolve: <T = unknown>(name: string) => T }

function createHarness(initialType: string) {
  const warehouse = { id: WAREHOUSE_ID, organizationId: ORG, tenantId: TENANT, deletedAt: null }
  const location = {
    id: LOCATION_ID,
    organizationId: ORG,
    tenantId: TENANT,
    warehouse,
    parent: null,
    code: 'BIN-01',
    type: initialType,
    isActive: true,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-16T00:00:00.000Z'),
    deletedAt: null,
  }
  const em = {
    findOne: jest.fn(async (_entity: unknown, filters: Record<string, unknown>) => {
      if (filters.id === WAREHOUSE_ID) return warehouse
      return filters.id === LOCATION_ID ? location : null
    }),
    find: jest.fn(async () => []),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    getConnection: () => ({ execute: async () => [] }),
  }
  const cache = createCacheService({ strategy: 'memory' })
  const services: Record<string, unknown> = {
    em: { fork: () => em },
    cache,
    dataEngine: { markOrmEntityChange: () => undefined },
    rbacService: { userHasAllFeatures: async () => true },
  }
  const container: Resolver = {
    resolve: <T,>(name: string): T => {
      if (name in services) return services[name] as T
      throw new Error(`unexpected resolve: ${name}`)
    },
  }
  const ctx = {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container,
  }
  const warmStock = (tenantId = TENANT) =>
    runWithCacheTenant(tenantId, () => cache.set(STOCK_KEY, 5, { tags: [WMS_INVENTORY_CACHE_TAG] }))
  const cachedStock = (tenantId = TENANT) => runWithCacheTenant(tenantId, () => cache.get(STOCK_KEY))
  return { cache, container, ctx, location, warmStock, cachedStock }
}

async function changeType(harness: ReturnType<typeof createHarness>, type: string) {
  const input = { id: LOCATION_ID, type }
  const handler = commandRegistry.get('wms.locations.update')!
  const snapshots = await handler.prepare!(input as never, harness.ctx as never)
  await handler.execute(input as never, harness.ctx as never)
  return () =>
    handler.undo!({ input, ctx: harness.ctx, logEntry: { commandPayload: { undo: snapshots } } } as never)
}

describe('WMS location type change — cached inventory enrichment', () => {
  let emitWmsEvent: jest.Mock
  let harness: ReturnType<typeof createHarness>

  const useLocationOfType = (type: string) => {
    harness = createHarness(type)
    emitWmsEvent.mockReset().mockResolvedValue(undefined)
    reportError.mockReset()
  }

  let unregisterTelemetry: () => void

  beforeAll(async () => {
    unregisterTelemetry = registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    commandRegistry.clear?.()
    await import('../configuration')
    emitWmsEvent = (jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }).emitWmsEvent
  })

  afterAll(() => {
    unregisterTelemetry()
  })

  afterEach(async () => {
    await harness.cache.close?.()
  })

  it.each([
    ['bin', 'dock'],
    ['dock', 'bin'],
    ['bin', 'staging'],
  ])('drops the cached stock after a %s becomes a %s, and again after the undo', async (from, to) => {
    useLocationOfType(from)
    await harness.warmStock()

    const undo = await changeType(harness, to)
    expect(harness.location.type).toBe(to)
    await expect(harness.cachedStock()).resolves.toBeNull()

    await harness.warmStock()
    await undo()
    expect(harness.location.type).toBe(from)
    await expect(harness.cachedStock()).resolves.toBeNull()
  })

  it("keeps other tenants' cached stock", async () => {
    useLocationOfType('bin')
    await harness.warmStock(OTHER_TENANT)

    const undo = await changeType(harness, 'dock')
    await undo()

    await expect(harness.cachedStock(OTHER_TENANT)).resolves.toBe(5)
  })

  it('emits the same wms.location.updated event for the update and its undo', async () => {
    useLocationOfType('bin')
    const undo = await changeType(harness, 'dock')
    await undo()

    const expectedEvent = [
      'wms.location.updated',
      { id: LOCATION_ID, locationId: LOCATION_ID, warehouseId: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG },
      { tenantId: TENANT, organizationId: ORG },
    ]
    expect(emitWmsEvent.mock.calls).toEqual([expectedEvent, expectedEvent])
  })

  it('reports a failed event delivery without failing the committed update or its undo', async () => {
    useLocationOfType('bin')
    await harness.warmStock()
    const deliveryError = new Error('event bus down')
    emitWmsEvent.mockRejectedValue(deliveryError)

    const undo = await changeType(harness, 'dock')
    await new Promise((resolve) => setImmediate(resolve))
    expect(harness.location.type).toBe('dock')
    await expect(harness.cachedStock()).resolves.toBeNull()

    await undo()
    await new Promise((resolve) => setImmediate(resolve))
    expect(harness.location.type).toBe('bin')

    expect(reportError).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenCalledWith(deliveryError, { module: 'wms', code: 'wms.location_updated_event_failed' })
  })

  it('keeps the committed update and its undo intact when the telemetry reporter itself throws', async () => {
    useLocationOfType('bin')
    emitWmsEvent.mockRejectedValue(new Error('event bus down'))
    reportError.mockImplementation(() => {
      throw new Error('telemetry sink down')
    })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const undo = await changeType(harness, 'dock')
      await new Promise((resolve) => setImmediate(resolve))
      expect(harness.location.type).toBe('dock')

      await undo()
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      expect(harness.location.type).toBe('bin')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    expect(reportError).toHaveBeenCalledTimes(2)
    expect(unhandled).toEqual([])
  })
})
