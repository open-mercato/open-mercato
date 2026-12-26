import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InventoryBalance, InventoryMovement } from '../../data/entities'
import { loadReceivedAtByBucket, resolveReceivedAtForBalance } from '../inventoryReceiptAge'
import { buildBucketKey } from '../inventoryPolicy'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))

const em = {} as EntityManager
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const read = jest.mocked(findWithDecryption)
const warehouse = { id: 'warehouse' }
const january = new Date('2026-01-01')
const february = new Date('2026-02-01')
const march = new Date('2026-03-01')

function balance(locationId: string, quantityOnHand: string) {
  return { warehouse, location: { id: locationId }, catalogVariantId: 'item', quantityOnHand } as InventoryBalance
}

function movement(receivedAt: Date, quantity: string, from: string | null, to: string | null) {
  return {
    warehouse,
    catalogVariantId: 'item',
    receivedAt,
    quantity,
    locationFrom: from ? { id: from } : null,
    locationTo: to ? { id: to } : null,
  } as InventoryMovement
}

function key(locationId: string) {
  return buildBucketKey({ warehouseId: warehouse.id, catalogVariantId: 'item', locationId, lotId: null, serialNumber: null })
}

describe('receipt age of remaining stock', () => {
  beforeEach(() => read.mockReset())

  it('consumes an older transferred layer exactly once in an occupied bin', async () => {
    const bins = [balance('occupied', '1'), balance('outbound', '1')]
    const history = [
      movement(january, '1', null, 'source'),
      movement(march, '1', null, 'occupied'),
      movement(january, '1', 'source', 'occupied'),
      movement(january, '1', 'occupied', 'outbound'),
    ].reverse()
    read.mockImplementation(async (_manager, entity) => entity === InventoryBalance ? bins : history)
    const dates = await loadReceivedAtByBucket(em, bins, scope, 'fifo')
    expect(dates.get(key('outbound'))).toEqual(january)
    expect(dates.get(key('occupied'))).toEqual(march)
    expect(await resolveReceivedAtForBalance(em, bins[0], scope, february)).toEqual(march)
  })

  it.each([
    movement(march, '0.1', 'destination', null),
    movement(march, '-0.1', null, 'destination'),
  ])('preserves fractional layers across transfers and depletion (%#)', async (depletion) => {
    const bins = [balance('destination', '0.2')]
    const history = [
      movement(january, '0.1', null, 'origin'),
      movement(february, '0.1', null, 'origin'),
      movement(march, '0.1', null, 'origin'),
      movement(january, '0.3', 'origin', 'destination'),
      depletion,
    ].reverse()
    read.mockImplementation(async (_manager, entity) => entity === InventoryBalance ? bins : history)
    expect((await loadReceivedAtByBucket(em, bins, scope, 'fifo')).get(key('destination'))).toEqual(february)
    expect((await loadReceivedAtByBucket(em, bins, scope, 'lifo')).get(key('destination'))).toEqual(march)
  })

  it('stops at the current stock cycle and ignores an earlier receipt', async () => {
    const bins = [balance('refilled', '1')]
    read.mockResolvedValue([
      movement(march, '1', null, 'refilled'),
      movement(february, '2', 'refilled', null),
      movement(january, '2', null, 'refilled'),
    ])
    const dates = await loadReceivedAtByBucket(em, bins, scope, 'fifo')
    expect(dates.get(key('refilled'))).toEqual(march)
    expect(read).toHaveBeenCalledWith(em, InventoryMovement, expect.objectContaining(scope), expect.objectContaining({ limit: 100 }), scope)
  })
})
