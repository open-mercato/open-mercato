/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  InventoryBalance,
  InventoryLot,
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
const RESERVATION_ID = '77777777-7777-4777-8777-777777777777'
const BALANCE_ID = '88888888-8888-4888-8888-888888888888'
const VARIANT_ID = '99999999-9999-4999-8999-999999999999'
const LOCATION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const LOT_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const TASK_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const OTHER_WAVE = '55555555-5555-4555-8555-555555555556'
const OTHER_ORDER = '66666666-6666-4666-8666-666666666667'
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const BUCKET_RECEIVED_AT = new Date('2024-03-01T00:00:00.000Z')
const OTHER_LOCATION_RECEIVED_AT = new Date('2020-01-01T00:00:00.000Z')
const OTHER_USER = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'

function createStore(overrides: {
  packLocationId?: string | null
  assignedTo?: string | null
  status?: string
  orderCancelledAt?: Date | null
  quantityOnHand?: string
  quantityAllocated?: string
  quantityReserved?: string
  grants?: string[]
  extraTasks?: Array<Record<string, unknown>>
} = {}) {
  const warehouse = {
    id: WAREHOUSE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
    packLocationId: overrides.packLocationId === undefined ? PACK_LOCATION_ID : overrides.packLocationId,
  }
  const location = {
    id: PACK_LOCATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
    type: 'staging',
    isActive: true,
    code: 'PACK',
    warehouse: { id: WAREHOUSE_ID },
  }
  const sourceLocation = {
    id: LOCATION_A,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
    type: 'bin',
    isActive: true,
    code: 'A-01',
    warehouse: { id: WAREHOUSE_ID },
  }
  const lot = {
    id: LOT_ID,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
    catalogVariantId: VARIANT_ID,
    lotNumber: 'LOT-1',
    expiresAt: null,
  }
  const source = {
    id: BALANCE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    deletedAt: null,
    warehouse: { id: WAREHOUSE_ID },
    location: { id: LOCATION_A },
    catalogVariantId: VARIANT_ID,
    lot: null,
    serialNumber: null,
    quantityOnHand: overrides.quantityOnHand ?? '5',
    quantityReserved: overrides.quantityReserved ?? '0',
    quantityAllocated: overrides.quantityAllocated ?? '5',
  }
  const balances = new Map<string, Record<string, unknown>>([[BALANCE_ID, source]])
  const reservation = {
    id: RESERVATION_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    catalogVariantId: VARIANT_ID,
    sourceType: 'order',
    sourceId: ORDER_ID,
    status: 'active',
    orderCancelledAt: overrides.orderCancelledAt ?? null,
    quantity: '5',
    deletedAt: null,
    metadata: {
      allocatedBuckets: [
        {
          balanceId: BALANCE_ID,
          locationId: LOCATION_A,
          lotId: null,
          serialNumber: null,
          quantity: 5,
          state: 'allocated',
        },
      ],
      allocationState: 'allocated',
    } as Record<string, unknown>,
  }
  const wave = {
    id: WAVE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    name: 'Morning',
    status: 'released',
    priority: 0,
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  }
  const task = {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    warehouse: { id: WAREHOUSE_ID },
    reservationId: RESERVATION_ID,
    sourceBalanceId: BALANCE_ID,
    salesOrderId: ORDER_ID,
    catalogVariantId: VARIANT_ID,
    sourceLocationId: LOCATION_A,
    packLocationId: PACK_LOCATION_ID,
    lotId: null,
    serialNumber: null,
    quantityRequested: '5',
    quantityPicked: '0',
    zeroShortResult: null as Record<string, unknown> | null,
    movementAttempt: 1,
    status: overrides.status ?? 'open',
    assignedTo: overrides.assignedTo === undefined ? USER_ID : overrides.assignedTo,
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  }
  const movements: Array<Record<string, unknown>> = []
  const packingTasks: Array<Record<string, unknown>> = []
  const packingLines: Array<Record<string, unknown>> = []
  const extraTasks = overrides.extraTasks ?? []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn((record: Record<string, unknown>) => {
      if (record.type === 'pick') movements.push(record)
      if (record.labelStatus !== undefined) packingTasks.push(record)
      if (record.pickTaskId) packingLines.push(record)
      if (record.quantityOnHand !== undefined && record.id && !balances.has(String(record.id))) {
        balances.set(String(record.id), record)
      }
    }),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(em)),
  }
  em.fork.mockReturnValue(em)

  findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === PickWave && where.id === WAVE_ID) return wave
    if (entity === PickTask && typeof where.id === 'string') {
      return [task, ...extraTasks].find((item) => item.id === where.id && item.deletedAt == null) ?? null
    }
    if (entity === Warehouse && where.id === WAREHOUSE_ID) return warehouse
    if (entity === WarehouseLocation && where.id === PACK_LOCATION_ID) return location
    if (entity === WarehouseLocation && where.code === 'A-01') return sourceLocation
    if (entity === WarehouseLocation && where.code === 'PACK') return location
    if (entity === InventoryLot && where.lotNumber === 'LOT-1') return lot
    if (entity === InventoryReservation && where.id === RESERVATION_ID) return reservation
    if (entity === PackingTask && typeof where.id === 'string') {
      return packingTasks.find((item) => item.id === where.id && item.deletedAt == null) ?? null
    }
    if (entity === InventoryBalance && typeof where.id === 'string') return balances.get(where.id) ?? null
    if (entity === InventoryBalance && where.location) {
      return [...balances.values()].find((balance) => {
        const locationId = typeof balance.location === 'string'
          ? balance.location
          : (balance.location as { id?: string } | null)?.id
        return locationId === where.location && balance.catalogVariantId === where.catalogVariantId
      }) ?? null
    }
    if (entity === InventoryMovement && Array.isArray(where.$or)) {
      const locationMatched = where.$or.some((clause: Record<string, unknown>) =>
        clause.locationFrom === LOCATION_A || clause.locationTo === LOCATION_A,
      )
      if (
        locationMatched
        && where.warehouse === WAREHOUSE_ID
        && where.catalogVariantId === VARIANT_ID
        && where.lot == null
        && where.serialNumber == null
      ) {
        return { receivedAt: BUCKET_RECEIVED_AT }
      }
      return { receivedAt: OTHER_LOCATION_RECEIVED_AT }
    }
    if (entity === InventoryMovement && typeof where.idempotencyKey === 'string') {
      return movements.find((movement) => movement.idempotencyKey === where.idempotencyKey) ?? null
    }
    return null
  })
  findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Record<string, unknown> = {}) => {
    if (entity === InventoryReservation) {
      if (typeof where.sourceId === 'string' && where.sourceId !== reservation.sourceId) return []
      if (typeof where.status === 'string' && reservation.status !== where.status) return []
      return [reservation]
    }
    if (entity === PickTask) {
      let listed = [task, ...extraTasks].filter((item) => item.deletedAt == null)
      const status = where.status
      if (status && typeof status === 'object' && Array.isArray((status as { $in?: string[] }).$in)) {
        const allowed = (status as { $in: string[] }).$in
        listed = listed.filter((item) => allowed.includes(String(item.status)))
      }
      if (typeof where.salesOrderId === 'string') {
        listed = listed.filter((item) => item.salesOrderId === where.salesOrderId)
      }
      if (typeof where.reservationId === 'string') {
        listed = listed.filter((item) => item.reservationId === where.reservationId)
      }
      if (typeof where.pickWave === 'string') {
        listed = listed.filter((item) => {
          const waveId = typeof item.pickWave === 'string' ? item.pickWave : (item.pickWave as { id?: string } | null)?.id
          return waveId === where.pickWave
        })
      }
      return listed
    }
    if (entity === PackingTask) {
      const waveFilter = typeof where.pickWave === 'string' ? where.pickWave : null
      return packingTasks.filter((item) => {
        if (item.deletedAt != null) return false
        if (!waveFilter) return true
        const waveId = typeof item.pickWave === 'string' ? item.pickWave : (item.pickWave as { id?: string } | null)?.id
        return waveId === waveFilter
      })
    }
    if (entity === PackingTaskLine) {
      const packingFilter = typeof where.packingTask === 'string' ? where.packingTask : null
      return packingLines.filter((line) => {
        if (line.deletedAt != null) return false
        if (!packingFilter) return true
        const taskId = typeof line.packingTask === 'string'
          ? line.packingTask
          : (line.packingTask as { id?: string } | null)?.id
        return taskId === packingFilter
      })
    }
    return []
  })

  return {
    em,
    wave,
    task,
    reservation,
    source,
    balances,
    movements,
    packingTasks,
    packingLines,
    grants: overrides.grants ?? ['wms.manage_pick_waves'],
  }
}

