/** @jest-environment node */

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const reportTelemetryErrorMock = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import { emitOrderDeletedEvent, emitOrderLifecycleEventsForTransition } from '../orderLifecycleEvents'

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

  it('emits a persistent sales.order.confirmed with trusted scope on confirmation', () => {
    emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'draft' })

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

  it('emits a persistent sales.order.cancelled for either spelling', () => {
    emitOrderLifecycleEventsForTransition({ order: order('cancelled'), previousStatus: 'confirmed' })
    emitOrderLifecycleEventsForTransition({ order: order('canceled'), previousStatus: 'draft' })

    expect(emittedIds()).toEqual(['sales.order.cancelled', 'sales.order.cancelled'])
    for (const call of emitSalesEventMock.mock.calls) expect(call[2]).toEqual(trustedOptions)
  })

  it('emits revived and confirmed when a cancelled order is confirmed again', () => {
    emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'canceled' })

    expect(emittedIds()).toEqual(['sales.order.revived', 'sales.order.confirmed'])
    expect(emitSalesEventMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({ previousStatus: 'canceled', status: 'confirmed', tenantId: TENANT_ID, organizationId: ORG_ID }),
    )
    expect(emitSalesEventMock.mock.calls[0][2]).toEqual(trustedOptions)
  })

  it('emits only revived for a revival to an intermediate status, and only confirmed afterwards', () => {
    emitOrderLifecycleEventsForTransition({ order: order('on_hold'), previousStatus: 'cancelled' })
    expect(emittedIds()).toEqual(['sales.order.revived'])

    emitSalesEventMock.mockClear()
    emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: 'on_hold' })
    expect(emittedIds()).toEqual(['sales.order.confirmed'])
  })

  it('never emits revived without a known previous status', () => {
    emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: null })
    emitOrderLifecycleEventsForTransition({ order: order('draft'), previousStatus: null })

    expect(emittedIds()).toEqual(['sales.order.confirmed'])
  })

  it('emits nothing when the status did not change or moved between live statuses', () => {
    emitOrderLifecycleEventsForTransition({ order: order('confirmed'), previousStatus: ' confirmed ' })
    emitOrderLifecycleEventsForTransition({ order: order('fulfilled'), previousStatus: 'in_fulfillment' })
    emitOrderLifecycleEventsForTransition({ order: order('canceled'), previousStatus: 'canceled' })

    expect(emitSalesEventMock).not.toHaveBeenCalled()
  })

  it('logs and reports a failed emit without throwing', async () => {
    const failure = new Error('[internal] queue unavailable')
    emitSalesEventMock.mockRejectedValueOnce(failure)

    expect(() =>
      emitOrderLifecycleEventsForTransition({ order: order('canceled'), previousStatus: 'confirmed' }),
    ).not.toThrow()
    await new Promise((resolve) => setImmediate(resolve))

    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ module: 'sales', code: 'sales.order_lifecycle_emit_failed' }),
    )
  })
})

describe('emitOrderDeletedEvent', () => {
  beforeEach(() => {
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
  })

  it('emits a persistent sales.order.deleted with identity and trusted scope', () => {
    emitOrderDeletedEvent(order('confirmed'))

    expect(emitSalesEventMock).toHaveBeenCalledWith(
      'sales.order.deleted',
      { id: ORDER_ID, orderId: ORDER_ID, orderNumber: 'ORDER-1', tenantId: TENANT_ID, organizationId: ORG_ID },
      trustedOptions,
    )
  })
})
