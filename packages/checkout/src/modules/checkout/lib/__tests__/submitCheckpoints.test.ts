import {
  appendPendingSessionEvents,
  writeCheckpoint,
  writeFailedTerminal,
  writeReopenTerminal,
} from '../submitCheckpoints'
import { CheckoutSessionEvent } from '../../data/entities'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const session = { id: 'session-1', cartId: 'cart-1', linkId: 'link-1' }

type Call = { sql: string; params: unknown[] }

function makeEm(answer: (sql: string) => unknown[] = () => [{ id: 'row' }]) {
  const calls: Call[] = []
  const em = {
    calls,
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
      return answer(sql)
    }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(em)),
  }
  return em
}

describe('writeCheckpoint', () => {
  it('pins the write to the session, the attempt, the eligible statuses and the expected prior checkpoint', async () => {
    const em = makeEm()
    await expect(writeCheckpoint(em as never, scope, {
      sessionId: 'session-1',
      attempt: 3,
      eligibleStatuses: ['submitting'],
      expectedPrior: [null],
      set: { submitProgress: 'locked' },
    })).resolves.toBe(true)
    const [{ sql, params }] = em.calls
    expect(sql).toContain('SET submit_progress = ?, updated_at = clock_timestamp()')
    expect(sql).toContain('AND submit_attempt = ?')
    expect(sql).toContain('AND status IN (?)')
    expect(sql).toContain('AND (submit_progress IS NULL)')
    expect(params).toEqual(['locked', 'session-1', 'tenant-1', 'org-1', 3, 'submitting'])
  })

  it('returns false when no row matches, so the caller re-reads instead of overwriting', async () => {
    const em = makeEm(() => [])
    await expect(writeCheckpoint(em as never, scope, {
      sessionId: 'session-1',
      attempt: 1,
      eligibleStatuses: ['submitting'],
      expectedPrior: ['locked'],
      set: { submitProgress: 'stock_reserved' },
    })).resolves.toBe(false)
    expect(em.calls).toHaveLength(1)
  })

  it('sets sales_order_id only when it is still null, with the compensating checkpoint (R40)', async () => {
    const em = makeEm()
    await writeCheckpoint(em as never, scope, {
      sessionId: 'session-1',
      attempt: 1,
      eligibleStatuses: ['submitting'],
      expectedPrior: ['document_created', 'stock_reserved'],
      set: { submitProgress: 'compensating', failureCode: 'totals_mismatch', salesOrderIdIfNull: 'order-1' },
    })
    const [{ sql, params }] = em.calls
    expect(sql).toContain('sales_order_id = coalesce(sales_order_id, ?)')
    expect(sql).toContain('submit_progress IN (?, ?)')
    expect(params.slice(0, 3)).toEqual(['compensating', 'totals_mismatch', 'order-1'])
  })

  it('writes nothing without an eligible status or prior checkpoint', async () => {
    const em = makeEm()
    await expect(writeCheckpoint(em as never, scope, {
      sessionId: 'session-1', attempt: 1, eligibleStatuses: [], expectedPrior: [null], set: { submitProgress: 'locked' },
    })).resolves.toBe(false)
    expect(em.execute).not.toHaveBeenCalled()
  })
})

describe('appendPendingSessionEvents', () => {
  it('appends to the existing list and never assigns it', async () => {
    const em = makeEm()
    await appendPendingSessionEvents(em as never, scope, 'session-1', [{ eventId: 'checkout.session.failed', payload: { sessionId: 'session-1' } }])
    const [{ sql, params }] = em.calls
    expect(sql).toContain("SET pending_events = coalesce(pending_events, '[]'::jsonb) || ?::jsonb")
    expect(JSON.parse(params[0] as string)).toEqual([{ eventId: 'checkout.session.failed', payload: { sessionId: 'session-1' } }])
  })
})

describe('terminal writes', () => {
  const result = { code: 'stock_shortfall', httpStatus: 409 }

  it('reopen: a lost claim writes nothing else', async () => {
    const em = makeEm(() => [])
    await expect(writeReopenTerminal(em as never, scope, { session, attempt: 2, result, atStep: '3', actions: ['release_stock'] })).resolves.toBe(false)
    expect(em.calls).toHaveLength(1)
    expect(em.create).not.toHaveBeenCalled()
  })

  it('reopen: opens the session, releases the slot, fails the attempt row and records the compensation', async () => {
    const em = makeEm()
    await expect(writeReopenTerminal(em as never, scope, { session, attempt: 2, result, atStep: '3', actions: ['release_stock', 'unlock'] })).resolves.toBe(true)
    expect(em.calls[0].sql).toContain("submit_progress IN (?)")
    expect(em.calls[0].params).toEqual(expect.arrayContaining(['open', 'reopening']))
    expect(em.calls.some((call) => call.sql.includes('SET link_slot_attempt = NULL'))).toBe(true)
    const attemptRow = em.calls.find((call) => call.sql.startsWith('UPDATE checkout_session_attempts'))
    expect(attemptRow?.params.slice(0, 2)).toEqual(['failed', JSON.stringify(result)])
    expect(em.create).toHaveBeenCalledWith(CheckoutSessionEvent, expect.objectContaining({
      kind: 'compensation',
      payload: { attempt: 2, atStep: '3', actions: ['release_stock', 'unlock'], failureCode: 'stock_shortfall', status: 'open' },
    }))
    expect(em.calls.some((call) => call.sql.includes('pending_events'))).toBe(false)
  })

  it('failed + compensated releases the slot and appends checkout.session.failed', async () => {
    const em = makeEm()
    await writeFailedTerminal(em as never, scope, {
      session, attempt: 2, failureCode: 'totals_mismatch', result: { code: 'totals_mismatch', httpStatus: 500 }, salesOrderId: 'order-1', compensated: true,
    })
    expect(em.calls[0].params).toEqual(expect.arrayContaining(['failed', 'compensated', 'totals_mismatch']))
    expect(em.calls.some((call) => call.sql.includes('SET link_slot_attempt = NULL'))).toBe(true)
    const append = em.calls.find((call) => call.sql.includes('pending_events'))
    expect(JSON.parse(append?.params[0] as string)).toEqual([{
      eventId: 'checkout.session.failed',
      payload: { sessionId: 'session-1', tenantId: 'tenant-1', organizationId: 'org-1', cartId: 'cart-1', attempt: 2, failureCode: 'totals_mismatch' },
    }])
  })

  it('failed at compensating keeps the slot held', async () => {
    const em = makeEm()
    await writeFailedTerminal(em as never, scope, {
      session, attempt: 2, failureCode: 'totals_mismatch', result: { code: 'totals_mismatch', httpStatus: 500 }, salesOrderId: 'order-1', compensated: false,
    })
    expect(em.calls[0].params).toEqual(expect.arrayContaining(['failed', 'compensating']))
    expect(em.calls.some((call) => call.sql.includes('link_slot_attempt'))).toBe(false)
    expect(em.calls.some((call) => call.sql.includes('pending_events'))).toBe(true)
  })
})
