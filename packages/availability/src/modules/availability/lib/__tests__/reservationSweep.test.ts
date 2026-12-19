/** @jest-environment node */
import { AvailabilityReservation } from '../../data/entities'
import { expireAvailabilityReservations } from '../reservationSweep'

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

function createWms(calls: string[], options: { release?: ReleaseBehaviour } = {}) {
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
    findReservationsByIds: jest.fn(async () => []),
    convertInTransaction: jest.fn(),
    lockOrderDemandInTransaction: jest.fn(async () => new Map<string, number>()),
    listActiveReservationsBySourceType: jest.fn(async () => []),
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
    const store = createStore([makeHold(1), makeHold(2)])

    await expireAvailabilityReservations(createContainer(store.em, createWms(store.calls)), { tenantId: TENANT }, NOW)

    const ids = mockEmitAvailabilityEvent.mock.calls.map((call) => call[0] as string)
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) {
      expect(id.startsWith('availability.reservation.')).toBe(true)
      expect(id).not.toBe('availability.shortfall.detected')
      expect(id).not.toBe('wms.inventory.reservation_shortfall')
    }
    expect(reportedCodes()).toEqual([])
  })
})
