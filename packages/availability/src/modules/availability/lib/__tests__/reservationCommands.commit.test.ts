/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { AvailabilityReservation } from '../../data/entities'
import { commitAvailability } from '../reservationCommands'

const emitAvailabilityEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitAvailabilityEvent: (...args: unknown[]) => emitAvailabilityEvent(...args),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportError(...args) }),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: () => true,
}))

const findOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
const OTHER_TENANT = '11111111-1111-4111-8111-111111111112'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'
const PRODUCT_TWO = '44444444-4444-4444-8444-444444444445'
const VARIANT_TWO = '55555555-5555-4555-8555-555555555556'
const SESSION_ID = '77777777-7777-4777-8777-777777777777'
const HOLD_ID = '88888888-8888-4888-8888-888888888888'
const ORDER_ID = '99999999-9999-4999-8999-999999999999'
const OTHER_ORDER = '99999999-9999-4999-8999-999999999998'
const WAREHOUSE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LINE_ONE = `${PRODUCT_ID}:${VARIANT_ID}`
const LINE_TWO = `${PRODUCT_TWO}:${VARIANT_TWO}`

type Row = Record<string, unknown>

function makeHold(overrides: Row = {}): Row {
  return {
    id: HOLD_ID,
    tenantId: TENANT,
    organizationId: ORG,
    idempotencyKey: 'key-1',
    sourceType: 'checkout',
    sourceId: SESSION_ID,
    status: 'active',
    expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    items: [
      { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 3, outcome: 'held', heldQuantity: 3, backorderQuantity: 0 },
      { catalogProductId: PRODUCT_TWO, catalogVariantId: VARIANT_TWO, requested: 4, outcome: 'backorder', heldQuantity: 2, backorderQuantity: 2 },
      { catalogProductId: PRODUCT_TWO, catalogVariantId: null, requested: 1, outcome: 'not_tracked', heldQuantity: 0, backorderQuantity: 0 },
    ],
    warehouseIds: [WAREHOUSE_ID],
    wmsReservationIds: ['wms-1', 'wms-2'],
    orderId: null,
    shortfall: null,
    statusReason: null,
    ...overrides,
  }
}

function createHoldStore(initial: Row | null) {
  const state = { hold: initial ? { ...initial } : null }
  const calls: string[] = []
  const casUpdates: Array<{ where: Row; data: Row }> = []
  let casOverride: ((where: Row, data: Row) => number | undefined) | null = null
  const em: Row = {
    nativeUpdate: jest.fn(async (_entity: unknown, where: Row, data: Row) => {
      calls.push(where.status === undefined ? 'rewrite-ids' : `cas:${String(where.status)}->${String(data.status)}`)
      casUpdates.push({ where, data })
      const forced = casOverride?.(where, data)
      if (forced !== undefined) return forced
      const hold = state.hold
      if (!hold || hold.id !== where.id || (where.status !== undefined && hold.status !== where.status) || hold.organizationId !== where.organizationId) return 0
      Object.assign(hold, data)
      return 1
    }),
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => {
    const snapshot = state.hold ? { ...state.hold } : null
    calls.push('begin')
    try {
      const result = await cb(em)
      calls.push('commit')
      return result
    } catch (err) {
      state.hold = snapshot
      calls.push('rollback')
      throw err
    }
  })
  findOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Row) => {
    if (entity !== AvailabilityReservation || !state.hold) return null
    const hold = state.hold
    if (hold.tenantId !== where.tenantId || hold.organizationId !== where.organizationId) return null
    if (where.idempotencyKey !== undefined && hold.idempotencyKey !== where.idempotencyKey) return null
    if (where.id !== undefined && hold.id !== where.id) return null
    return { ...hold }
  })
  return {
    em,
    state,
    calls,
    casUpdates,
    forceCas: (override: (where: Row, data: Row) => number | undefined) => {
      casOverride = override
    },
  }
}

type ConvertResult = Row & { outcome: string }

