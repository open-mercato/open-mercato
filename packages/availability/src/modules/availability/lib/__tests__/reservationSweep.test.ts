/** @jest-environment node */
import { AvailabilityReservation } from '../../data/entities'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  COVERED_BY_ORDER_RELEASE_REASON,
  expireAvailabilityReservations,
  reconcileAvailabilityReservations,
} from '../reservationSweep'

const mockEmitAvailabilityEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitAvailabilityEvent: (...args: unknown[]) => mockEmitAvailabilityEvent(...args),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: () => true,
}))

const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: jest.fn(async () => null),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '11111111-1111-4111-8111-111111111112'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_TWO = '33333333-3333-4333-8333-333333333333'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'
const NOW = new Date('2026-12-19T12:00:00.000Z')
const PAST = new Date('2026-12-19T11:00:00.000Z')
const FUTURE = new Date('2026-12-19T13:00:00.000Z')

type Row = Record<string, unknown>

function holdId(index: number): string {
  return `88888888-8888-4888-8888-${String(index).padStart(12, '0')}`
}

function makeHold(index: number, overrides: Row = {}): Row {
  return {
    id: holdId(index),
    tenantId: TENANT,
    organizationId: ORG,
    idempotencyKey: `key-${index}`,
    sourceType: 'checkout',
    sourceId: `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`,
    status: 'active',
    expiresAt: PAST,
    items: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, requested: 2, outcome: 'held', heldQuantity: 2, backorderQuantity: 0 }],
    warehouseIds: null,
    wmsReservationIds: [`wms-${index}-a`, `wms-${index}-b`],
    orderId: null,
    statusReason: null,
    updatedAt: PAST,
    ...overrides,
  }
}

function compare(actual: unknown, expected: unknown): number {
  const left = actual instanceof Date ? actual.getTime() : (actual as string | number)
  const right = expected instanceof Date ? expected.getTime() : (expected as string | number)
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$or') return (condition as Row[]).some((branch) => matches(row, branch))
    const value = row[key]
    if (condition && typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
      const operators = condition as Row
      if ('$lt' in operators && !(compare(value, operators.$lt) < 0)) return false
      if ('$gt' in operators && !(compare(value, operators.$gt) > 0)) return false
      if ('$gte' in operators && !(compare(value, operators.$gte) >= 0)) return false
      if ('$in' in operators && !(operators.$in as unknown[]).includes(value)) return false
      return true
    }
    if (condition instanceof Date) return compare(value, condition) === 0
    return value === condition
  })
}

function sortRows(rows: Row[], orderBy: Record<string, 'asc' | 'desc'>): Row[] {
  return [...rows].sort((left, right) => {
    for (const [key, direction] of Object.entries(orderBy)) {
      const result = compare(left[key], right[key])
      if (result !== 0) return direction === 'asc' ? result : -result
    }
    return 0
  })
}

function createStore(holds: Row[]) {
  const state = { holds: holds.map((hold) => ({ ...hold })) }
  const calls: string[] = []
  const queries: Array<{ where: Row; options: Row; scope: Row }> = []
  let beforeCas: ((where: Row) => void) | null = null

  const em: Row = {
    nativeUpdate: jest.fn(async (_entity: unknown, where: Row, data: Row) => {
      beforeCas?.(where)
      calls.push(`cas:${String(where.id)}:${String(where.status)}->${String(data.status ?? '')}`)
      const hits = state.holds.filter((hold) => matches(hold, where))
      for (const hold of hits) Object.assign(hold, data)
      return hits.length
    }),
    clear: jest.fn(),
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => {
    const snapshot = state.holds.map((hold) => ({ ...hold }))
    calls.push('begin')
    try {
      const result = await callback(em)
      calls.push('commit')
      return result
    } catch (err) {
      state.holds = snapshot
      calls.push('rollback')
      throw err
    }
  })

  mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Row, options: Row = {}, scope: Row = {}) => {
    if (entity !== AvailabilityReservation) return []
    queries.push({ where, options, scope })
    const filtered = sortRows(
      state.holds.filter((hold) => matches(hold, where)),
      (options.orderBy as Record<string, 'asc' | 'desc'>) ?? { id: 'asc' },
    )
    const limited = typeof options.limit === 'number' ? filtered.slice(0, options.limit) : filtered
    return limited.map((hold) => ({ ...hold }))
  })

  return {
    em,
    state,
    calls,
    queries,
    onCas: (hook: (where: Row) => void) => {
      beforeCas = hook
    },
  }
}

