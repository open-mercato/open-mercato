import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { InventoryBalance, InventoryMovement, InventoryReservation } from '@open-mercato/core/modules/wms/data/entities'
import { verifyEncryptedWmsInventory } from '../reconcileEncrypted'

const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }
const WAREHOUSE = 'warehouse-1'
const LOCATION = 'location-1'
const VARIANT = 'variant-1'
const SERIAL = 'SERIAL-1'
const service = {} as TenantDataEncryptionService
const em = { fork: () => em } as unknown as EntityManager
let rowsByEntity: Map<unknown, Array<Record<string, unknown>>>

function baseRow(id: string) {
  return { id, ...SCOPE, warehouse: WAREHOUSE, deletedAt: null, catalogVariantId: VARIANT }
}

function reservation(id: string, allocationState: string, quantity: number, locationId = LOCATION) {
  return {
    ...baseRow(id),
    status: 'active',
    metadata: {
      allocationState,
      allocatedBuckets: [{ locationId, lotId: null, serialNumber: SERIAL, quantity }],
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  rowsByEntity = new Map<unknown, Array<Record<string, unknown>>>([
    [InventoryMovement, [{ ...baseRow('movement-1'), locationFrom: null, locationTo: LOCATION, lot: null, serialNumber: SERIAL, quantity: '10.0000' }]],
    [InventoryBalance, [{ ...baseRow('balance-1'), location: LOCATION, lot: null, serialNumber: SERIAL, quantityOnHand: '10.0000', quantityReserved: '3.0000', quantityAllocated: '2.0000', quantityAvailable: '5.0000' }]],
    [InventoryReservation, [reservation('reservation-1', 'reserved', 3), reservation('reservation-2', 'allocated', 2)]],
  ])
  mockFindWithDecryption.mockImplementation(async (
    _em: EntityManager,
    entity: unknown,
    where: Record<string, unknown>,
    options: { limit: number; orderBy: Record<string, string> },
    scope: Record<string, unknown>,
  ) => {
    expect(where).toMatchObject({ ...SCOPE, warehouse: WAREHOUSE, deletedAt: null })
    expect(scope).toEqual({ ...SCOPE, encryptionService: service })
    expect(options.limit).toBeLessThanOrEqual(1_000)
    expect(options.orderBy).toEqual({ id: 'ASC' })
    expect(options).not.toHaveProperty('offset')
    const cursor = where.id && typeof where.id === 'object' && '$gt' in where.id ? String(where.id.$gt) : null
    return (rowsByEntity.get(entity) ?? [])
      .filter((row) => row.tenantId === where.tenantId && row.organizationId === where.organizationId)
      .filter((row) => !cursor || String(row.id) > cursor)
      .filter((row) => !where.status || row.status === where.status)
      .sort((left, right) => String(left.id).localeCompare(String(right.id)))
      .slice(0, options.limit)
  })
})

async function verify() {
  const failures: string[] = []
  await verifyEncryptedWmsInventory({ em, service, scope: SCOPE, warehouseIds: [WAREHOUSE], failures })
  return failures
}

describe('encrypted WMS bucket reconciliation', () => {
  it('matches decrypted serial buckets across movement, reservation and balance rows', async () => {
    await expect(verify()).resolves.toEqual([])
  })

  it('rejects movement buckets without a balance even when native balance checks have no row to inspect', async () => {
    rowsByEntity.get(InventoryMovement)!.push({
      ...baseRow('movement-2'), locationFrom: null, locationTo: 'orphan-location', lot: null, serialNumber: 'ORPHAN-SERIAL', quantity: '1.0000',
    })
    expect(await verify()).toEqual(expect.arrayContaining([expect.stringContaining('orphan encrypted movement bucket')]))
  })

  it('rejects active reservation buckets without a balance', async () => {
    rowsByEntity.get(InventoryReservation)!.push(reservation('reservation-3', 'reserved', 1, 'orphan-location'))
    expect(await verify()).toEqual(expect.arrayContaining([expect.stringContaining('orphan encrypted reservation bucket')]))
  })

  it('rejects stored quantity and available drift', async () => {
    const balance = rowsByEntity.get(InventoryBalance)![0]
    balance.quantityAvailable = '-1.0000'
    expect(await verify()).toEqual(expect.arrayContaining([expect.stringContaining('encrypted balance movement/reservation/available drift')]))
  })

  it('rejects duplicate plaintext serial buckets despite distinct stored row identities', async () => {
    rowsByEntity.get(InventoryBalance)!.push({ ...rowsByEntity.get(InventoryBalance)![0], id: 'balance-2' })
    expect(await verify()).toEqual(expect.arrayContaining([expect.stringContaining('duplicate encrypted balance bucket')]))
  })

  it('walks every movement chunk with a scoped keyset cursor', async () => {
    const movements = Array.from({ length: 2_001 }, (_, index) => ({
      ...baseRow(`movement-${String(index).padStart(5, '0')}`),
      locationFrom: null,
      locationTo: LOCATION,
      lot: null,
      serialNumber: SERIAL,
      quantity: '1.0000',
    }))
    rowsByEntity.set(InventoryMovement, movements)
    const balance = rowsByEntity.get(InventoryBalance)![0]
    balance.quantityOnHand = '2001.0000'
    balance.quantityAvailable = '1996.0000'
    await expect(verify()).resolves.toEqual([])
    const calls = mockFindWithDecryption.mock.calls.filter((args) => args[1] === InventoryMovement)
    expect(calls).toHaveLength(3)
    expect(calls[1][2]).toMatchObject({ id: { $gt: 'movement-00999' } })
    expect(calls[2][2]).toMatchObject({ id: { $gt: 'movement-01999' } })
  })

  it('handles null/undefined and JSON-string reservation metadata as well as empty-string lotId', async () => {
    rowsByEntity.set(InventoryReservation, [
      { ...baseRow('reservation-null'), status: 'active', metadata: null },
      { ...baseRow('reservation-undef'), status: 'active', metadata: undefined },
      {
        ...baseRow('reservation-1'),
        status: 'active',
        metadata: JSON.stringify({
          allocationState: 'reserved',
          allocatedBuckets: [{ locationId: LOCATION, lotId: '', serialNumber: SERIAL, quantity: 3 }],
        }),
      },
      reservation('reservation-2', 'allocated', 2),
    ])
    await expect(verify()).resolves.toEqual([])
  })
})