function createWms(calls: string[], options: {
  convert?: (reservationId: string) => ConvertResult
  heldByVariant?: Map<string, number>
  owned?: Row[]
  gate?: (input: { lines: Array<{ key: string; quantity: number }> }) => unknown
} = {}) {
  return {
    lockOrderDemandInTransaction: jest.fn(async () => {
      calls.push('lock')
      return options.heldByVariant ?? new Map<string, number>()
    }),
    convertInTransaction: jest.fn(async (_trx: unknown, _ctx: unknown, input: Row) => {
      calls.push(`convert:${String(input.reservationId)}`)
      return (
        options.convert?.(input.reservationId as string) ?? {
          reservationId: input.reservationId,
          reservationEntity: { id: input.reservationId, catalogVariantId: VARIANT_ID, warehouse: { id: WAREHOUSE_ID } },
          outcome: 'converted',
          touchedBalances: [],
        }
      )
    }),
    findReservationsByIds: jest.fn(async () => {
      calls.push('find-owned')
      return options.owned ?? []
    }),
    releaseInTransaction: jest.fn(async (_trx: unknown, _ctx: unknown, input: Row) => {
      calls.push(`release:${String(input.reservationId)}`)
      return {
        reservationId: input.reservationId,
        warehouseId: WAREHOUSE_ID,
        catalogVariantId: VARIANT_ID,
        quantity: '3',
        reservationEntity: { id: input.reservationId },
        touchedBalances: [{ id: 'balance-1' }],
        alreadyReleased: input.reservationId === 'wms-already',
      }
    }),
    reserveLinesForCheckout: jest.fn(async (_trx: unknown, _ctx: unknown, input: { lines: Array<{ key: string; quantity: number }> }) => {
      calls.push('gate')
      return (
        options.gate?.(input) ?? {
          ok: true,
          lines: input.lines.map((line, index) => ({ key: line.key, sellable: 10, heldQuantity: line.quantity, reservationIds: [`order-${index}`] })),
          sideEffects: { reservations: [{ entity: { id: 'order-0' }, action: 'created' }] },
        }
      )
    }),
    emitSideEffects: jest.fn(async () => undefined),
  }
}

function createContainer(em: Row, wms: ReturnType<typeof createWms> | null, notifications: Row | null = null) {
  const createForFeature = jest.fn(async () => [])
  const services: Record<string, unknown> = {
    em,
    notificationService: notifications ?? { createForFeature },
  }
  if (wms) services.wmsReservationService = wms
  const container = {
    resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
      if (name in services) return services[name]
      if (options?.allowUnregistered) return undefined
      throw new Error(`Unregistered: ${name}`)
    },
  } as unknown as CommandRuntimeContext['container']
  return { container, createForFeature }
}

