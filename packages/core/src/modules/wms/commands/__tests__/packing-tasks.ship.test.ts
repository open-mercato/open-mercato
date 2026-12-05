/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import {
  InventoryBalance,
  InventoryMovement,
  InventoryReservation,
  PackingTask,
  PackingTaskLine,
  PickTask,
  PickWave,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'
import { emitWmsEvent } from '../../events'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const PACK_LOCATION_ID = '44444444-4444-4444-8444-444444444444'
const WAVE_ID = '55555555-5555-4555-8555-555555555555'
const ORDER_ID = '66666666-6666-4666-8666-666666666666'
const SHIPMENT_ID = '77777777-7777-4777-8777-777777777777'
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const LINE_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const LINE_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
const USER_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const VARIANT_A = '99999999-9999-4999-8999-999999999991'
const VARIANT_B = '99999999-9999-4999-8999-999999999992'
const LOT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const PICK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const PICK_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const RES_A = '10000000-0000-4000-8000-000000000001'
const RES_B = '20000000-0000-4000-8000-000000000002'
const BAL_A = '10000000-0000-4000-8000-000000000011'
const BAL_B = '20000000-0000-4000-8000-000000000012'
const SOURCE_BALANCE = '10000000-0000-4000-8000-000000000021'
const SOURCE_LOCATION = '10000000-0000-4000-8000-000000000031'

type StoreOptions = {
  status?: string
  salesShipmentId?: string | null
  locationActive?: boolean
  allocatedOnB?: string
  reservationQuantityB?: string
  extraOpenPacking?: boolean
  openPickOnOtherOrder?: boolean
}

function createStore(options: StoreOptions = {}) {
  const locks: string[] = []
  const movements: Array<Record<string, unknown>> = []
  const wave = {
    id: WAVE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    deletedAt: null,
    status: 'in_progress',
  }
  const warehouse = {
    id: WAREHOUSE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    packLocationId: PACK_LOCATION_ID,
    deletedAt: null,
  }
  const location = {
    id: PACK_LOCATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    isActive: options.locationActive !== false,
    type: 'staging',
    deletedAt: null,
  }
  const task = {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    warehouse: { id: WAREHOUSE_ID },
    salesOrderId: ORDER_ID,
    salesShipmentId: options.salesShipmentId === undefined ? SHIPMENT_ID : options.salesShipmentId,
    packLocationId: PACK_LOCATION_ID,
    status: options.status ?? 'done',
    labelStatus: 'printed',
    labelRequestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  }
  const extraPacking = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    salesOrderId: '66666666-6666-4666-8666-666666666667',
    status: 'open',
    deletedAt: null,
  }
  const lines = [
    {
      id: LINE_B,
      packingTask: { id: TASK_ID },
      pickTaskId: PICK_B,
      catalogVariantId: VARIANT_B,
      lotId: null,
      serialNumber: 'SER-1',
      quantityPicked: '1',
      quantityPacked: '1',
      deletedAt: null,
    },
    {
      id: LINE_A,
      packingTask: { id: TASK_ID },
      pickTaskId: PICK_A,
      catalogVariantId: VARIANT_A,
      lotId: LOT_ID,
      serialNumber: null,
      quantityPicked: '2.5',
      quantityPacked: '2.5',
      deletedAt: null,
    },
    {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      packingTask: { id: TASK_ID },
      pickTaskId: PICK_A,
      catalogVariantId: VARIANT_A,
      lotId: null,
      serialNumber: null,
      quantityPicked: '9',
      quantityPacked: '9',
      deletedAt: new Date('2026-12-04T00:00:00.000Z'),
    },
  ]
  const picks = [
    {
      id: PICK_A,
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: RES_B,
      status: 'done' as string,
      deletedAt: null,
      pickWave: { id: WAVE_ID },
    },
    {
      id: PICK_B,
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: RES_A,
      status: 'done' as string,
      deletedAt: null,
      pickWave: { id: WAVE_ID },
    },
  ]
  if (options.openPickOnOtherOrder) {
    picks.push({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: RES_A,
      status: 'open',
      deletedAt: null,
      pickWave: { id: WAVE_ID },
    })
  }
  const reservationA = {
    id: RES_A,
    tenantId: TENANT,
    organizationId: ORG,
    quantity: '4',
    status: 'active',
    deletedAt: null,
    metadata: {
      allocationState: 'partial',
      allocatedBuckets: [
        {
          balanceId: BAL_A,
          locationId: PACK_LOCATION_ID,
          lotId: null,
          serialNumber: 'SER-1',
          quantity: 1,
          state: 'allocated',
        },
        {
          balanceId: SOURCE_BALANCE,
          locationId: SOURCE_LOCATION,
          lotId: null,
          serialNumber: null,
          quantity: 3,
          state: 'reserved',
        },
      ],
    },
  }
  const reservationB = {
    id: RES_B,
    tenantId: TENANT,
    organizationId: ORG,
    quantity: options.reservationQuantityB ?? '2.5',
    status: 'active',
    deletedAt: null,
    metadata: {
      allocationState: 'allocated',
      allocatedBuckets: [
        {
          balanceId: BAL_B,
          locationId: PACK_LOCATION_ID,
          lotId: LOT_ID,
          serialNumber: null,
          quantity: 2.5,
          state: 'allocated',
        },
      ],
    },
  }
  const balanceA = {
    id: BAL_A,
    tenantId: TENANT,
    organizationId: ORG,
    quantityOnHand: '5',
    quantityAllocated: '1',
    quantityReserved: '2',
    deletedAt: null,
  }
  const balanceB = {
    id: BAL_B,
    tenantId: TENANT,
    organizationId: ORG,
    quantityOnHand: '2.5',
    quantityAllocated: options.allocatedOnB ?? '2.5',
    quantityReserved: '0',
    deletedAt: null,
  }
  const reservations = new Map([[RES_A, reservationA], [RES_B, reservationB]])
  const balances = new Map([[BAL_A, balanceA], [BAL_B, balanceB]])
  const em = {
    persist: jest.fn(),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      const row = { ...data }
      if (entity === InventoryMovement) movements.push(row)
      return row
    }),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(em)),
  }
  em.fork.mockReturnValue(em)

  findOneWithDecryption.mockImplementation((
    _em: unknown,
    entity: unknown,
    where: Record<string, unknown>,
    findOptions?: { lockMode?: unknown },
  ) => {
    if (findOptions?.lockMode) {
      if (entity === PickWave) locks.push('wave')
      if (entity === PackingTask) locks.push('task')
      if (entity === InventoryReservation) locks.push(`reservation:${String(where.id)}`)
      if (entity === InventoryBalance) locks.push(`balance:${String(where.id)}`)
    }
    if (entity === PickWave && where.id === WAVE_ID && where.deletedAt == null) return wave
    if (entity === PackingTask && where.id === TASK_ID && where.deletedAt == null) return task
    if (entity === Warehouse && where.id === WAREHOUSE_ID && where.deletedAt == null) return warehouse
    if (entity === WarehouseLocation && where.id === PACK_LOCATION_ID && where.deletedAt == null) return location
    if (entity === InventoryReservation && where.deletedAt == null) return reservations.get(String(where.id)) ?? null
    if (entity === InventoryBalance && where.deletedAt == null) return balances.get(String(where.id)) ?? null
    if (entity === InventoryMovement && typeof where.idempotencyKey === 'string') {
      return movements.find((movement) => movement.idempotencyKey === where.idempotencyKey && movement.deletedAt == null) ?? null
    }
    return null
  })
  findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown> = {}) => {
    if (entity === PackingTaskLine) {
      return lines.filter((line) => {
        const taskId = typeof line.packingTask === 'string' ? line.packingTask : line.packingTask.id
        return taskId === where.packingTask
      })
    }
    if (entity === PickTask && where.pickWave === WAVE_ID) return picks
    if (entity === PickTask && where.id && typeof where.id === 'object') {
      const ids = (where.id as { $in?: string[] }).$in ?? []
      return picks.filter((pick) => ids.includes(pick.id) && pick.deletedAt == null)
    }
    if (entity === PackingTask && where.pickWave === WAVE_ID) {
      return options.extraOpenPacking ? [task, extraPacking] : [task]
    }
    return []
  })

  return { em, wave, task, lines, reservationA, reservationB, balanceA, balanceB, movements, locks, extraPacking }
}

