/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { InventoryBalance, InventoryReservation, PackingTask, PickTask, PickWave, Warehouse, WarehouseLocation } from '../../data/entities'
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
const BALANCE_B = '88888888-8888-4888-8888-888888888889'
const VARIANT_ID = '99999999-9999-4999-8999-999999999999'
const LOCATION_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type Store = ReturnType<typeof createStore>

function createStore(overrides: {
  packLocationId?: string | null
  locationType?: string
  locationActive?: boolean
  orderCancelledAt?: Date | null
  buckets?: Array<Record<string, unknown>>
  balances?: Array<Record<string, unknown>>
  hasPackingTask?: boolean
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
    type: overrides.locationType ?? 'staging',
    isActive: overrides.locationActive ?? true,
    warehouse: { id: WAREHOUSE_ID },
  }
  const buckets = overrides.buckets ?? [
    { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 5, state: 'reserved' },
  ]
  const balances = new Map(
    (overrides.balances ?? [
      { id: BALANCE_ID, quantityReserved: '5', quantityAllocated: '0' },
    ]).map((balance) => [
      String(balance.id),
      {
        tenantId: TENANT,
        organizationId: ORG,
        warehouse: { id: WAREHOUSE_ID },
        location: { id: LOCATION_A },
        catalogVariantId: VARIANT_ID,
        ...balance,
      },
    ]),
  )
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
      allocatedBuckets: buckets,
      allocationState: 'reserved',
    },
  }
  const wave = {
    id: WAVE_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: WAREHOUSE_ID },
    name: 'Morning',
    status: 'draft',
    priority: 0,
    metadata: null as Record<string, unknown> | null,
    deletedAt: null,
    updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  }
  const tasks: Array<Record<string, unknown>> = []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn((record: Record<string, unknown>) => {
      if (record.sourceBalanceId) tasks.push(record)
    }),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
    transactional: jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(em)),
  }
  em.fork.mockReturnValue(em)

  findOneWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: { id?: string }) => {
    if (entity === PickWave && where.id === WAVE_ID && !wave.deletedAt) return wave
    if (entity === Warehouse && where.id === WAREHOUSE_ID) return warehouse
    if (entity === WarehouseLocation && where.id === PACK_LOCATION_ID) return location
    if (entity === InventoryReservation && where.id === RESERVATION_ID) return reservation
    if (entity === InventoryBalance && where.id) return balances.get(where.id) ?? null
    if (entity === PickTask && where.id) return tasks.find((task) => task.id === where.id) ?? null
    return null
  })
  findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: { sourceId?: string; pickWave?: string }) => {
    if (entity === InventoryReservation && where.sourceId === ORDER_ID && reservation.status === 'active') return [reservation]
    if (entity === PickTask) return tasks.filter((task) => task.pickWave === wave || task.deletedAt == null)
    if (entity === PackingTask) {
      return overrides.hasPackingTask ? [{ id: 'packing-1', deletedAt: null, salesOrderId: ORDER_ID }] : []
    }
    return []
  })

  return { em, wave, reservation, balances, tasks, warehouse }
}

