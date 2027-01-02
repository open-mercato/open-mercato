const mockEmit = jest.fn()
jest.mock('../../events', () => ({
  emitCheckoutEvent: (...args: unknown[]) => mockEmit(...args),
}))
const mockReport = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReport(...args),
}))

import { deliverPendingSessionEvents } from '../sessionPendingEvents'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

function makeContainer(initial: Array<{ eventId: string; payload: Record<string, unknown> }>) {
  const state = { pending: [...initial], log: [] as string[] }
  const em = {
    fork: () => em,
    execute: jest.fn(async (sql: string) => {
      if (sql.trim().startsWith('SELECT')) return state.pending.length > 0 ? [{ head: state.pending[0] }] : []
      state.log.push(`remove:${state.pending[0]?.eventId}`)
      state.pending.shift()
      return []
    }),
  }
  return { state, container: { resolve: (name: string) => (name === 'em' ? em : undefined) } }
}

describe('deliverPendingSessionEvents', () => {
  beforeEach(() => {
    mockEmit.mockReset()
    mockReport.mockReset()
  })

  it('emits each head as an enqueue-only persistent event and removes it only after the emit resolved', async () => {
    const { state, container } = makeContainer([
      { eventId: 'checkout.session.failed', payload: { sessionId: 'session-1', attempt: 1 } },
      { eventId: 'checkout.session.failed', payload: { sessionId: 'session-1', attempt: 2 } },
    ])
    mockEmit.mockImplementation(async (eventId: string) => {
      state.log.push(`emit:${eventId}`)
    })
    await expect(deliverPendingSessionEvents(container, scope, 'session-1')).resolves.toBe(2)
    expect(state.log).toEqual([
      'emit:checkout.session.failed', 'remove:checkout.session.failed',
      'emit:checkout.session.failed', 'remove:checkout.session.failed',
    ])
    expect(mockEmit).toHaveBeenCalledWith('checkout.session.failed', { sessionId: 'session-1', attempt: 1 }, {
      persistent: true, deliverInline: false, tenantId: 'tenant-1', organizationId: 'org-1',
    })
  })

  it('stops at the first rejected emit and keeps that entry and every later one', async () => {
    const { state, container } = makeContainer([
      { eventId: 'checkout.session.failed', payload: { attempt: 1 } },
      { eventId: 'checkout.session.failed', payload: { attempt: 2 } },
    ])
    mockEmit.mockRejectedValueOnce(new Error('queue down'))
    await expect(deliverPendingSessionEvents(container, scope, 'session-1')).resolves.toBe(0)
    expect(state.pending).toHaveLength(2)
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockReport).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'checkout.pending_event_emit_failed' }))
  })

  it('does nothing when no event is pending', async () => {
    const { container } = makeContainer([])
    await expect(deliverPendingSessionEvents(container, scope, 'session-1')).resolves.toBe(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })
})