function callerCtx(container: CommandRuntimeContext['container'], extra: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext {
  return {
    container,
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    ...extra,
  } as unknown as CommandRuntimeContext
}

function commitInput(overrides: Row = {}) {
  return { tenantId: TENANT, organizationId: ORG, idempotencyKey: 'key-1', orderId: ORDER_ID, ...overrides }
}

function eventIds(): string[] {
  return emitAvailabilityEvent.mock.calls.map(([id]) => id as string)
}

function eventPayload(id: string): Row | undefined {
  return emitAvailabilityEvent.mock.calls.find(([eventId]) => eventId === id)?.[1] as Row | undefined
}

describe('commitAvailability', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
    emitAvailabilityEvent.mockClear()
    reportError.mockClear()
  })

  it('locks the order demand, moves the hold to committed by CAS and converts every row in its stored order', async () => {
    const store = createHoldStore(makeHold())
    const wms = createWms(store.calls, {
      convert: (reservationId) =>
        reservationId === 'wms-2'
          ? {
              reservationId,
              reservationEntity: { id: reservationId, catalogVariantId: VARIANT_TWO, warehouse: { id: WAREHOUSE_ID } },
              outcome: 'covered_released',
              touchedBalances: [{ id: 'balance-2' }],
              releasedQuantity: '2',
            }
          : {
              reservationId,
              reservationEntity: { id: reservationId, catalogVariantId: VARIANT_ID, warehouse: { id: WAREHOUSE_ID } },
              outcome: 'converted',
              touchedBalances: [],
            },
    })
    const { container } = createContainer(store.em, wms)

    const result = await commitAvailability(container, commitInput(), callerCtx(container))

    expect(result).toEqual({ reservationId: HOLD_ID, status: 'committed', shortfall: [] })
    expect(store.calls).toEqual(['begin', 'lock', 'cas:active->committed', 'convert:wms-1', 'convert:wms-2', 'commit'])
    expect(wms.lockOrderDemandInTransaction).toHaveBeenCalledWith(store.em, expect.anything(), {
      scope: { tenantId: TENANT, organizationId: ORG },
      orderId: ORDER_ID,
      lines: [
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID },
        { catalogProductId: PRODUCT_TWO, catalogVariantId: VARIANT_TWO },
      ],
      warehouseIds: [WAREHOUSE_ID],
    })
    expect(wms.convertInTransaction).toHaveBeenCalledWith(store.em, expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: 'wms-1',
      sourceType: 'order',
      sourceId: ORDER_ID,
      expectedSourceId: SESSION_ID,
      holdId: HOLD_ID,
    })
    expect(store.state.hold).toMatchObject({ status: 'committed', orderId: ORDER_ID })
    expect(store.em.fork).toHaveBeenCalledTimes(1)
    expect(wms.emitSideEffects).toHaveBeenCalledWith(expect.anything(), {
      reservations: [
        { entity: expect.objectContaining({ id: 'wms-1' }), action: 'updated' },
        { entity: expect.objectContaining({ id: 'wms-2' }), action: 'updated' },
      ],
      balances: [{ entity: { id: 'balance-2' }, action: 'updated' }],
      released: [{ reservationId: 'wms-2', warehouseId: WAREHOUSE_ID, catalogVariantId: VARIANT_TWO, quantity: '2' }],
    })
    expect(eventIds()).toEqual(['availability.reservation.committed'])
    expect(eventPayload('availability.reservation.committed')).toEqual({
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: HOLD_ID,
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      orderId: ORDER_ID,
      lines: [
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, heldQuantity: 3 },
        { catalogProductId: PRODUCT_TWO, catalogVariantId: VARIANT_TWO, heldQuantity: 2 },
        { catalogProductId: PRODUCT_TWO, catalogVariantId: null, heldQuantity: 0 },
      ],
    })
  })

  it('returns committed for a repeat with the same order and answers 409 for another order, writing nothing', async () => {
    const store = createHoldStore(makeHold({ status: 'committed', orderId: ORDER_ID }))
    const wms = createWms(store.calls)
    const { container } = createContainer(store.em, wms)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toEqual({
      reservationId: HOLD_ID,
      status: 'committed',
      shortfall: [],
    })
    await expect(commitAvailability(container, commitInput({ orderId: OTHER_ORDER }), callerCtx(container))).rejects.toMatchObject({
      status: 409,
      body: { error: 'idempotency_key_mismatch' },
    })
    expect(store.calls).toEqual([])
    expect(eventIds()).toEqual([])
  })

  it('returns the stored shortfall for a repeated stock_lost commit with no event, no notification and no re-gate', async () => {
    const shortfall = [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 3, available: 0 }]
    const store = createHoldStore(makeHold({ status: 'stock_lost', orderId: ORDER_ID, shortfall }))
    const wms = createWms(store.calls)
    const { container, createForFeature } = createContainer(store.em, wms)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toEqual({
      reservationId: HOLD_ID,
      status: 'stock_lost',
      shortfall,
    })
    await expect(commitAvailability(container, commitInput({ orderId: OTHER_ORDER }), callerCtx(container))).rejects.toMatchObject({
      status: 409,
      body: { error: 'idempotency_key_mismatch' },
    })
    expect(store.calls).toEqual([])
    expect(wms.reserveLinesForCheckout).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
    expect(createForFeature).not.toHaveBeenCalled()
  })

  it('answers 404 for an unknown key or one held by another organization', async () => {
    const store = createHoldStore(makeHold({ organizationId: OTHER_ORG }))
    const { container } = createContainer(store.em, createWms(store.calls))

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).rejects.toMatchObject({
      status: 404,
      body: { error: 'reservation_not_found' },
    })
    await expect(commitAvailability(container, commitInput({ idempotencyKey: 'unknown' }), callerCtx(container))).rejects.toMatchObject({
      status: 404,
    })
    expect(store.calls).toEqual([])
  })

  it('answers 403 when the input organization differs and 404 when the input tenant differs from the caller context', async () => {
    const store = createHoldStore(makeHold())
    const { container } = createContainer(store.em, createWms(store.calls))

    await expect(commitAvailability(container, commitInput({ organizationId: OTHER_ORG }), callerCtx(container))).rejects.toMatchObject({
      status: 403,
    })
    await expect(commitAvailability(container, commitInput({ tenantId: OTHER_TENANT }), callerCtx(container))).rejects.toMatchObject({
      status: 404,
    })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('rejects an invalid order id before reading anything', async () => {
    const store = createHoldStore(makeHold())
    const { container } = createContainer(store.em, createWms(store.calls))

    await expect(commitAvailability(container, commitInput({ orderId: 'order-1' }), callerCtx(container))).rejects.toThrow()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('rolls the conversion back on a not_convertible row and recovers the hold through the gate', async () => {
    const store = createHoldStore(makeHold())
    const wms = createWms(store.calls, {
      convert: (reservationId) =>
        reservationId === 'wms-2'
          ? { reservationId, reservationEntity: null, outcome: 'not_convertible', reason: 'missing', touchedBalances: [] }
          : {
              reservationId,
              reservationEntity: { id: reservationId, catalogVariantId: VARIANT_ID, warehouse: { id: WAREHOUSE_ID } },
              outcome: 'converted',
              touchedBalances: [],
            },
      owned: [{ id: 'wms-1', status: 'active', sourceType: 'checkout', sourceId: SESSION_ID, catalogVariantId: VARIANT_ID }],
    })
    const { container } = createContainer(store.em, wms)

    const result = await commitAvailability(container, commitInput(), callerCtx(container))

    expect(result).toEqual({ reservationId: HOLD_ID, status: 'recovered', shortfall: [] })
    expect(store.calls).toEqual([
      'begin', 'lock', 'cas:active->committed', 'convert:wms-1', 'convert:wms-2', 'rollback',
      'begin', 'lock', 'cas:active->committed', 'find-owned', 'release:wms-1', 'gate', 'rewrite-ids', 'commit',
    ])
    expect(store.state.hold).toMatchObject({ status: 'committed', orderId: ORDER_ID, wmsReservationIds: ['order-0', 'order-1'] })
    expect(eventPayload('availability.reservation.committed')).toMatchObject({ orderId: ORDER_ID, recovered: true })
    expect(wms.emitSideEffects).toHaveBeenCalledTimes(1)
    expect(wms.emitSideEffects).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      released: [{ reservationId: 'wms-1', warehouseId: WAREHOUSE_ID, catalogVariantId: VARIANT_ID, quantity: '3' }],
    }))
  })

  it('recovers an expired hold by re-gating only what the order does not hold yet, in exact mode within its warehouses', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    const wms = createWms(store.calls, {
      heldByVariant: new Map([[VARIANT_ID, 1], [VARIANT_TWO, 2]]),
      owned: [
        { id: 'wms-1', status: 'released', sourceType: 'checkout', sourceId: SESSION_ID, catalogVariantId: VARIANT_ID },
        { id: 'wms-2', status: 'active', sourceType: 'order', sourceId: ORDER_ID, catalogVariantId: VARIANT_TWO },
      ],
    })
    const { container } = createContainer(store.em, wms)

    const result = await commitAvailability(container, commitInput(), callerCtx(container))

    expect(result.status).toBe('recovered')
    expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    expect(wms.convertInTransaction).not.toHaveBeenCalled()
    expect(wms.reserveLinesForCheckout).toHaveBeenCalledWith(store.em, expect.anything(), {
      scope: { tenantId: TENANT, organizationId: ORG },
      lines: [{ key: LINE_ONE, catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, quantity: 2, mode: 'exact' }],
      sourceType: 'order',
      sourceId: ORDER_ID,
      holdId: HOLD_ID,
      expiresAt: null,
      warehouseIds: [WAREHOUSE_ID],
    })
    expect(store.casUpdates.slice(-2)).toEqual([
      {
        where: { id: HOLD_ID, tenantId: TENANT, organizationId: ORG, status: 'expired' },
        data: expect.objectContaining({ status: 'committed', orderId: ORDER_ID }),
      },
      { where: { id: HOLD_ID, tenantId: TENANT, organizationId: ORG }, data: { wmsReservationIds: ['order-0'] } },
    ])
    expect(store.state.hold).toMatchObject({ status: 'committed', orderId: ORDER_ID, wmsReservationIds: ['order-0'] })
  })

  it('skips gating when the order already holds every line and still rewrites the hold', async () => {
    const store = createHoldStore(makeHold({ status: 'released' }))
    const wms = createWms(store.calls, { heldByVariant: new Map([[VARIANT_ID, 3], [VARIANT_TWO, 5]]) })
    const { container } = createContainer(store.em, wms)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toMatchObject({ status: 'recovered' })
    expect(wms.reserveLinesForCheckout).not.toHaveBeenCalled()
    expect(store.state.hold).toMatchObject({ status: 'committed', wmsReservationIds: [] })
  })

  it('rolls the recovery releases back on a shortfall, marks the hold stock_lost and alerts ops once', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    const wms = createWms(store.calls, {
      owned: [{ id: 'wms-1', status: 'active', sourceType: 'checkout', sourceId: SESSION_ID, catalogVariantId: VARIANT_ID }],
      gate: () => ({ ok: false, lines: [{ key: LINE_ONE, requested: 3, sellable: 1 }] }),
    })
    const { container, createForFeature } = createContainer(store.em, wms)

    const result = await commitAvailability(container, commitInput(), callerCtx(container))

    const shortfall = [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 3, available: 1 }]
    expect(result).toEqual({ reservationId: HOLD_ID, status: 'stock_lost', shortfall })
    expect(store.calls).toEqual([
      'begin', 'lock', 'cas:expired->committed', 'find-owned', 'release:wms-1', 'gate', 'rollback',
      'begin', 'cas:expired->stock_lost', 'commit',
    ])
    expect(store.state.hold).toMatchObject({
      status: 'stock_lost',
      orderId: ORDER_ID,
      statusReason: 'stock_lost_after_payment',
      shortfall,
      wmsReservationIds: ['wms-1', 'wms-2'],
    })
    expect(wms.emitSideEffects).not.toHaveBeenCalled()
    expect(eventIds()).toEqual(['availability.shortfall.detected'])
    expect(eventPayload('availability.shortfall.detected')).toEqual({
      tenantId: TENANT,
      organizationId: ORG,
      sourceType: 'checkout',
      sourceId: SESSION_ID,
      reason: 'stock_lost_after_payment',
      orderId: ORDER_ID,
      lines: shortfall,
    })
    expect(createForFeature).toHaveBeenCalledTimes(1)
    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'availability.stock_lost_after_payment',
        groupKey: `availability.stock_lost_after_payment:${HOLD_ID}`,
        bodyVariables: { sellableCount: '1' },
      }),
      { tenantId: TENANT, organizationId: ORG },
    )
  })

  it('returns the stored result without alerting when another call won the stock_lost CAS', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    const storedShortfall = [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 3, available: 0 }]
    store.forceCas((where, data) => {
      if (data.status !== 'stock_lost' || !store.state.hold) return undefined
      Object.assign(store.state.hold, { status: 'stock_lost', orderId: ORDER_ID, shortfall: storedShortfall })
      return 0
    })
    const wms = createWms(store.calls, { gate: () => ({ ok: false, lines: [{ key: LINE_ONE, requested: 3, sellable: 1 }] }) })
    const { container, createForFeature } = createContainer(store.em, wms)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toEqual({
      reservationId: HOLD_ID,
      status: 'stock_lost',
      shortfall: storedShortfall,
    })
    expect(eventIds()).toEqual([])
    expect(createForFeature).not.toHaveBeenCalled()
  })

  it('answers 409 commit_conflict before touching any wms row when the recovery CAS finds the hold moved', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    store.forceCas((where) => (where.status === 'expired' ? 0 : undefined))
    const wms = createWms(store.calls, {
      owned: [{ id: 'wms-1', status: 'active', sourceType: 'checkout', sourceId: SESSION_ID, catalogVariantId: VARIANT_ID }],
    })
    const { container } = createContainer(store.em, wms)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).rejects.toMatchObject({
      status: 409,
      body: { error: 'commit_conflict' },
    })
    expect(store.calls).toEqual(['begin', 'lock', 'cas:expired->committed', 'rollback'])
    expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    expect(store.state.hold).toMatchObject({ status: 'expired', orderId: null })
    expect(wms.emitSideEffects).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
  })

  it('recovers when the sweep wins the CAS race between the read and the conversion', async () => {
    const store = createHoldStore(makeHold())
    let swept = false
    store.forceCas((where) => {
      if (swept || where.status !== 'active' || !store.state.hold) return undefined
      swept = true
      store.state.hold.status = 'expired'
      return 0
    })
    const wms = createWms(store.calls)
    const { container } = createContainer(store.em, wms)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toMatchObject({ status: 'recovered' })
    expect(wms.convertInTransaction).not.toHaveBeenCalled()
    expect(store.casUpdates.at(-2)?.where).toMatchObject({ status: 'expired' })
  })

  it('marks the hold stock_lost when the recovery re-gate answers a deleted variant as a shortfall line', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    const wms = createWms(store.calls, {
      gate: () => ({ ok: false, lines: [{ key: LINE_ONE, requested: 3, sellable: 0 }] }),
    })
    const { container, createForFeature } = createContainer(store.em, wms)

    const result = await commitAvailability(container, commitInput(), callerCtx(container))

    const shortfall = [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 3, available: 0 }]
    expect(result).toEqual({ reservationId: HOLD_ID, status: 'stock_lost', shortfall })
    expect(store.state.hold).toMatchObject({ status: 'stock_lost', orderId: ORDER_ID, shortfall })
    expect(eventIds()).toEqual(['availability.shortfall.detected'])
    expect(createForFeature).toHaveBeenCalledTimes(1)
  })

  it('defers the committed work to the caller lifetime and drops it on rollback', async () => {
    const store = createHoldStore(makeHold())
    const wms = createWms(store.calls)
    const { container } = createContainer(store.em, wms)
    const callerEm = store.em as unknown as EntityManager

    const lifetime = beginTransactionLifetime(callerEm)
    await commitAvailability(container, commitInput(), callerCtx(container, { transactionalEm: callerEm }))
    expect(store.em.fork).not.toHaveBeenCalled()
    expect(eventIds()).toEqual([])
    await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')
    expect(eventIds()).toEqual([])
    expect(wms.emitSideEffects).not.toHaveBeenCalled()

    store.state.hold = makeHold()
    const second = beginTransactionLifetime(callerEm)
    await commitAvailability(container, commitInput(), callerCtx(container, { transactionalEm: callerEm }))
    await completeTransactionLifetime(callerEm, second, 'committed')
    expect(eventIds()).toEqual(['availability.reservation.committed'])
    expect(wms.emitSideEffects).toHaveBeenCalledTimes(1)
  })

  it('drops the stock_lost event and notification when the caller rolls back', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    const wms = createWms(store.calls, { gate: () => ({ ok: false, lines: [{ key: LINE_ONE, requested: 3, sellable: 0 }] }) })
    const { container, createForFeature } = createContainer(store.em, wms)
    const callerEm = store.em as unknown as EntityManager

    const lifetime = beginTransactionLifetime(callerEm)
    await expect(
      commitAvailability(container, commitInput(), callerCtx(container, { transactionalEm: callerEm })),
    ).resolves.toMatchObject({ status: 'stock_lost' })
    await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')

    expect(eventIds()).toEqual([])
    expect(createForFeature).not.toHaveBeenCalled()
  })

  it('reports a notification failure and still returns stock_lost', async () => {
    const store = createHoldStore(makeHold({ status: 'expired' }))
    const failure = new Error('[internal] notification insert failed')
    const wms = createWms(store.calls, { gate: () => ({ ok: false, lines: [{ key: LINE_TWO, requested: 2, sellable: 0 }] }) })
    const { container } = createContainer(store.em, wms, { createForFeature: jest.fn(async () => { throw failure }) })

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toMatchObject({ status: 'stock_lost' })
    expect(eventIds()).toEqual(['availability.shortfall.detected'])
    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({ code: 'stock_lost_notification_failed' }))
  })

  it('moves the hold by CAS alone when no wms service is registered', async () => {
    const store = createHoldStore(makeHold())
    const { container } = createContainer(store.em, null)

    await expect(commitAvailability(container, commitInput(), callerCtx(container))).resolves.toEqual({
      reservationId: HOLD_ID,
      status: 'committed',
      shortfall: [],
    })
    expect(store.calls).toEqual(['begin', 'cas:active->committed', 'commit'])
    expect(eventIds()).toEqual(['availability.reservation.committed'])

    const expired = createHoldStore(makeHold({ status: 'expired' }))
    const second = createContainer(expired.em, null)
    await expect(commitAvailability(second.container, commitInput(), callerCtx(second.container))).resolves.toMatchObject({
      status: 'recovered',
    })
    expect(expired.state.hold).toMatchObject({ status: 'committed', wmsReservationIds: ['wms-1', 'wms-2'] })
  })
})
