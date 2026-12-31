/** @jest-environment node */

import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createCacheService } from '@open-mercato/cache'
import type { AvailabilityQuery } from '@open-mercato/shared/lib/availability'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { matchEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { computeAvailabilityCached } from '../../lib/availabilityCache'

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
const PRODUCT_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const STOCK_ON_LOCATION = 5

type SubscriberContext = { resolve: <T = unknown>(name: string) => T }
type Subscriber = {
  default: (payload: unknown, ctx: SubscriberContext) => Promise<void>
  metadata: { event: string }
}

function loadAvailabilitySubscribers(): Subscriber[] {
  const directory = path.join(__dirname, '../../subscribers')
  return fs
    .readdirSync(directory)
    .filter((file) => file.startsWith('invalidate-availability-cache') && file.endsWith('.ts'))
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
  const readRows = async (sql: string, params: unknown[]) => {
    if (sql.includes('from wms_product_inventory_profiles')) {
      return [{ catalog_product_id: PRODUCT_ID, catalog_variant_id: VARIANT_ID, safety_stock: '0', reorder_point: '0' }]
    }
    if (sql.includes('from wms_inventory_balances')) {
      return params.includes(location.type)
        ? []
        : [{ catalog_variant_id: VARIANT_ID, aggregate_available: String(STOCK_ON_LOCATION) }]
    }
    return []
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
    getConnection: () => ({ execute: readRows }),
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
  const check = async (tenantId = TENANT) => {
    const query: AvailabilityQuery = {
      tenantId,
      organizationId: ORG,
      items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 1 }],
    }
    const result = await computeAvailabilityCached(em as unknown as EntityManager, container, query)
    const { availableQuantity, canFulfil, isAuthoritative } = result.byItem[`${PRODUCT_ID}:${VARIANT_ID}`]
    return { availableQuantity, canFulfil, isAuthoritative }
  }
  return { cache, check, container, ctx, location }
}

async function changeType(harness: ReturnType<typeof createHarness>, type: string) {
  const input = { id: LOCATION_ID, type }
  const handler = commandRegistry.get('wms.locations.update')!
  const snapshots = await handler.prepare!(input as never, harness.ctx as never)
  await handler.execute(input as never, harness.ctx as never)
  return () =>
    handler.undo!({ input, ctx: harness.ctx, logEntry: { commandPayload: { undo: snapshots } } } as never)
}

describe('WMS location type change — cached availability', () => {
  const sellable = { availableQuantity: STOCK_ON_LOCATION, canFulfil: true }
  const notSellable = { availableQuantity: 0, canFulfil: false }
  const subscribers = loadAvailabilitySubscribers()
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
    ['bin', 'dock', sellable, notSellable],
    ['dock', 'bin', notSellable, sellable],
    ['bin', 'staging', sellable, notSellable],
  ])('is recomputed after a %s becomes a %s, and again after the undo', async (from, to, initial, changed) => {
    useLocationOfType(from)
    await expect(harness.check()).resolves.toMatchObject({ ...initial, isAuthoritative: true })
    await expect(harness.check()).resolves.toMatchObject({ ...initial, isAuthoritative: false })

    const undo = await changeType(harness, to)
    await deliverEvents()
    expect(harness.location.type).toBe(to)
    await expect(harness.check()).resolves.toMatchObject(changed)

    await undo()
    await deliverEvents()
    expect(harness.location.type).toBe(from)
    await expect(harness.check()).resolves.toMatchObject(initial)
  })

  it('stays cached for other tenants', async () => {
    useLocationOfType('bin')
    await harness.check(OTHER_TENANT)

    const undo = await changeType(harness, 'dock')
    await undo()
    await deliverEvents()

    await expect(harness.check(OTHER_TENANT)).resolves.toMatchObject({ ...sellable, isAuthoritative: false })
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