function siblingPick(overrides: Record<string, unknown> = {}) {
  return {
    id: TASK_2,
    tenantId: TENANT,
    organizationId: ORG,
    pickWave: { id: WAVE_ID },
    warehouse: { id: WAREHOUSE_ID },
    reservationId: RESERVATION_ID,
    sourceBalanceId: BALANCE_ID,
    salesOrderId: ORDER_ID,
    catalogVariantId: VARIANT_ID,
    sourceLocationId: LOCATION_A,
    packLocationId: PACK_LOCATION_ID,
    lotId: null,
    serialNumber: null,
    quantityRequested: '4',
    quantityPicked: '0',
    status: 'open',
    deletedAt: null,
    ...overrides,
  }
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

describe('pick task assign, start, confirm, and short', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../pick-tasks')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    ;(emitWmsEvent as jest.Mock).mockClear()
  })

  it('assigns an open task and rejects a task that has already started', async () => {
    const store = createStore()
    const assign = commandRegistry.get('wms.pick-tasks.assign')!
    await assign.execute(scoped({ assignedTo: OTHER_USER }), createCtx(store.em, store.grants) as never)
    expect(store.task.assignedTo).toBe(OTHER_USER)
    expect(store.task.status).toBe('open')

    store.task.status = 'in_progress'
    await expect(
      assign.execute(scoped({ assignedTo: USER_ID }), createCtx(store.em, store.grants) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'pick_not_open' } })
  })

  it('lets the assignee start and rejects an unassigned picker', async () => {
    const store = createStore({ grants: ['wms.execute_picks'] })
    const start = commandRegistry.get('wms.pick-tasks.start')!
    await start.execute(scoped(), createCtx(store.em, ['wms.execute_picks']) as never)
    expect(store.task.status).toBe('in_progress')
    expect(store.wave.status).toBe('in_progress')
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_task.started', expect.objectContaining({
      pickTaskId: TASK_ID,
      assignedTo: USER_ID,
    }))

    const unassigned = createStore({ assignedTo: null, grants: ['wms.execute_picks'] })
    await expect(
      start.execute(scoped(), createCtx(unassigned.em, ['wms.execute_picks']) as never),
    ).rejects.toBeInstanceOf(CrudHttpError)
    await expect(
      start.execute(scoped(), createCtx(unassigned.em, ['wms.execute_picks']) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'pick_not_assigned' } })
  })

  it('lets a wave manager start an unassigned task', async () => {
    const store = createStore({ assignedTo: null })
    await commandRegistry.get('wms.pick-tasks.start')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    expect(store.task.status).toBe('in_progress')
  })

  it('relocates the full quantity onto the pack location and replays the same movement', async () => {
    const store = createStore()
    const confirm = commandRegistry.get('wms.pick-tasks.confirm')!
    const ctx = createCtx(store.em, store.grants)
    const first = await confirm.execute(scoped(), ctx as never) as { movementId: string; status: string }
    expect(first.status).toBe('done')
    expect(store.task.status).toBe('done')
    expect(store.task.quantityPicked).toBe('5')
    expect(store.source.quantityOnHand).toBe('0')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.source.quantityReserved).toBe('0')
    const pack = [...store.balances.values()].find((balance) => balance.id !== BALANCE_ID)
    expect(pack).toEqual(expect.objectContaining({
      quantityOnHand: '5',
      quantityAllocated: '5',
      quantityReserved: '0',
    }))
    const buckets = (store.reservation.metadata.allocatedBuckets as Array<Record<string, unknown>>)
    expect(buckets).toEqual([
      expect.objectContaining({
        balanceId: pack?.id,
        locationId: PACK_LOCATION_ID,
        quantity: 5,
        state: 'allocated',
      }),
    ])
    expect(store.reservation.quantity).toBe('5')
    expect(store.movements).toHaveLength(1)
    expect(store.movements[0]).toEqual(expect.objectContaining({
      type: 'pick',
      referenceType: 'so',
      referenceId: ORDER_ID,
      idempotencyKey: `pick-confirm:${TASK_ID}:1`,
      receivedAt: BUCKET_RECEIVED_AT,
    }))
    expect(store.wave.status).toBe('in_progress')

    const second = await confirm.execute(scoped(), ctx as never) as { movementId: string }
    expect(second.movementId).toBe(first.movementId)
    expect(store.movements).toHaveLength(1)
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_task.completed', expect.objectContaining({
      movementId: first.movementId,
      quantity: '5',
    }))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.packing.created', expect.objectContaining({
      pickWaveId: WAVE_ID,
      salesOrderId: ORDER_ID,
    }))
    expect(store.packingTasks).toHaveLength(1)
    expect(store.packingLines).toEqual([
      expect.objectContaining({ pickTaskId: TASK_ID, quantityPicked: '5', quantityPacked: '0' }),
    ])
    expect(emitWmsEvent).toHaveBeenCalledTimes(2)
  })

  it('rejects a partial quantity on confirm', async () => {
    const store = createStore()
    await expect(
      commandRegistry.get('wms.pick-tasks.confirm')!.execute(
        scoped({ quantityPicked: 2 }),
        createCtx(store.em, store.grants) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'confirm_requires_full_quantity' } })
    expect(store.movements).toHaveLength(0)
    expect(store.source.quantityOnHand).toBe('5')
  })

  it('returns the short remainder to reserved and moves only the picked quantity', async () => {
    const store = createStore()
    const result = await commandRegistry.get('wms.pick-tasks.short')!.execute(
      scoped({ quantityPicked: 2, reason: 'stock_missing' }),
      createCtx(store.em, store.grants) as never,
    ) as { movementId: string; shortQuantity: string; status: string }
    expect(result).toEqual(expect.objectContaining({ status: 'short', shortQuantity: '3' }))
    expect(result.movementId).toEqual(expect.any(String))
    expect(store.source.quantityOnHand).toBe('3')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.source.quantityReserved).toBe('3')
    const pack = [...store.balances.values()].find((balance) => balance.id !== BALANCE_ID)
    expect(pack).toEqual(expect.objectContaining({ quantityOnHand: '2', quantityAllocated: '2' }))
    const buckets = store.reservation.metadata.allocatedBuckets as Array<Record<string, unknown>>
    expect(buckets).toEqual(expect.arrayContaining([
      expect.objectContaining({ balanceId: BALANCE_ID, quantity: 3, state: 'reserved' }),
      expect.objectContaining({ balanceId: pack?.id, locationId: PACK_LOCATION_ID, quantity: 2, state: 'allocated' }),
    ]))
    expect(store.reservation.quantity).toBe('5')
    expect(store.reservation.status).toBe('active')
    expect(store.movements[0]?.idempotencyKey).toBe(`pick-short:${TASK_ID}:2:1`)

    const replay = await commandRegistry.get('wms.pick-tasks.short')!.execute(
      scoped({ quantityPicked: 2 }),
      createCtx(store.em, store.grants) as never,
    ) as { movementId: string }
    expect(replay.movementId).toBe(result.movementId)
    expect(store.movements).toHaveLength(1)
  })

  it('releases the short remainder when the order is already cancelled', async () => {
    const store = createStore({ orderCancelledAt: new Date('2026-12-04T01:00:00.000Z') })
    const result = await commandRegistry.get('wms.pick-tasks.short')!.execute(
      scoped({ quantityPicked: 2 }),
      createCtx(store.em, store.grants) as never,
    ) as { shortQuantity: string }
    expect(result.shortQuantity).toBe('3')
    expect(store.source.quantityOnHand).toBe('3')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.reservation.quantity).toBe('2')
    const buckets = store.reservation.metadata.allocatedBuckets as Array<Record<string, unknown>>
    expect(buckets.every((bucket) => bucket.state === 'allocated')).toBe(true)
    expect(buckets.some((bucket) => bucket.quantity === 3 && bucket.state === 'reserved')).toBe(false)
  })

  it('records a zero short without a movement and replays that response', async () => {
    const store = createStore()
    const short = commandRegistry.get('wms.pick-tasks.short')!
    const ctx = createCtx(store.em, store.grants)
    const first = await short.execute(scoped({ quantityPicked: 0 }), ctx as never) as { movementId: string | null; shortQuantity: string }
    expect(first).toEqual({ ok: true, status: 'short', shortQuantity: '5', movementId: null })
    expect(store.movements).toHaveLength(0)
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.source.quantityReserved).toBe('5')
    expect(store.wave.status).toBe('completed')
    expect(store.packingTasks).toHaveLength(0)
    const second = await short.execute(scoped({ quantityPicked: 0 }), ctx as never)
    expect(second).toEqual(first)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
  })

  it('rejects a short that covers the whole task', async () => {
    const store = createStore()
    await expect(
      commandRegistry.get('wms.pick-tasks.short')!.execute(
        scoped({ quantityPicked: 5 }),
        createCtx(store.em, store.grants) as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'short_quantity_out_of_range' } })
    expect(store.task.status).toBe('open')
  })

  it('rejects confirm when the pack location is unset', async () => {
    const store = createStore({ packLocationId: null })
    await expect(
      commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(store.em, store.grants) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'pack_location_missing' } })
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.task.status).toBe('open')
  })

  it('rejects a scan that does not match the task source and writes nothing', async () => {
    const wrongLocation = createStore()
    await expect(
      commandRegistry.get('wms.pick-tasks.confirm')!.execute(
        scoped({ locationCode: 'NO-SUCH' }),
        createCtx(wrongLocation.em, wrongLocation.grants) as never,
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'location_mismatch' } })
    expect(wrongLocation.task.status).toBe('open')
    expect(wrongLocation.movements).toHaveLength(0)
    expect(wrongLocation.source.quantityOnHand).toBe('5')

    const wrongLot = createStore()
    wrongLot.task.lotId = LOT_ID
    await expect(
      commandRegistry.get('wms.pick-tasks.short')!.execute(
        scoped({ quantityPicked: 1, lotNumber: 'OTHER-LOT' }),
        createCtx(wrongLot.em, wrongLot.grants) as never,
      ),
    ).rejects.toMatchObject({ status: 409, body: { error: 'lot_mismatch' } })
    expect(wrongLot.task.status).toBe('open')
    expect(wrongLot.movements).toHaveLength(0)
  })

  it('accepts a location and lot scan that resolve to the task source', async () => {
    const store = createStore()
    store.task.lotId = LOT_ID
    const result = await commandRegistry.get('wms.pick-tasks.confirm')!.execute(
      scoped({ locationCode: 'A-01', lotNumber: 'LOT-1' }),
      createCtx(store.em, store.grants) as never,
    ) as { status: string }
    expect(result.status).toBe('done')
    expect(store.task.status).toBe('done')
    expect(store.movements).toHaveLength(1)
  })

  it('rejects confirm when the source bucket cannot cover the allocated quantity', async () => {
    const store = createStore({ quantityAllocated: '1' })
    await expect(
      commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(store.em, store.grants) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'insufficient_stock' } })
    expect(store.movements).toHaveLength(0)
    expect(store.task.status).toBe('open')
  })

  it('creates one packing task for this wave and order when the last pick finishes', async () => {
    const waiting = createStore({ extraTasks: [siblingPick()] })
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(waiting.em, waiting.grants) as never)
    expect(waiting.task.status).toBe('done')
    expect(waiting.packingTasks).toHaveLength(0)

    const finished = createStore({
      extraTasks: [siblingPick({ status: 'done', quantityPicked: '4' })],
    })
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(finished.em, finished.grants) as never)
    expect(finished.packingTasks).toHaveLength(1)
    expect(finished.packingTasks[0]).toEqual(expect.objectContaining({
      salesOrderId: ORDER_ID,
      packLocationId: PACK_LOCATION_ID,
      status: 'open',
      labelStatus: 'none',
    }))
    expect(finished.packingLines.map((line) => line.pickTaskId).sort()).toEqual([TASK_2, TASK_ID].sort())
    expect(finished.wave.status).toBe('in_progress')
  })

  it('does not insert a second packing task when this wave already has one for the order', async () => {
    const store = createStore()
    store.packingTasks.push({
      id: 'existing-pack',
      salesOrderId: ORDER_ID,
      status: 'open',
      deletedAt: null,
      pickWave: { id: WAVE_ID },
    })
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    expect(store.packingTasks).toEqual([
      expect.objectContaining({ id: 'existing-pack' }),
    ])
    expect(store.packingLines).toHaveLength(0)
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.packing.created', expect.anything())
  })

  it('packs this wave without waiting for another wave or another order', async () => {
    const store = createStore({
      extraTasks: [
        siblingPick({ id: 'other-wave-pick', pickWave: { id: OTHER_WAVE }, status: 'open', salesOrderId: ORDER_ID }),
        siblingPick({ id: 'other-order-pick', salesOrderId: OTHER_ORDER, status: 'open' }),
      ],
    })
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    expect(store.packingTasks).toHaveLength(1)
    expect(store.packingLines).toEqual([
      expect.objectContaining({ pickTaskId: TASK_ID, quantityPicked: '5' }),
    ])
    expect(store.wave.status).toBe('in_progress')
  })

  it('cancels an open pick, returns it to reserved, and packs the quantity already picked', async () => {
    const store = createStore({
      extraTasks: [siblingPick({ status: 'short', quantityPicked: '2' })],
    })
    await commandRegistry.get('wms.pick-tasks.cancel')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    expect(store.task.status).toBe('cancelled')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.source.quantityReserved).toBe('5')
    expect(store.packingTasks).toHaveLength(1)
    expect(store.packingLines).toEqual([
      expect.objectContaining({ pickTaskId: TASK_2, quantityPicked: '2', quantityPacked: '0' }),
    ])
    expect(store.wave.status).toBe('in_progress')
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_task.cancelled', expect.objectContaining({ pickTaskId: TASK_ID }))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.packing.created', expect.objectContaining({ salesOrderId: ORDER_ID }))

    const started = createStore({ status: 'in_progress' })
    await expect(
      commandRegistry.get('wms.pick-tasks.cancel')!.execute(scoped(), createCtx(started.em, started.grants) as never),
    ).rejects.toMatchObject({ status: 409, body: { error: 'pick_cancel_requires_open' } })
    expect(started.task.status).toBe('in_progress')
    expect(started.packingTasks).toHaveLength(0)
    expect(started.source.quantityAllocated).toBe('5')
  })

  it('cancels the only open pick without a packing task and completes the wave as cancelled', async () => {
    const store = createStore()
    await commandRegistry.get('wms.pick-tasks.cancel')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    expect(store.task.status).toBe('cancelled')
    expect(store.packingTasks).toHaveLength(0)
    expect(store.wave.status).toBe('cancelled')
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.packing.created', expect.anything())
  })

  function undo(store: ReturnType<typeof createStore>, commandId: string, extra: Record<string, unknown> = {}) {
    return commandRegistry.get(commandId)!.undo!({
      input: scoped(extra),
      ctx: createCtx(store.em, store.grants) as never,
      logEntry: { resourceId: TASK_ID, tenantId: TENANT, organizationId: ORG },
    })
  }

  it('undoes a confirm while packing is open and lets the next confirm write a new movement', async () => {
    const store = createStore()
    const ctx = createCtx(store.em, store.grants)
    const first = await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), ctx as never) as { movementId: string }
    const original = store.movements[0]
    await undo(store, 'wms.pick-tasks.confirm')
    expect(store.task.status).toBe('open')
    expect(store.task.quantityPicked).toBe('0')
    expect(store.task.movementAttempt).toBe(2)
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.source.quantityAllocated).toBe('5')
    expect(store.source.quantityReserved).toBe('0')
    const pack = [...store.balances.values()].find((balance) => balance.id !== BALANCE_ID)
    expect(pack).toEqual(expect.objectContaining({ quantityOnHand: '0', quantityAllocated: '0' }))
    expect(store.movements).toHaveLength(2)
    expect(store.movements[0]).toBe(original)
    expect(store.movements[1]).toEqual(expect.objectContaining({
      type: 'pick',
      idempotencyKey: `pick-undo:${TASK_ID}:1`,
      locationFrom: { id: PACK_LOCATION_ID },
      locationTo: { id: LOCATION_A },
      receivedAt: BUCKET_RECEIVED_AT,
    }))
    expect(store.packingTasks[0]?.deletedAt).toEqual(expect.any(Date))
    expect(store.packingLines[0]?.deletedAt).toEqual(expect.any(Date))
    expect(store.wave.status).toBe('released')
    const buckets = store.reservation.metadata.allocatedBuckets as Array<Record<string, unknown>>
    expect(buckets).toEqual([
      expect.objectContaining({ balanceId: BALANCE_ID, quantity: 5, state: 'allocated' }),
    ])

    const second = await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), ctx as never) as { movementId: string }
    expect(second.movementId).not.toBe(first.movementId)
    expect(store.movements.map((movement) => movement.idempotencyKey)).toEqual([
      `pick-confirm:${TASK_ID}:1`,
      `pick-undo:${TASK_ID}:1`,
      `pick-confirm:${TASK_ID}:2`,
    ])
    expect(store.packingTasks.filter((packing) => packing.deletedAt == null)).toHaveLength(1)
  })

  it('undoes a short while the remainder is still reserved and keeps the first movement', async () => {
    const store = createStore()
    const first = await commandRegistry.get('wms.pick-tasks.short')!.execute(
      scoped({ quantityPicked: 2 }),
      createCtx(store.em, store.grants) as never,
    ) as { movementId: string }
    await undo(store, 'wms.pick-tasks.short', { quantityPicked: 2 })
    expect(store.task.status).toBe('open')
    expect(store.task.quantityPicked).toBe('0')
    expect(store.task.movementAttempt).toBe(2)
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.source.quantityAllocated).toBe('5')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.movements).toHaveLength(2)
    expect(store.movements[0]?.id).toBe(first.movementId)
    expect(store.packingTasks[0]?.deletedAt).toEqual(expect.any(Date))
    const buckets = store.reservation.metadata.allocatedBuckets as Array<Record<string, unknown>>
    expect(buckets).toEqual([
      expect.objectContaining({ balanceId: BALANCE_ID, locationId: LOCATION_A, quantity: 5, state: 'allocated' }),
    ])
  })

  it('undoes a zero short without a compensating movement', async () => {
    const store = createStore()
    await commandRegistry.get('wms.pick-tasks.short')!.execute(
      scoped({ quantityPicked: 0 }),
      createCtx(store.em, store.grants) as never,
    )
    await undo(store, 'wms.pick-tasks.short', { quantityPicked: 0 })
    expect(store.movements).toHaveLength(0)
    expect(store.task.status).toBe('open')
    expect(store.task.movementAttempt).toBe(2)
    expect(store.task.zeroShortResult).toBeNull()
    expect(store.source.quantityAllocated).toBe('5')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.wave.status).toBe('released')
  })

  it('blocks short undo when the reserved remainder is no longer on the source', async () => {
    const store = createStore()
    await commandRegistry.get('wms.pick-tasks.short')!.execute(
      scoped({ quantityPicked: 2 }),
      createCtx(store.em, store.grants) as never,
    )
    store.source.quantityReserved = '0'
    const buckets = store.reservation.metadata.allocatedBuckets as Array<Record<string, unknown>>
    const reserved = buckets.find((bucket) => bucket.state === 'reserved')
    if (reserved) reserved.state = 'allocated'
    await expect(undo(store, 'wms.pick-tasks.short', { quantityPicked: 2 })).rejects.toMatchObject({
      status: 409,
      body: { error: 'pick_undo_blocked' },
    })
    expect(store.task.status).toBe('short')
    expect(store.task.movementAttempt).toBe(1)
    expect(store.movements).toHaveLength(1)
    expect(store.packingTasks[0]?.deletedAt ?? null).toBeNull()
    expect(store.source.quantityOnHand).toBe('3')
    expect(store.source.quantityReserved).toBe('0')
  })

  it('blocks confirm undo when packing is done or the order is cancelled', async () => {
    const packed = createStore()
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(packed.em, packed.grants) as never)
    packed.packingTasks[0]!.status = 'done'
    await expect(undo(packed, 'wms.pick-tasks.confirm')).rejects.toMatchObject({
      status: 409,
      body: { error: 'pick_undo_blocked' },
    })
    expect(packed.task.status).toBe('done')
    expect(packed.task.movementAttempt).toBe(1)
    expect(packed.movements).toHaveLength(1)
    expect(packed.packingTasks[0]?.deletedAt ?? null).toBeNull()
    expect(packed.source.quantityOnHand).toBe('0')

    const cancelled = createStore()
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(cancelled.em, cancelled.grants) as never)
    cancelled.reservation.orderCancelledAt = new Date('2026-12-04T02:00:00.000Z')
    await expect(undo(cancelled, 'wms.pick-tasks.confirm')).rejects.toMatchObject({
      status: 409,
      body: { error: 'pick_undo_blocked' },
    })
    expect(cancelled.task.status).toBe('done')
    expect(cancelled.packingTasks[0]?.status).toBe('open')
    expect(cancelled.packingTasks[0]?.deletedAt ?? null).toBeNull()
    expect(cancelled.source.quantityOnHand).toBe('0')
    const pack = [...cancelled.balances.values()].find((balance) => balance.id !== BALANCE_ID)
    expect(pack).toEqual(expect.objectContaining({ quantityOnHand: '5', quantityAllocated: '5' }))
  })

  it('undoes a cancel while packing is open and reallocates the source bucket', async () => {
    const store = createStore({
      extraTasks: [siblingPick({ status: 'done', quantityPicked: '4' })],
    })
    await commandRegistry.get('wms.pick-tasks.cancel')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    expect(store.packingTasks).toHaveLength(1)
    await undo(store, 'wms.pick-tasks.cancel')
    expect(store.task.status).toBe('open')
    expect(store.task.quantityPicked).toBe('0')
    expect(store.task.movementAttempt).toBe(1)
    expect(store.source.quantityAllocated).toBe('5')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.movements).toHaveLength(0)
    expect(store.packingTasks[0]?.deletedAt).toEqual(expect.any(Date))
    expect(store.packingLines[0]?.deletedAt).toEqual(expect.any(Date))
    expect(store.wave.status).toBe('released')
  })

  it('blocks cancel undo when the cancelled quantity is no longer reserved', async () => {
    const store = createStore({
      extraTasks: [siblingPick({ status: 'short', quantityPicked: '2' })],
    })
    await commandRegistry.get('wms.pick-tasks.cancel')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    store.source.quantityReserved = '1'
    await expect(undo(store, 'wms.pick-tasks.cancel')).rejects.toMatchObject({
      status: 409,
      body: { error: 'pick_undo_blocked' },
    })
    expect(store.task.status).toBe('cancelled')
    expect(store.packingTasks[0]?.deletedAt ?? null).toBeNull()
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.wave.status).toBe('in_progress')
  })

  it('leaves another wave packing task in place when this wave undo deletes its own', async () => {
    const store = createStore()
    store.packingTasks.push({
      id: 'other-wave-pack',
      salesOrderId: ORDER_ID,
      status: 'done',
      deletedAt: null,
      pickWave: { id: OTHER_WAVE },
    })
    await commandRegistry.get('wms.pick-tasks.confirm')!.execute(scoped(), createCtx(store.em, store.grants) as never)
    await undo(store, 'wms.pick-tasks.confirm')
    expect(store.packingTasks.find((packing) => packing.id === 'other-wave-pack')).toEqual(expect.objectContaining({
      status: 'done',
      deletedAt: null,
    }))
    expect(store.packingTasks.find((packing) => packing.id !== 'other-wave-pack')?.deletedAt).toEqual(expect.any(Date))
  })

  it('cancels an open pick and releases its reserved quantity when the sales order is cancelled', async () => {
    const store = createStore()
    const input = { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID }
    await commandRegistry.get('wms.pick-tasks.apply-order-cancellation')!.execute(
      input,
      createCtx(store.em, store.grants) as never,
    )

    expect(store.task.status).toBe('cancelled')
    expect(store.reservation.status).toBe('released')
    expect(store.reservation.orderCancelledAt).toEqual(expect.any(Date))
    expect(store.reservation.quantity).toBe('0')
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.packingTasks).toHaveLength(0)
    expect(store.movements).toHaveLength(0)
    expect(store.wave.status).toBe('cancelled')
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_task.cancelled', expect.objectContaining({ pickTaskId: TASK_ID }))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.inventory.released', expect.objectContaining({ reservationId: RESERVATION_ID }))
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.packing.created', expect.anything())

    ;(emitWmsEvent as jest.Mock).mockClear()
    await commandRegistry.get('wms.pick-tasks.apply-order-cancellation')!.execute(
      input,
      createCtx(store.em, store.grants) as never,
    )
    expect(emitWmsEvent).not.toHaveBeenCalled()
    expect(store.source.quantityOnHand).toBe('5')
  })

  it('packs quantity already picked and leaves that stock allocated when a sibling pick is still open', async () => {
    const packBalanceId = '88888888-8888-4888-8888-888888888889'
    const sibling = siblingPick({ quantityRequested: '3' })
    const store = createStore({
      status: 'done',
      quantityAllocated: '3',
      quantityOnHand: '5',
      extraTasks: [sibling],
    })
    store.task.quantityRequested = '2'
    store.task.quantityPicked = '2'
    store.reservation.quantity = '5'
    store.reservation.metadata = {
      allocatedBuckets: [
        {
          balanceId: BALANCE_ID,
          locationId: LOCATION_A,
          lotId: null,
          serialNumber: null,
          quantity: 3,
          state: 'allocated',
        },
        {
          balanceId: packBalanceId,
          locationId: PACK_LOCATION_ID,
          lotId: null,
          serialNumber: null,
          quantity: 2,
          state: 'allocated',
        },
      ],
      allocationState: 'allocated',
    }
    const pack = {
      id: packBalanceId,
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      warehouse: { id: WAREHOUSE_ID },
      location: { id: PACK_LOCATION_ID },
      catalogVariantId: VARIANT_ID,
      lot: null,
      serialNumber: null,
      quantityOnHand: '2',
      quantityReserved: '0',
      quantityAllocated: '2',
    }
    store.balances.set(packBalanceId, pack)
    const input = { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID }

    await commandRegistry.get('wms.pick-tasks.apply-order-cancellation')!.execute(
      input,
      createCtx(store.em, store.grants) as never,
    )

    expect(store.task.status).toBe('done')
    expect(store.task.quantityPicked).toBe('2')
    expect(sibling.status).toBe('cancelled')
    expect(pack.quantityOnHand).toBe('2')
    expect(pack.quantityAllocated).toBe('2')
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.source.quantityAllocated).toBe('0')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.reservation.status).toBe('active')
    expect(store.reservation.quantity).toBe('2')
    expect(store.reservation.orderCancelledAt).toEqual(expect.any(Date))
    expect(store.packingTasks).toHaveLength(1)
    expect(store.packingLines).toEqual([
      expect.objectContaining({ pickTaskId: TASK_ID, quantityPicked: '2' }),
    ])
    expect(store.wave.status).toBe('in_progress')
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.packing.created', expect.objectContaining({ salesOrderId: ORDER_ID }))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_task.cancelled', expect.objectContaining({ pickTaskId: TASK_2 }))
    const packingEvents = (emitWmsEvent as jest.Mock).mock.calls.filter((call) => call[0] === 'wms.packing.created')

    await commandRegistry.get('wms.pick-tasks.apply-order-cancellation')!.execute(
      input,
      createCtx(store.em, store.grants) as never,
    )
    expect(store.packingTasks).toHaveLength(1)
    expect((emitWmsEvent as jest.Mock).mock.calls.filter((call) => call[0] === 'wms.packing.created')).toHaveLength(packingEvents.length)
  })

  it('leaves an in-progress pick allocated and does not open packing', async () => {
    const store = createStore({ status: 'in_progress' })
    await commandRegistry.get('wms.pick-tasks.apply-order-cancellation')!.execute(
      { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID },
      createCtx(store.em, store.grants) as never,
    )

    expect(store.task.status).toBe('in_progress')
    expect(store.source.quantityAllocated).toBe('5')
    expect(store.source.quantityOnHand).toBe('5')
    expect(store.reservation.status).toBe('active')
    expect(store.reservation.quantity).toBe('5')
    expect(store.reservation.orderCancelledAt).toEqual(expect.any(Date))
    expect(store.packingTasks).toHaveLength(0)
    expect(store.wave.status).toBe('in_progress')
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.pick_task.cancelled', expect.anything())
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.packing.created', expect.anything())
  })

  it('releases a short remainder that was still reserved and packs the picked quantity', async () => {
    const packBalanceId = '88888888-8888-4888-8888-888888888889'
    const store = createStore({
      status: 'short',
      quantityAllocated: '0',
      quantityReserved: '3',
      quantityOnHand: '3',
    })
    store.task.quantityRequested = '5'
    store.task.quantityPicked = '2'
    store.reservation.quantity = '5'
    store.reservation.metadata = {
      allocatedBuckets: [
        {
          balanceId: BALANCE_ID,
          locationId: LOCATION_A,
          lotId: null,
          serialNumber: null,
          quantity: 3,
          state: 'reserved',
        },
        {
          balanceId: packBalanceId,
          locationId: PACK_LOCATION_ID,
          lotId: null,
          serialNumber: null,
          quantity: 2,
          state: 'allocated',
        },
      ],
      allocationState: 'partial',
    }
    const pack = {
      id: packBalanceId,
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      warehouse: { id: WAREHOUSE_ID },
      location: { id: PACK_LOCATION_ID },
      catalogVariantId: VARIANT_ID,
      lot: null,
      serialNumber: null,
      quantityOnHand: '2',
      quantityReserved: '0',
      quantityAllocated: '2',
    }
    store.balances.set(packBalanceId, pack)

    await commandRegistry.get('wms.pick-tasks.apply-order-cancellation')!.execute(
      { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID },
      createCtx(store.em, store.grants) as never,
    )

    expect(store.task.status).toBe('short')
    expect(store.source.quantityOnHand).toBe('3')
    expect(store.source.quantityReserved).toBe('0')
    expect(store.source.quantityAllocated).toBe('0')
    expect(pack.quantityOnHand).toBe('2')
    expect(pack.quantityAllocated).toBe('2')
    expect(store.reservation.status).toBe('active')
    expect(store.reservation.quantity).toBe('2')
    expect(store.packingTasks).toHaveLength(1)
    expect(store.packingLines).toEqual([
      expect.objectContaining({ pickTaskId: TASK_ID, quantityPicked: '2' }),
    ])
    expect(emitWmsEvent).not.toHaveBeenCalledWith('wms.pick_task.cancelled', expect.anything())
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.packing.created', expect.objectContaining({ salesOrderId: ORDER_ID }))
  })
})