function createCtx(em: ReturnType<typeof createStore>['em'], grants: string[]) {
  return {
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') {
          return {
            userHasAllFeatures: async (_userId: string, required: string[]) =>
              required.every((feature) => grants.includes(feature)),
          }
        }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

function scoped(extra: Record<string, unknown> = {}) {
  return { tenantId: TENANT, organizationId: ORG, id: TASK_ID, ...extra }
}

describe('wms packing ship', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../packing-tasks')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    ;(emitWmsEvent as jest.Mock).mockClear()
  })

  it('ships packed lines, fulfills a zero reservation, and completes the wave', async () => {
    const store = createStore()
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    expect(ship.isUndoable).toBe(false)

    const result = await ship.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never)

    expect(result.status).toBe('shipped')
    expect(result.movementIds).toHaveLength(2)
    expect(store.task.status).toBe('shipped')
    expect(store.task.labelStatus).toBe('printed')
    expect(store.wave.status).toBe('completed')
    expect(store.locks).toEqual([
      'wave',
      'task',
      `reservation:${RES_A}`,
      `reservation:${RES_B}`,
      `balance:${BAL_A}`,
      `balance:${BAL_B}`,
    ])
    expect(store.balanceA).toMatchObject({ quantityOnHand: '4', quantityAllocated: '0', quantityReserved: '2' })
    expect(store.balanceB).toMatchObject({ quantityOnHand: '0', quantityAllocated: '0', quantityReserved: '0' })
    expect(store.reservationA.status).toBe('active')
    expect(store.reservationA.quantity).toBe('3')
    expect(store.reservationA.metadata).toMatchObject({
      allocationState: 'reserved',
      allocatedBuckets: [
        {
          balanceId: SOURCE_BALANCE,
          locationId: SOURCE_LOCATION,
          quantity: 3,
          state: 'reserved',
        },
      ],
    })
    expect(store.reservationB.status).toBe('fulfilled')
    expect(store.reservationB.quantity).toBe('0')
    expect(store.reservationB.metadata).toMatchObject({ allocationState: 'reserved', allocatedBuckets: [] })
    expect(store.movements).toEqual([
      expect.objectContaining({
        type: 'ship',
        quantity: '2.5',
        referenceType: 'so',
        referenceId: ORDER_ID,
        locationFrom: { id: PACK_LOCATION_ID },
        locationTo: null,
        catalogVariantId: VARIANT_A,
        serialNumber: null,
        metadata: { packingTaskId: TASK_ID },
        idempotencyKey: `ship:${TASK_ID}:${LINE_A}`,
      }),
      expect.objectContaining({
        type: 'ship',
        quantity: '1',
        catalogVariantId: VARIANT_B,
        serialNumber: 'SER-1',
        idempotencyKey: `ship:${TASK_ID}:${LINE_B}`,
      }),
    ])
    expect(result.movementIds).toEqual(store.movements.map((movement) => movement.id))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.packing.shipped', expect.objectContaining({
      packingTaskId: TASK_ID,
      salesShipmentId: SHIPMENT_ID,
      salesOrderId: ORDER_ID,
      movementIds: result.movementIds,
    }))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_wave.completed', expect.objectContaining({
      pickWaveId: WAVE_ID,
      warehouseId: WAREHOUSE_ID,
      pickTaskCount: 2,
      shippedPackingTaskCount: 1,
    }))

    const replay = await ship.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never)
    expect(replay).toEqual(result)
    expect(store.balanceB.quantityOnHand).toBe('0')
    expect(store.em.flush).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledTimes(2)
  })

  it('keeps the wave in progress when another order still has an open pick', async () => {
    const store = createStore({ openPickOnOtherOrder: true })
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    await ship.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never)
    expect(store.task.status).toBe('shipped')
    expect(store.wave.status).toBe('in_progress')
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.pick_wave.completed', expect.anything())
  })

  it('keeps the wave in progress while another packing task is open', async () => {
    const store = createStore({ extraOpenPacking: true })
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    await ship.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never)
    expect(store.wave.status).toBe('in_progress')
    expect(store.extraPacking.status).toBe('open')
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.pick_wave.completed', expect.anything())
  })

  it('returns 409 shipment_link_missing and leaves balances unchanged', async () => {
    const store = createStore({ salesShipmentId: null })
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    await expect(
      ship.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'shipment_link_missing' } })
    expect(store.task.status).toBe('done')
    expect(store.balanceA).toMatchObject({ quantityOnHand: '5', quantityAllocated: '1', quantityReserved: '2' })
    expect(store.balanceB).toMatchObject({ quantityOnHand: '2.5', quantityAllocated: '2.5', quantityReserved: '0' })
    expect(store.reservationA.quantity).toBe('4')
    expect(store.reservationB.quantity).toBe('2.5')
    expect(store.reservationB.status).toBe('active')
    expect(store.movements).toEqual([])
    expect(store.em.flush).not.toHaveBeenCalled()
    expect(store.em.persist).not.toHaveBeenCalled()
    expect(emitWmsEvent).not.toHaveBeenCalled()
  })

  it('refuses a task that is not done and an inactive pack location without writing', async () => {
    const open = createStore({ status: 'in_progress' })
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    await expect(
      ship.execute(scoped(), createCtx(open.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'packing_not_done' } })
    expect(open.em.flush).not.toHaveBeenCalled()

    const inactive = createStore({ locationActive: false })
    await expect(
      ship.execute(scoped(), createCtx(inactive.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'pack_location_missing' } })
    expect(inactive.balanceB.quantityOnHand).toBe('2.5')
    expect(inactive.em.flush).not.toHaveBeenCalled()
    expect(emitWmsEvent).not.toHaveBeenCalled()
  })

  it('returns 409 insufficient_stock and leaves the pack balance unchanged', async () => {
    const store = createStore({ allocatedOnB: '0' })
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    await expect(
      ship.execute(scoped(), createCtx(store.em, ['wms.manage_packing']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })
    expect(store.balanceB).toMatchObject({ quantityOnHand: '2.5', quantityAllocated: '0', quantityReserved: '0' })
    expect(store.balanceA).toMatchObject({ quantityOnHand: '5', quantityAllocated: '1' })
    expect(store.reservationB.quantity).toBe('2.5')
    expect(store.reservationB.status).toBe('active')
    expect(store.task.status).toBe('done')
    expect(store.movements).toEqual([])
    expect(store.em.flush).not.toHaveBeenCalled()
  })

  it('returns 404 for a missing task and 403 without the packing feature', async () => {
    const store = createStore()
    const ship = commandRegistry.get('wms.packing-tasks.ship')!
    await expect(
      ship.execute(
        { ...scoped(), id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
        createCtx(store.em, ['wms.manage_packing']) as never,
      ),
    ).rejects.toMatchObject({ status: 404, body: { error: 'Packing task not found.' } })
    await expect(
      ship.execute(scoped(), createCtx(store.em, ['wms.view']) as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(store.em.flush).not.toHaveBeenCalled()
  })
})