function createCtx(em: Store['em']) {
  return {
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

function releaseInput(idempotencyKey?: string) {
  return {
    tenantId: TENANT,
    organizationId: ORG,
    id: WAVE_ID,
    orderIds: [ORDER_ID],
    ...(idempotencyKey ? { idempotencyKey } : {}),
  }
}

describe('pick wave release and cancel', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../pick-wave-release')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    ;(emitWmsEvent as jest.Mock).mockClear()
  })

  it('allocates reserved buckets, creates one open task each, and replays the same key', async () => {
    const store = createStore()
    const release = commandRegistry.get('wms.pick-waves.release')!
    const first = await release.execute!(releaseInput('release-1'), createCtx(store.em))
    expect(first.pickTaskIds).toHaveLength(1)
    expect(store.wave.status).toBe('released')
    expect(store.tasks[0]).toMatchObject({
      id: first.pickTaskIds[0],
      salesOrderId: ORDER_ID,
      sourceBalanceId: BALANCE_ID,
      packLocationId: PACK_LOCATION_ID,
      quantityRequested: '5',
      status: 'open',
    })
    expect(Number(store.balances.get(BALANCE_ID)?.quantityReserved)).toBe(0)
    expect(Number(store.balances.get(BALANCE_ID)?.quantityAllocated)).toBe(5)
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_wave.released', expect.objectContaining({
      pickWaveId: WAVE_ID,
      pickTaskIds: first.pickTaskIds,
    }))

    ;(emitWmsEvent as jest.Mock).mockClear()
    const replay = await release.execute!(releaseInput('release-1'), createCtx(store.em))
    expect(replay.pickTaskIds).toEqual(first.pickTaskIds)
    expect(store.em.flush).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).not.toHaveBeenCalled()

    await expect(release.execute!(releaseInput(), createCtx(store.em))).rejects.toMatchObject({
      status: 409,
      body: { error: 'wave_already_released' },
    } satisfies Partial<CrudHttpError>)
    expect(store.em.flush).toHaveBeenCalledTimes(1)
  })

  it('allocates only the still-reserved bucket when another bucket is already allocated', async () => {
    const store = createStore({
      buckets: [
        { balanceId: BALANCE_ID, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 2, state: 'allocated' },
        { balanceId: BALANCE_B, locationId: LOCATION_A, lotId: null, serialNumber: null, quantity: 3, state: 'reserved' },
      ],
      balances: [
        { id: BALANCE_ID, quantityReserved: '0', quantityAllocated: '2' },
        { id: BALANCE_B, quantityReserved: '3', quantityAllocated: '0' },
      ],
    })
    const result = await commandRegistry.get('wms.pick-waves.release')!.execute!(releaseInput('release-2'), createCtx(store.em))
    expect(result.pickTaskIds).toHaveLength(1)
    expect(store.tasks[0]).toMatchObject({ sourceBalanceId: BALANCE_B, quantityRequested: '3' })
    expect(Number(store.balances.get(BALANCE_ID)?.quantityAllocated)).toBe(2)
    expect(Number(store.balances.get(BALANCE_B)?.quantityReserved)).toBe(0)
    expect(Number(store.balances.get(BALANCE_B)?.quantityAllocated)).toBe(3)
  })

  it('rejects an order with no reserved bucket and a warehouse without a staging pack location', async () => {
    const missingReservation = createStore({ orderCancelledAt: new Date('2026-12-04T00:00:00.000Z') })
    await expect(
      commandRegistry.get('wms.pick-waves.release')!.execute!(releaseInput(), createCtx(missingReservation.em)),
    ).rejects.toMatchObject({
      status: 422,
      body: { error: 'order_not_reserved', orderIds: [ORDER_ID] },
    })
    expect(missingReservation.wave.status).toBe('draft')

    const missingLocation = createStore({ packLocationId: null })
    await expect(
      commandRegistry.get('wms.pick-waves.release')!.execute!(releaseInput(), createCtx(missingLocation.em)),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: 'pack_location_missing' },
    })
  })

  it('cancels a released wave only while every pick is open and returns buckets to reserved', async () => {
    const store = createStore()
    const ctx = createCtx(store.em)
    await commandRegistry.get('wms.pick-waves.release')!.execute!(releaseInput('release-3'), ctx)
    const cancel = commandRegistry.get('wms.pick-waves.cancel')!
    await cancel.execute!({ tenantId: TENANT, organizationId: ORG, id: WAVE_ID }, ctx)
    expect(store.wave.status).toBe('cancelled')
    expect(store.tasks[0]?.status).toBe('cancelled')
    expect(Number(store.balances.get(BALANCE_ID)?.quantityReserved)).toBe(5)
    expect(Number(store.balances.get(BALANCE_ID)?.quantityAllocated)).toBe(0)
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_wave.cancelled', expect.objectContaining({ pickWaveId: WAVE_ID }))
    expect(emitWmsEvent).toHaveBeenCalledWith('wms.pick_task.cancelled', expect.objectContaining({
      pickTaskId: store.tasks[0]?.id,
    }))
  })

  it('blocks cancel once a pick has started and cancels a draft without touching stock', async () => {
    const started = createStore()
    const ctx = createCtx(started.em)
    await commandRegistry.get('wms.pick-waves.release')!.execute!(releaseInput('release-4'), ctx)
    started.tasks[0]!.status = 'in_progress'
    await expect(
      commandRegistry.get('wms.pick-waves.cancel')!.execute!({ tenantId: TENANT, organizationId: ORG, id: WAVE_ID }, ctx),
    ).rejects.toMatchObject({ status: 409, body: { error: 'wave_cancel_blocked' } })
    expect(Number(started.balances.get(BALANCE_ID)?.quantityAllocated)).toBe(5)

    const draft = createStore()
    await commandRegistry.get('wms.pick-waves.cancel')!.execute!(
      { tenantId: TENANT, organizationId: ORG, id: WAVE_ID },
      createCtx(draft.em),
    )
    expect(draft.wave.status).toBe('cancelled')
    expect(Number(draft.balances.get(BALANCE_ID)?.quantityReserved)).toBe(5)
    expect(draft.em.persist).not.toHaveBeenCalled()
  })

  it('blocks wave cancel when a packing task already exists', async () => {
    const store = createStore({ hasPackingTask: true })
    const ctx = createCtx(store.em)
    await commandRegistry.get('wms.pick-waves.release')!.execute!(releaseInput('release-pack'), ctx)
    store.wave.status = 'released'
    await expect(
      commandRegistry.get('wms.pick-waves.cancel')!.execute!({ tenantId: TENANT, organizationId: ORG, id: WAVE_ID }, ctx),
    ).rejects.toMatchObject({ status: 409, body: { error: 'wave_cancel_blocked' } })
    expect(store.tasks[0]?.status).toBe('open')
    expect(Number(store.balances.get(BALANCE_ID)?.quantityAllocated)).toBe(5)
  })
})
