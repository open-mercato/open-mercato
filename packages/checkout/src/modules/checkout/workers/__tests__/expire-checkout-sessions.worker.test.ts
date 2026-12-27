/** @jest-environment node */
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { CheckoutSession, CheckoutSessionEvent } from '../../data/entities'
import type { ExpireCheckoutSessionsJob } from '../expire-checkout-sessions.worker'

type Row = Record<string, unknown>
type StoredSession = Row & { id: string; status: string; expiresAt: Date }
type FindOptions = { limit: number }
type Scope = { tenantId: string; organizationId: string }

let sessions: StoredSession[]
let events: Row[]
let failOn: Set<string>
let interfere: ((id: string) => void) | null

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === '$and') return (value as Row[]).every((part) => matches(row, part))
    if (key === '$or') return (value as Row[]).some((part) => matches(row, part))
    if (key === 'deletedAt') return value === null ? row.deletedAt == null : row.deletedAt === value
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('$in' in value) return (value.$in as unknown[]).includes(row[key])
      const actual = row[key]
      if ('$lt' in value) {
        return actual instanceof Date && value.$lt instanceof Date && actual.getTime() < value.$lt.getTime()
      }
      if ('$gt' in value) {
        const expected = value.$gt
        if (actual instanceof Date && expected instanceof Date) return actual.getTime() > expected.getTime()
        return typeof actual === 'string' && typeof expected === 'string' && actual > expected
      }
    }
    if (value instanceof Date) {
      const actual = row[key]
      return actual instanceof Date && actual.getTime() === value.getTime()
    }
    return row[key] === value
  })
}

const mockFindWithDecryption = jest.fn(async (_em: unknown, _entity: unknown, where: Row, options: FindOptions, _scope?: Scope) =>
  sessions
    .filter((row) => matches(row, where))
    .sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime() || left.id.localeCompare(right.id))
    .slice(0, options.limit)
    .map((row) => ({ ...row })))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [never, never, Row, FindOptions, Scope?])),
}))

const mockEmitCheckoutEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmitCheckoutEvent(...args),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))

import handle from '../expire-checkout-sessions.worker'

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const PAST = new Date('2026-12-18T08:00:00.000Z')

const forbiddenResolves: string[] = []

function makeEm() {
  const em = {
    fork: (): unknown => em,
    transactional: async (callback: (tx: unknown) => Promise<unknown>) => {
      const snapshot = { sessions: sessions.map((row) => ({ ...row })), events: [...events] }
      try {
        return await callback(em)
      } catch (error) {
        sessions.forEach((row, index) => Object.assign(row, snapshot.sessions[index]))
        events.splice(0, events.length, ...snapshot.events)
        throw error
      }
    },
    nativeUpdate: jest.fn(async (entity: unknown, where: Row & { id: string }, set: Row) => {
      expect(entity).toBe(CheckoutSession)
      interfere?.(where.id)
      if (failOn.has(where.id)) throw new Error('database unavailable')
      const matched = sessions.filter((row) => matches(row, where))
      for (const row of matched) Object.assign(row, set)
      return matched.length
    }),
    create: jest.fn((entity: unknown, data: Row) => {
      expect(entity).toBe(CheckoutSessionEvent)
      return { ...data }
    }),
    persist: jest.fn((row: Row) => {
      events.push(row)
    }),
    flush: jest.fn(async () => undefined),
  }
  return em
}

let em: ReturnType<typeof makeEm>

function context(): JobContext & { resolve: <T = unknown>(name: string) => T } {
  return {
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'checkout-expire-sessions',
    resolve: <T,>(name: string): T => {
      if (name === 'em') return em as T
      forbiddenResolves.push(name)
      throw new Error(`[internal] unexpected dependency ${name}`)
    },
  }
}

function job(payload: Partial<ExpireCheckoutSessionsJob> | null): QueuedJob<ExpireCheckoutSessionsJob> {
  return { id: 'job-1', createdAt: '2026-12-18T09:00:00.000Z', payload } as QueuedJob<ExpireCheckoutSessionsJob>
}

let counter = 0
function seed(overrides: Row = {}): StoredSession {
  counter += 1
  const row = {
    id: `session-${String(counter).padStart(3, '0')}`,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    cartId: `cart-${counter}`,
    status: 'open',
    expiresAt: new Date(PAST.getTime() + counter * 1000),
    deletedAt: null,
    ...overrides,
  }
  sessions.push(row)
  return row
}

const run = (payload: Partial<ExpireCheckoutSessionsJob> | null = { tenantId: TENANT_ID, organizationId: ORG_ID }) =>
  handle(job(payload), context())

beforeEach(() => {
  jest.clearAllMocks()
  sessions = []
  events = []
  failOn = new Set()
  interfere = null
  counter = 0
  forbiddenResolves.length = 0
  em = makeEm()
})