type ReleaseBehaviour = (reservationId: string) => Row | Error

type WmsOptions = {
  release?: ReleaseBehaviour
  rows?: Row[]
  checkoutRows?: Row[]
  convert?: (reservationId: string) => Row
}

function createWms(calls: string[], options: WmsOptions = {}) {
  const rows = options.rows ?? []
  return {
    releaseInTransaction: jest.fn(async (_trx: unknown, _ctx: unknown, input: Row) => {
      calls.push(`release:${String(input.reservationId)}:${String(input.reason)}`)
      const outcome = options.release?.(input.reservationId as string)
      if (outcome instanceof Error) throw outcome
      return {
        reservationId: input.reservationId,
        warehouseId: 'warehouse-1',
        catalogVariantId: VARIANT_ID,
        quantity: '1',
        reservationEntity: { id: input.reservationId },
        touchedBalances: [{ id: `balance-${String(input.reservationId)}` }],
        alreadyReleased: false,
        ...(outcome ?? {}),
      }
    }),
    emitSideEffects: jest.fn(async (..._args: unknown[]) => {
      calls.push('emitSideEffects')
    }),
    findReservationsByIds: jest.fn(async (_trx: unknown, _ctx: unknown, input: Row) => {
      calls.push(`find:${String(input.organizationId)}`)
      const ids = input.ids as string[]
      return rows.filter((row) => ids.includes(row.id as string) && row.organizationId === input.organizationId && row.tenantId === input.tenantId)
    }),
    convertInTransaction: jest.fn(async (_trx: unknown, _ctx: unknown, input: Row) => {
      calls.push(`convert:${String(input.reservationId)}`)
      return {
        reservationId: input.reservationId,
        reservationEntity: { id: input.reservationId, catalogVariantId: VARIANT_ID, warehouse: { id: 'warehouse-1' } },
        outcome: 'converted',
        touchedBalances: [],
        ...(options.convert?.(input.reservationId as string) ?? {}),
      }
    }),
    lockOrderDemandInTransaction: jest.fn(async () => {
      calls.push('lock')
      return new Map<string, number>()
    }),
    listActiveReservationsBySourceType: jest.fn(async (_trx: unknown, input: Row) => {
      const cursor = input.cursor as string | null | undefined
      return (options.checkoutRows ?? [])
        .filter((row) => !cursor || (row.id as string) > cursor)
        .slice(0, input.limit as number)
    }),
    reserveLinesForCheckout: jest.fn(),
  }
}

function createContainer(em: Row, wms: ReturnType<typeof createWms> | null) {
  return {
    resolve: (name: string, resolveOptions?: { allowUnregistered?: boolean }) => {
      if (name === 'em') return em
      if (name === 'wmsReservationService' && wms) return wms
      if (resolveOptions?.allowUnregistered) return undefined
      throw new Error(`[internal] unexpected resolve: ${name}`)
    },
  } as never
}

function emitted(eventId: string): Row[] {
  return mockEmitAvailabilityEvent.mock.calls.filter((call) => call[0] === eventId).map((call) => call[1] as Row)
}

function reportedCodes(): string[] {
  return mockReportError.mock.calls.map((call) => (call[1] as Row).code as string)
}

beforeEach(() => {
  mockEmitAvailabilityEvent.mockClear()
  mockReportError.mockClear()
  mockFindWithDecryption.mockReset()
})

