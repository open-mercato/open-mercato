/** @jest-environment node */

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const reportTelemetryErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import {
  emitOrderCancelledReplay,
  emitOrderDeletedEvent,
  emitOrderLifecycleEventsForTransition,
} from '../orderLifecycleEvents'

const ORDER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'

function order(status: string | null) {
  return { id: ORDER_ID, orderNumber: 'ORDER-1', status, tenantId: TENANT_ID, organizationId: ORG_ID }
}

const trustedOptions = { persistent: true, tenantId: TENANT_ID, organizationId: ORG_ID }

function emittedIds(): string[] {
  return emitSalesEventMock.mock.calls.map((call) => call[0] as string)
}

describe('emitOrderLifecycleEventsForTransition', () => {
  beforeEach(() => {
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
    reportTelemetryErrorMock.mockReset()
  })

  it('emits a persistent sales.order.confirmed with trusted scope on confirmation', async () => {
    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'draft' })

    expect(emitSalesEventMock).toHaveBeenCalledTimes(1)
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.confirmed',
      {
        id: ORDER_ID,
        orderId: ORDER_ID,
        orderNumber: 'ORDER-1',
        previousStatus: 'draft',
        status: 'confirmed',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
      trustedOptions,
    )
  })

  it('emits a persistent sales.order.cancelled for either spelling', async () => {
    await emitOrderLifecycleEventsForTransition({ order: order('cancelled'), previousStatus: 'confirmed' })
    await emitOrderLifecycleEventsForTransition({ order: order('canceled'), previousStatus: 'draft' })

    expect(emittedIds()).toEqual(['sales.order.cancelled', 'sales.order.cancelled'])
    for (const call of emitSalesEventMock.mock.calls) expect(call[2]).toEqual(trustedOptions)
  })

  it('emits revived and confirmed when a cancelled order is confirmed again', async () => {
    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'canceled' })

    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.confirmed'])
    expect(emitSalesEventMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({ previousStatus: 'canceled', status: 'confirmed', tenantId: TENANT_ID, organizationId: ORG_ID }),
    )
    expect(emitSalesEventMock.mock.calls[0][2]).toEqual(trustedOptions)
  })

  it('emits only revived for a revival to an intermediate status, and only confirmed afterwards', async () => {
    await emitOrderLifecycleEventsForTransition({ order: order('on_hold'), previousStatus: 'cancelled' })
    expect(emittedIds()).toEqual(['sales.order.revived'])

    emitSalesEventMock.mockClear()
    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'on_hold' })
    expect(emittedIds()).toEqual(['sales.order.confirmed'])
  })

  it('never emits revived without a known previous status', async () => {
    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: null })
    await emitOrderLifecycleEventsForTransition({ order: order('draft'), previousStatus: null })

    expect(emittedIds()).toEqual(['sales.order.confirmed'])
  })

  it('emits revived when restoring a deleted non-confirmed live order via undo', async () => {
    await emitOrderLifecycleEventsForTransition({
      order: order('draft'),
      previousStatus: null,
      restoredFromDeletion: true,
    })
    await emitOrderLifecycleEventsForTransition({
      order: order('on_hold'),
      previousStatus: null,
      restoredFromDeletion: true,
    })

    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.revived'])
  })

  it('emits revived and confirmed when restoring a deleted confirmed order via undo', async () => {
    await emitOrderLifecycleEventsForTransition({
      order: order('confirmed'),
      previousStatus: null,
      restoredFromDeletion: true,
    })

    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.confirmed'])
  })

  it('does not emit revived when restoring a deleted cancelled order via undo', async () => {
    await emitOrderLifecycleEventsForTransition({
      order: order('cancelled'),
      previousStatus: null,
      restoredFromDeletion: true,
    })

    expect(emittedIds()).toEqual(['sales.order.cancelled'])
  })

  it('emits nothing when the status did not change or moved between live statuses', async () => {
    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: ' confirmed ' })
    await emitOrderLifecycleEventsForTransition({ order: order('fulfilled'), previousStatus: 'in_fulfillment' })
    await emitOrderLifecycleEventsForTransition({ order: order('canceled'), previousStatus: 'canceled' })

    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('logs and reports a failed emit without throwing', async () => {
    const failure = new Error('[internal] queue unavailable')
    emitSalesEventMock.mockRejectedValueOnce(failure)

    await expect(
      emitOrderLifecycleEventsForTransition({ order: order('canceled'), previousStatus: 'confirmed' }),
    ).resolves.toBeUndefined()

    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'sales', code: 'sales.order_lifecycle_emit_failed' }),
    )
  })
})

describe('emitOrderLifecycleEventsForTransition enqueue order', () => {
  beforeEach(() => {
    emitSalesEventMock.mockReset()
    reportTelemetryErrorMock.mockReset()
  })

  it('enqueues confirmed only after revived has settled', async () => {
    const timeline: string[] = []
    emitSalesEventMock.mockImplementation(async (...args: unknown[]) => {
      timeline.push(`start:${args[0] as string}`)
      await new Promise((resolve) => setImmediate(resolve))
      timeline.push(`end:${args[0] as string}`)
    })

    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'cancelled' })

    expect(timeline).toEqual([
      'start:sales.order.revived',
      'end:sales.order.revived',
      'start:sales.order.confirmed',
      'end:sales.order.confirmed',
    ])
  })

  it('still enqueues confirmed when the revived enqueue fails', async () => {
    const failure = new Error('[internal] queue unavailable')
    emitSalesEventMock.mockRejectedValueOnce(failure).mockResolvedValue(undefined)

    await emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'canceled' })

    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.confirmed'])
    expect(reportTelemetryErrorMock).toHaveBeenCalledTimes(1)
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ attributes: { eventId: 'sales.order.revived', orderId: ORDER_ID } }),
    )
  })
})