describe('checkout expire-checkout-sessions worker', () => {
  it.each([
    [null],
    [{}],
    [{ tenantId: TENANT_ID }],
    [{ organizationId: ORG_ID }],
  ])('throws [internal] for an invalid payload %p', async (payload) => {
    await expect(run(payload as Partial<ExpireCheckoutSessionsJob> | null)).rejects.toThrow('[internal]')
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('throws [internal] for an invalid batch size', async () => {
    await expect(run({ tenantId: TENANT_ID, organizationId: ORG_ID, batchSize: 0 })).rejects.toThrow('[internal]')
  })

  it('expires overdue open and awaiting_approval sessions, writing one event and one emit each', async () => {
    const open = seed()
    const parked = seed({ status: 'awaiting_approval' })

    await run()

    expect(open.status).toBe('expired')
    expect(parked.status).toBe('expired')
    expect(events).toEqual([
      expect.objectContaining({ sessionId: open.id, kind: 'session_expired', actor: 'system', payload: { fromStatus: 'open' } }),
      expect.objectContaining({ sessionId: parked.id, kind: 'session_expired', actor: 'system', payload: { fromStatus: 'awaiting_approval' } }),
    ])
    expect(mockEmitCheckoutEvent.mock.calls).toEqual([
      ['checkout.session.expired', { sessionId: open.id, tenantId: TENANT_ID, organizationId: ORG_ID, cartId: open.cartId, fromStatus: 'open' }],
      ['checkout.session.expired', { sessionId: parked.id, tenantId: TENANT_ID, organizationId: ORG_ID, cartId: parked.cartId, fromStatus: 'awaiting_approval' }],
    ])
  })

  it('writes only status and updatedAt, pinned to the observed status, in the job scope', async () => {
    const row = seed()
    await run()
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      CheckoutSession,
      { id: row.id, tenantId: TENANT_ID, organizationId: ORG_ID, status: 'open' },
      { status: 'expired', updatedAt: expect.any(Date) },
    )
    expect(mockFindWithDecryption.mock.calls[0][4]).toEqual({ tenantId: TENANT_ID, organizationId: ORG_ID })
  })

  it('never touches submitting, awaiting_payment, terminal, future, deleted or other-scope sessions', async () => {
    const untouched = [
      seed({ status: 'submitting' }),
      seed({ status: 'awaiting_payment' }),
      seed({ status: 'completed' }),
      seed({ status: 'canceled' }),
      seed({ expiresAt: new Date(Date.now() + 60_000) }),
      seed({ deletedAt: new Date() }),
      seed({ tenantId: 'tenant-2' }),
      seed({ organizationId: 'org-2' }),
    ]
    const before = untouched.map((row) => row.status)

    await run()

    expect(untouched.map((row) => row.status)).toEqual(before)
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
  })

  it('lets the CAS loser stay silent: no event, no emit, no error', async () => {
    const row = seed()
    interfere = (id) => {
      const target = sessions.find((entry) => entry.id === id)
      if (target) target.status = 'canceled'
    }

    await expect(run()).resolves.toBeUndefined()

    expect(row.status).toBe('canceled')
    expect(events).toEqual([])
    expect(mockEmitCheckoutEvent).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('walks every batch with a keyset cursor', async () => {
    const rows = Array.from({ length: 5 }, () => seed())
    await run({ tenantId: TENANT_ID, organizationId: ORG_ID, batchSize: 2 })
    expect(rows.every((row) => row.status === 'expired')).toBe(true)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(3)
  })

  it('reports a failed row, keeps sweeping, then rethrows so the job is retried', async () => {
    const broken = seed()
    const healthy = seed()
    failOn.add(broken.id)

    await expect(run({ tenantId: TENANT_ID, organizationId: ORG_ID, batchSize: 1 })).rejects.toThrow('database unavailable')

    expect(broken.status).toBe('open')
    expect(healthy.status).toBe('expired')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      module: 'checkout',
      code: 'checkout.session_expiry_failed',
      attributes: expect.objectContaining({ sessionId: broken.id }),
    }))
    expect(mockEmitCheckoutEvent).toHaveBeenCalledTimes(1)
  })

  it('is idempotent under redelivery', async () => {
    seed()
    await run()
    await run()
    expect(events).toHaveLength(1)
    expect(mockEmitCheckoutEvent).toHaveBeenCalledTimes(1)
  })

  it('reports a failed emit without failing the committed expiry', async () => {
    const row = seed()
    mockEmitCheckoutEvent.mockRejectedValueOnce(new Error('bus down'))
    await expect(run()).resolves.toBeUndefined()
    expect(row.status).toBe('expired')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'checkout.session_event_emit_failed' }))
  })

  it('resolves nothing but the entity manager: no link, cart or other peer call', async () => {
    seed()
    seed({ status: 'awaiting_approval' })
    await run()
    expect(forbiddenResolves).toEqual([])
  })
})
