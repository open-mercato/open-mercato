/** @jest-environment node */

import fs from 'node:fs'
import path from 'node:path'
import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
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

type SubscriberContext = { resolve: <T = unknown>(name: string) => T }
type Subscriber = {
  default: (payload: unknown, ctx: SubscriberContext) => Promise<void>
  metadata: { event: string }
}

function loadEnricherCacheSubscribers(): Subscriber[] {
  const directory = path.join(__dirname, '../../subscribers')
  return fs
    .readdirSync(directory)
    .filter((file) => file.startsWith('invalidate-enricher-cache-') && file.endsWith('.ts'))
    .map((file) => require(path.join(directory, file)) as Subscriber)
}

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
    rbacService: { userHasAllFeatures: async () => true },
  }
  const container: SubscriberContext = {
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
  const subscribers = loadEnricherCacheSubscribers()
  let emitWmsEvent: jest.Mock
  let harness: ReturnType<typeof createHarness>
  let deliveries: Array<Promise<void>>

  const deliverEvents = async () => {
    await Promise.all(deliveries)
  }

  const useLocationOfType = (type: string) => {
    harness = createHarness(type)
    deliveries = []
    emitWmsEvent.mockReset().mockImplementation(async (eventId: string, payload: unknown) => {
      for (const subscriber of subscribers) {
        if (!matchEventPattern(eventId, subscriber.metadata.event)) continue
        deliveries.push(subscriber.default(payload, harness.container))
      }
    })
  }

  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
    emitWmsEvent = (jest.requireMock('../../events') as { emitWmsEvent: jest.Mock }).emitWmsEvent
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
    await deliverEvents()
    expect(harness.location.type).toBe(to)
    await expect(harness.cachedStock()).resolves.toBeNull()

    await harness.warmStock()
    await undo()
    await deliverEvents()
    expect(harness.location.type).toBe(from)
    await expect(harness.cachedStock()).resolves.toBeNull()
  })

  it("keeps other tenants' cached stock", async () => {
    useLocationOfType('bin')
    await harness.warmStock(OTHER_TENANT)

    const undo = await changeType(harness, 'dock')
    await undo()
    await deliverEvents()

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
})