describe('emitOrderDeletedEvent', () => {
  beforeEach(() => {
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
  })

  it('emits a persistent sales.order.deleted with identity and trusted scope', async () => {
    await emitOrderDeletedEvent(order('confirmed'))

    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.deleted',
      { id: ORDER_ID, orderId: ORDER_ID, orderNumber: 'ORDER-1', tenantId: TENANT_ID, organizationId: ORG_ID },
      trustedOptions,
    )
  })
})

describe('transitionId on sales.order.cancelled', () => {
  const TRANSITION_ID = '44444444-4444-4444-8444-444444444444'
  const enqueueOnlyOptions = { ...trustedOptions, deliverInline: false }

  beforeEach(() => {
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
    reportTelemetryErrorMock.mockReset()
  })

  it('carries the stored transition id on a cancellation only', async () => {
    const cancelled = { ...order('canceled'), cancellationTransitionId: TRANSITION_ID }
    const revived = { ...order('confirmed'), cancellationTransitionId: TRANSITION_ID }

    await emitOrderLifecycleEventsForTransition({ order: cancelled, previousStatus: 'draft' })
    await emitOrderLifecycleEventsForTransition({ order: revived, previousStatus: 'canceled' })

    expect(emitSalesEventMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({ previousStatus: 'draft', status: 'canceled', transitionId: TRANSITION_ID }),
    )
    for (const call of emitSalesEventMock.mock.calls.slice(1)) {
      expect(call[1]).not.toHaveProperty('transitionId')
    }
  })

  it('omits the key when the order has no stored id', async () => {
    await emitOrderLifecycleEventsForTransition({
      order: { ...order('canceled'), cancellationTransitionId: null },
      previousStatus: 'draft',
    })

    expect(emitSalesEventMock.mock.calls[0][1]).not.toHaveProperty('transitionId')
  })

  it('emits an enqueue-only cancellation with requireCancelledEnqueue', async () => {
    await emitOrderLifecycleEventsForTransition(
      { order: { ...order('canceled'), cancellationTransitionId: TRANSITION_ID }, previousStatus: 'draft' },
      { requireCancelledEnqueue: true },
    )

    expect(emitSalesEventMock).toHaveBeenCalledTimes(1)
    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      expect.objectContaining({ transitionId: TRANSITION_ID }),
      enqueueOnlyOptions,
    )
  })

  it('reports and rethrows a refused enqueue with requireCancelledEnqueue', async () => {
    const failure = new Error('[internal] queue unavailable')
    emitSalesEventMock.mockRejectedValueOnce(failure)

    await expect(
      emitOrderLifecycleEventsForTransition(
        { order: order('canceled'), previousStatus: 'draft' },
        { requireCancelledEnqueue: true },
      ),
    ).rejects.toBe(failure)
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'sales', code: 'sales.order_cancelled_enqueue_failed' }),
    )
  })

  it('keeps the default emit for a confirmation under requireCancelledEnqueue', async () => {
    await emitOrderLifecycleEventsForTransition(
      { order: order('confirmed'), previousStatus: 'canceled' },
      { requireCancelledEnqueue: true },
    )

    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.confirmed'])
    for (const call of emitSalesEventMock.mock.calls) expect(call[2]).toEqual(trustedOptions)
  })
})

describe('emitOrderCancelledReplay', () => {
  const TRANSITION_ID = '55555555-5555-4555-8555-555555555555'

  beforeEach(() => {
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
    reportTelemetryErrorMock.mockReset()
  })

  it('enqueues the cancellation again with the fenced previous status and the stored id', async () => {
    await emitOrderCancelledReplay(
      { ...order('canceled'), cancellationTransitionId: TRANSITION_ID },
      { previousStatus: 'draft' },
    )

    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.cancelled',
      {
        id: ORDER_ID,
        orderId: ORDER_ID,
        orderNumber: 'ORDER-1',
        previousStatus: 'draft',
        status: 'canceled',
        transitionId: TRANSITION_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
      { ...trustedOptions, deliverInline: false },
    )
  })

  it('carries no transition id for an order cancelled before the id existed', async () => {
    await emitOrderCancelledReplay({ ...order('canceled'), cancellationTransitionId: null }, { previousStatus: 'draft' })

    expect(emitSalesEventMock.mock.calls[0][1]).not.toHaveProperty('transitionId')
  })

  it('rethrows a refused enqueue', async () => {
    const failure = new Error('[internal] queue unavailable')
    emitSalesEventMock.mockRejectedValueOnce(failure)

    await expect(
      emitOrderCancelledReplay(order('canceled'), { previousStatus: 'draft' }),
    ).rejects.toBe(failure)
  })
})