describe('expireAvailabilityReservations', () => {
  it('expires an overdue active hold, then releases its wms rows in stored order and emits .expired after commit', async () => {
    const store = createStore([makeHold(1)])
    const wms = createWms(store.calls)

    const result = await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ expiredCount: 1, failedCount: 0 })
    expect(store.calls).toEqual([
      'begin',
      `cas:${holdId(1)}:active->expired`,
      'release:wms-1-a:ttl',
      'release:wms-1-b:ttl',
      'commit',
      'emitSideEffects',
    ])
    expect(store.state.holds[0]).toMatchObject({ status: 'expired', statusReason: 'ttl' })
    const [payload] = emitted('availability.reservation.expired')
    expect(payload).toEqual({
      tenantId: TENANT,
      organizationId: ORG,
      reservationId: holdId(1),
      sourceType: 'checkout',
      sourceId: makeHold(1).sourceId,
      lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, heldQuantity: 2 }],
      reason: 'ttl',
    })
    expect(mockEmitAvailabilityEvent.mock.calls[0][2]).toEqual({ persistent: true, tenantId: TENANT, organizationId: ORG })
    const sideEffects = wms.emitSideEffects.mock.calls[0][1] as Row
    expect(sideEffects.released).toHaveLength(2)
  })

  it('guards the CAS with the tenant, the organization, status active and expires_at < now', async () => {
    const store = createStore([makeHold(1)])

    await expireAvailabilityReservations(createContainer(store.em, createWms(store.calls)), { tenantId: TENANT }, NOW)

    const casWhere = (store.em.nativeUpdate as jest.Mock).mock.calls[0][1] as Row
    expect(casWhere).toEqual({ id: holdId(1), tenantId: TENANT, organizationId: ORG, status: 'active', expiresAt: { $lt: NOW } })
  })

  it('skips a hold that commit or release moved first: no release, no event', async () => {
    const store = createStore([makeHold(1)])
    store.onCas(() => {
      store.state.holds[0].status = 'committed'
    })
    const wms = createWms(store.calls)

    const result = await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ expiredCount: 0, failedCount: 0 })
    expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    expect(emitted('availability.reservation.expired')).toHaveLength(0)
  })

  it('adds no side effect for a row that is already released', async () => {
    const store = createStore([makeHold(1)])
    const wms = createWms(store.calls, { release: (id) => (id === 'wms-1-a' ? { alreadyReleased: true, touchedBalances: [] } : {}) })

    await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    const sideEffects = wms.emitSideEffects.mock.calls[0][1] as Row
    expect((sideEffects.released as Row[]).map((entry) => entry.reservationId)).toEqual(['wms-1-b'])
    expect(emitted('availability.reservation.expired')).toHaveLength(1)
  })

  it('reports a poison hold, expires the rest of the batch and does not retry it in the same tick', async () => {
    const store = createStore([makeHold(1), makeHold(2), makeHold(3)])
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' })
    const wms = createWms(store.calls, { release: (id) => (id === 'wms-2-a' ? deadlock : {}) })

    const result = await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ expiredCount: 2, failedCount: 1 })
    expect(store.state.holds.map((hold) => hold.status)).toEqual(['expired', 'active', 'expired'])
    expect(wms.releaseInTransaction.mock.calls.filter((call) => (call[2] as Row).reservationId === 'wms-2-a')).toHaveLength(1)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(deadlock, {
      module: 'availability',
      code: 'availability.reservation_expiry_failed',
      attributes: { tenantId: TENANT, organizationId: ORG, holdId: holdId(2) },
    })
    expect(emitted('availability.reservation.expired').map((payload) => payload.reservationId)).toEqual([holdId(1), holdId(3)])
  })

  it('pages by id after the last hold it read, so a failed hold is never read twice in one tick', async () => {
    const holds = Array.from({ length: 201 }, (_, index) => makeHold(index + 1))
    const store = createStore(holds)
    const wms = createWms(store.calls, { release: () => new Error('[internal] always fails') })

    const result = await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ expiredCount: 0, failedCount: 201 })
    expect(store.queries).toHaveLength(2)
    expect(store.queries[0].where).not.toHaveProperty('id')
    expect(store.queries[1].where.id).toEqual({ $gt: holdId(200) })
    expect(store.queries[0].options).toEqual({ limit: 200, orderBy: { id: 'asc' } })
  })

  it('still expires a hold that owns rows when no wms service resolves, without reporting an error', async () => {
    const store = createStore([makeHold(1)])

    const result = await expireAvailabilityReservations(createContainer(store.em, null), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ expiredCount: 1, failedCount: 0 })
    expect(store.state.holds[0].status).toBe('expired')
    expect(mockReportError).not.toHaveBeenCalled()
    expect(emitted('availability.reservation.expired')).toHaveLength(1)
  })

  it('expires a hold without rows and runs no wms side effects for it', async () => {
    const store = createStore([makeHold(1, { wmsReservationIds: [] })])
    const wms = createWms(store.calls)

    await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    expect(wms.emitSideEffects).not.toHaveBeenCalled()
    expect(emitted('availability.reservation.expired')).toHaveLength(1)
  })

  it('reads only the tick tenant: holds of another tenant, not yet due or not active stay untouched', async () => {
    const store = createStore([
      makeHold(1, { tenantId: OTHER_TENANT }),
      makeHold(2, { expiresAt: FUTURE }),
      makeHold(3, { status: 'committed' }),
      makeHold(4, { organizationId: ORG_TWO }),
    ])

    const result = await expireAvailabilityReservations(createContainer(store.em, createWms(store.calls)), { tenantId: TENANT }, NOW)

    expect(result.expiredCount).toBe(1)
    expect(store.state.holds.map((hold) => hold.status)).toEqual(['active', 'active', 'committed', 'expired'])
    expect(store.queries[0].where).toMatchObject({ tenantId: TENANT, status: 'active', expiresAt: { $lt: NOW } })
    expect(store.queries[0].scope).toEqual({ tenantId: TENANT })
    const [payload] = emitted('availability.reservation.expired')
    expect(payload).toMatchObject({ tenantId: TENANT, organizationId: ORG_TWO })
  })

  it('changes nothing on a second run', async () => {
    const store = createStore([makeHold(1)])
    const wms = createWms(store.calls)
    const container = createContainer(store.em, wms)
    await expireAvailabilityReservations(container, { tenantId: TENANT }, NOW)
    mockEmitAvailabilityEvent.mockClear()
    wms.releaseInTransaction.mockClear()

    const second = await expireAvailabilityReservations(container, { tenantId: TENANT }, NOW)

    expect(second).toEqual({ expiredCount: 0, failedCount: 0 })
    expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    expect(mockEmitAvailabilityEvent).not.toHaveBeenCalled()
  })
})

describe('event-id discipline', () => {
  it('emits only availability.reservation.* ids, never a shortfall id', async () => {
    const store = createStore([makeHold(1), makeHold(2), makeHold(3, { expiresAt: FUTURE })])
    const wms = createWms(store.calls, { rows: [wmsRow('wms-3-a')] })

    await expireAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)
    await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    const ids = mockEmitAvailabilityEvent.mock.calls.map((call) => call[0] as string)
    expect(ids).toEqual(['availability.reservation.expired', 'availability.reservation.expired', 'availability.reservation.released'])
    for (const call of mockEmitAvailabilityEvent.mock.calls) {
      expect(call[1]).toEqual(expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))
    }
    for (const id of ids) {
      expect(id.startsWith('availability.reservation.')).toBe(true)
      expect(id).not.toBe('availability.shortfall.detected')
      expect(id).not.toBe('wms.inventory.reservation_shortfall')
    }
  })
})

function wmsRow(id: string, overrides: Row = {}): Row {
  return {
    id,
    tenantId: TENANT,
    organizationId: ORG,
    status: 'active',
    sourceType: 'checkout',
    sourceId: 'session',
    catalogVariantId: VARIANT_ID,
    warehouse: { id: 'warehouse-1' },
    metadata: {},
    ...overrides,
  }
}

const ORDER_ID = '99999999-9999-4999-8999-999999999999'
const RECENT = new Date('2026-12-18T12:00:00.000Z')

function committedHold(index: number, overrides: Row = {}): Row {
  return makeHold(index, { status: 'committed', orderId: ORDER_ID, updatedAt: RECENT, warehouseIds: ['warehouse-1'], ...overrides })
}

function activeRowsOf(hold: Row, overrides: Row = {}): Row[] {
  return (hold.wmsReservationIds as string[]).map((id) => wmsRow(id, { sourceId: hold.sourceId, organizationId: hold.organizationId, ...overrides }))
}

describe('reconcileAvailabilityReservations', () => {
  it('returns zeros and reads nothing without a wms service', async () => {
    const store = createStore([makeHold(1, { expiresAt: FUTURE })])

    const result = await reconcileAvailabilityReservations(createContainer(store.em, null), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ releasedHolds: 0, orphanWmsReleased: 0, convertedHolds: 0, reportedCommittedHolds: 0, failedRepairs: 0 })
    expect(store.queries).toHaveLength(0)
  })

  it('is a no-op on a consistent tenant', async () => {
    const active = makeHold(1, { expiresAt: FUTURE })
    const committed = committedHold(2)
    const store = createStore([active, committed])
    const rows = [...activeRowsOf(active), ...activeRowsOf(committed, { sourceType: 'order', sourceId: ORDER_ID })]
    const wms = createWms(store.calls, { rows })

    const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ releasedHolds: 0, orphanWmsReleased: 0, convertedHolds: 0, reportedCommittedHolds: 0, failedRepairs: 0 })
    expect(mockReportError).not.toHaveBeenCalled()
    expect(mockEmitAvailabilityEvent).not.toHaveBeenCalled()
  })

  describe('drift (a): active hold with a released or missing row', () => {
    it('CASes the hold to released first, then releases only its still-active rows, and emits .released with reason reconciled', async () => {
      const hold = makeHold(1, { expiresAt: FUTURE, wmsReservationIds: ['wms-1-a', 'wms-1-b', 'wms-1-c'] })
      const store = createStore([hold])
      const wms = createWms(store.calls, { rows: [wmsRow('wms-1-a'), wmsRow('wms-1-b', { status: 'released' })] })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.releasedHolds).toBe(1)
      const repair = store.calls.slice(store.calls.indexOf('begin'))
      expect(repair.slice(0, 4)).toEqual(['begin', `cas:${holdId(1)}:active->released`, 'release:wms-1-a:reconciled', 'commit'])
      expect(store.state.holds[0]).toMatchObject({ status: 'released', statusReason: 'reconciled' })
      expect(emitted('availability.reservation.released')).toEqual([
        {
          tenantId: TENANT,
          organizationId: ORG,
          reservationId: holdId(1),
          sourceType: 'checkout',
          sourceId: hold.sourceId,
          lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID, heldQuantity: 2 }],
          reason: 'reconciled',
        },
      ])
      expect(reportedCodes()).toEqual(['availability.drift.active_wms_missing'])
    })

    it('reports nothing when release or commit moved the hold before the CAS', async () => {
      const store = createStore([makeHold(1, { expiresAt: FUTURE })])
      store.onCas(() => {
        store.state.holds[0].status = 'released'
      })
      const wms = createWms(store.calls, { rows: [wmsRow('wms-1-a')] })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.releasedHolds).toBe(0)
      expect(wms.releaseInTransaction).not.toHaveBeenCalled()
      expect(mockReportError).not.toHaveBeenCalled()
      expect(mockEmitAvailabilityEvent).not.toHaveBeenCalled()
    })

    it('reads the rows of a page with one findReservationsByIds per organization, never one per hold', async () => {
      const holds = [
        makeHold(1, { expiresAt: FUTURE }),
        makeHold(2, { expiresAt: FUTURE }),
        makeHold(3, { expiresAt: FUTURE, organizationId: ORG_TWO }),
      ]
      const store = createStore(holds)
      const wms = createWms(store.calls, { rows: holds.flatMap((hold) => activeRowsOf(hold)) })

      await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(store.calls.filter((call) => call.startsWith('find:'))).toEqual([`find:${ORG}`, `find:${ORG_TWO}`])
      expect(wms.findReservationsByIds.mock.calls[0][2]).toEqual({
        tenantId: TENANT,
        organizationId: ORG,
        ids: ['wms-1-a', 'wms-1-b', 'wms-2-a', 'wms-2-b'],
      })
    })

    it('changes nothing on a second run', async () => {
      const store = createStore([makeHold(1, { expiresAt: FUTURE })])
      const wms = createWms(store.calls, { rows: [wmsRow('wms-1-a')] })
      const container = createContainer(store.em, wms)
      await reconcileAvailabilityReservations(container, { tenantId: TENANT }, NOW)
      mockEmitAvailabilityEvent.mockClear()
      mockReportError.mockClear()
      wms.releaseInTransaction.mockClear()

      const second = await reconcileAvailabilityReservations(container, { tenantId: TENANT }, NOW)

      expect(second.releasedHolds).toBe(0)
      expect(wms.releaseInTransaction).not.toHaveBeenCalled()
      expect(mockEmitAvailabilityEvent).not.toHaveBeenCalled()
    })
  })

  describe('drift (b): checkout rows no active or committed hold of their session lists', () => {
    it('keeps rows of active and committed holds and releases rows listed only by a stock_lost or released hold, or by nobody', async () => {
      const active = makeHold(1, { expiresAt: FUTURE })
      const committed = committedHold(2)
      const stockLost = makeHold(3, { status: 'stock_lost', orderId: ORDER_ID })
      const released = makeHold(4, { status: 'released' })
      const store = createStore([active, committed, stockLost, released])
      const checkoutRows = [
        wmsRow('wms-1-a', { sourceId: active.sourceId }),
        wmsRow('wms-2-a', { sourceId: committed.sourceId }),
        wmsRow('wms-3-a', { sourceId: stockLost.sourceId }),
        wmsRow('wms-4-a', { sourceId: released.sourceId }),
        wmsRow('wms-9-a', { sourceId: 'no-hold-session' }),
      ]
      const wms = createWms(store.calls, {
        rows: [...activeRowsOf(active), ...activeRowsOf(committed)],
        checkoutRows,
      })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.orphanWmsReleased).toBe(3)
      const releasedIds = wms.releaseInTransaction.mock.calls.map((call) => (call[2] as Row).reservationId)
      expect(releasedIds).toEqual(['wms-3-a', 'wms-4-a', 'wms-9-a'])
      for (const call of wms.releaseInTransaction.mock.calls) {
        expect(call[2]).toMatchObject({ tenantId: TENANT, organizationId: ORG, reason: 'reconciled' })
      }
      expect(store.state.holds.find((hold) => hold.id === holdId(3))).toMatchObject({ status: 'stock_lost' })
      expect(store.state.holds.find((hold) => hold.id === holdId(4))).toMatchObject({ status: 'released' })
      expect(reportedCodes().filter((code) => code === 'availability.drift.orphan_checkout_row')).toHaveLength(3)
      expect(mockEmitAvailabilityEvent).not.toHaveBeenCalled()
    })

    it('reads candidates older than the maximum TTL and their owners by session, one query per organization', async () => {
      const store = createStore([])
      const checkoutRows = [
        wmsRow('wms-1-a', { sourceId: 'session-1' }),
        wmsRow('wms-1-b', { sourceId: 'session-1' }),
        wmsRow('wms-2-a', { sourceId: 'session-2', organizationId: ORG_TWO }),
      ]
      const wms = createWms(store.calls, { checkoutRows })

      await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(wms.listActiveReservationsBySourceType.mock.calls[0][1]).toEqual({
        tenantId: TENANT,
        sourceType: 'checkout',
        createdBefore: new Date(NOW.getTime() - 3600 * 1000),
        cursor: null,
        limit: 200,
      })
      const ownerQueries = store.queries.filter((query) => query.where.sourceType === 'checkout')
      expect(ownerQueries.map((query) => query.where)).toEqual([
        { tenantId: TENANT, organizationId: ORG, sourceType: 'checkout', sourceId: { $in: ['session-1'] }, status: { $in: ['active', 'committed'] } },
        { tenantId: TENANT, organizationId: ORG_TWO, sourceType: 'checkout', sourceId: { $in: ['session-2'] }, status: { $in: ['active', 'committed'] } },
      ])
    })

    it('ignores a row of another tenant and does not count a row someone else released first', async () => {
      const store = createStore([])
      const wms = createWms(store.calls, {
        checkoutRows: [wmsRow('wms-1-a', { tenantId: OTHER_TENANT }), wmsRow('wms-2-a')],
        release: () => ({ alreadyReleased: true, touchedBalances: [] }),
      })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(wms.releaseInTransaction.mock.calls.map((call) => (call[2] as Row).reservationId)).toEqual(['wms-2-a'])
      expect(result.orphanWmsReleased).toBe(0)
      expect(mockReportError).not.toHaveBeenCalled()
    })
  })

  describe('drift (c): committed hold with active checkout rows', () => {
    it('takes the order demand locks before the first conversion and passes holdId and expectedSourceId', async () => {
      const hold = committedHold(1)
      const store = createStore([hold])
      const wms = createWms(store.calls, { rows: activeRowsOf(hold) })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.convertedHolds).toBe(1)
      const repair = store.calls.slice(store.calls.indexOf('begin'))
      expect(repair).toEqual(['begin', 'lock', 'convert:wms-1-a', 'convert:wms-1-b', 'commit', 'emitSideEffects'])
      expect(wms.lockOrderDemandInTransaction.mock.calls[0][2]).toEqual({
        scope: { tenantId: TENANT, organizationId: ORG },
        orderId: ORDER_ID,
        lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID }],
        warehouseIds: ['warehouse-1'],
      })
      expect(wms.convertInTransaction.mock.calls[0][2]).toEqual({
        tenantId: TENANT,
        organizationId: ORG,
        reservationId: 'wms-1-a',
        sourceType: 'order',
        sourceId: ORDER_ID,
        expectedSourceId: hold.sourceId,
        holdId: holdId(1),
      })
      expect(store.state.holds[0]).toMatchObject({ status: 'committed', orderId: ORDER_ID })
      expect(reportedCodes()).toEqual(['availability.drift.committed_still_checkout'])
    })

    it('counts a hold only when a row actually converted or was released as covered', async () => {
      const holds = [committedHold(1), committedHold(2)]
      const store = createStore(holds)
      const wms = createWms(store.calls, {
        rows: holds.flatMap((hold) => activeRowsOf(hold)),
        convert: (id) => (id.startsWith('wms-1-') ? { outcome: 'already_converted' } : id === 'wms-2-a' ? { outcome: 'covered_released', releasedQuantity: '2' } : { outcome: 'already_converted' }),
      })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.convertedHolds).toBe(1)
    })

    it('reports a not_convertible row and does not repair it', async () => {
      const hold = committedHold(1)
      const store = createStore([hold])
      const wms = createWms(store.calls, {
        rows: activeRowsOf(hold),
        convert: (id) => (id === 'wms-1-a' ? { outcome: 'not_convertible', reason: 'source_mismatch' } : {}),
      })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.convertedHolds).toBe(1)
      const notConvertible = mockReportError.mock.calls.find((call) => ((call[1] as Row).attributes as Row).wmsReservationId === 'wms-1-a')
      expect(notConvertible?.[1]).toMatchObject({
        code: 'availability.drift.committed_still_checkout',
        attributes: { holdId: holdId(1), orderId: ORDER_ID, reason: 'source_mismatch' },
      })
    })

    it('reports a failed repair and goes on with the next hold', async () => {
      const holds = [committedHold(1), committedHold(2, { updatedAt: new Date('2026-12-17T12:00:00.000Z') })]
      const store = createStore(holds)
      const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' })
      const wms = createWms(store.calls, { rows: holds.flatMap((hold) => activeRowsOf(hold)) })
      wms.convertInTransaction.mockRejectedValueOnce(deadlock)

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result).toMatchObject({ convertedHolds: 1, failedRepairs: 1 })
      expect(mockReportError).toHaveBeenCalledWith(deadlock, {
        module: 'availability',
        code: 'availability.drift.repair_failed',
        attributes: { tenantId: TENANT, organizationId: ORG, holdId: holdId(1), orderId: ORDER_ID },
      })
      expect(store.calls).toContain('convert:wms-2-a')
    })
  })

  describe('drift (d): committed hold that lost a row', () => {
    it('ignores a checkout row released as covered and a released order row, and reports a released checkout row and a missing row', async () => {
      const covered = committedHold(1, { wmsReservationIds: ['wms-1-a'] })
      const cancelled = committedHold(2, { wmsReservationIds: ['wms-2-a'] })
      const releasedCheckout = committedHold(3, { wmsReservationIds: ['wms-3-a'] })
      const missing = committedHold(4, { wmsReservationIds: ['wms-4-a'] })
      const store = createStore([covered, cancelled, releasedCheckout, missing])
      const wms = createWms(store.calls, {
        rows: [
          wmsRow('wms-1-a', { status: 'released', metadata: { releasedReason: COVERED_BY_ORDER_RELEASE_REASON } }),
          wmsRow('wms-2-a', { status: 'released', sourceType: 'order', sourceId: ORDER_ID, metadata: { releasedReason: 'sales.order.cancelled' } }),
          wmsRow('wms-3-a', { status: 'released', metadata: { releasedReason: 'manual' } }),
        ],
      })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.reportedCommittedHolds).toBe(2)
      const reported = mockReportError.mock.calls
        .filter((call) => (call[1] as Row).code === 'availability.drift.committed_wms_released')
        .map((call) => ((call[1] as Row).attributes as Row).holdId)
      expect(reported.sort()).toEqual([holdId(3), holdId(4)])
      expect(wms.convertInTransaction).not.toHaveBeenCalled()
      expect(wms.releaseInTransaction).not.toHaveBeenCalled()
    })

    it('reads only holds committed in the last 7 days, newest first (AV3-D1)', async () => {
      const recent = committedHold(1, { wmsReservationIds: ['wms-1-a'] })
      const old = committedHold(2, { wmsReservationIds: ['wms-2-a'], updatedAt: new Date('2026-12-11T12:00:00.000Z') })
      const store = createStore([recent, old])
      const wms = createWms(store.calls, { rows: [] })

      const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

      expect(result.reportedCommittedHolds).toBe(1)
      const committedQuery = store.queries.find((query) => query.where.status === 'committed')
      expect(committedQuery?.where).toEqual({
        tenantId: TENANT,
        status: 'committed',
        updatedAt: { $gte: new Date(NOW.getTime() - 7 * 24 * 3600 * 1000) },
      })
      expect(committedQuery?.options).toEqual({ limit: 200, orderBy: { updatedAt: 'desc', id: 'desc' } })
    })
  })

  it('reads every hold and every candidate row of the tick tenant only', async () => {
    const store = createStore([makeHold(1, { tenantId: OTHER_TENANT, expiresAt: FUTURE }), committedHold(2, { tenantId: OTHER_TENANT })])
    const wms = createWms(store.calls, { rows: [] })

    const result = await reconcileAvailabilityReservations(createContainer(store.em, wms), { tenantId: TENANT }, NOW)

    expect(result).toEqual({ releasedHolds: 0, orphanWmsReleased: 0, convertedHolds: 0, reportedCommittedHolds: 0, failedRepairs: 0 })
    for (const query of store.queries) {
      expect(query.where.tenantId).toBe(TENANT)
      expect(query.scope.tenantId).toBe(TENANT)
    }
    expect(wms.listActiveReservationsBySourceType.mock.calls[0][1]).toMatchObject({ tenantId: TENANT })
  })
})

describe('the covered release reason', () => {
  it('matches the reason wms writes on a fully covered checkout row', () => {
    const wmsSource = readFileSync(
      path.resolve(__dirname, '../../../../../../core/src/modules/wms/lib/wmsReservationService.ts'),
      'utf8',
    )
    expect(wmsSource).toContain(`const COVERED_RELEASE_REASON = '${COVERED_BY_ORDER_RELEASE_REASON}'`)
  })
})
