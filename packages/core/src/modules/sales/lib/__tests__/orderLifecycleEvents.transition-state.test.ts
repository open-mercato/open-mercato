/** @jest-environment node */

const createForFeatureMock = jest.fn(async (..._args: unknown[]) => undefined)
const reportTelemetryErrorMock = jest.fn()
jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: createForFeatureMock }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => reportTelemetryErrorMock(...args),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { SalesOrder } from '../../data/entities'
import { eventsConfig } from '../../events'
import {
  applyOrderStatusTransitionState,
  notifyStaffOfCreatedOrder,
  ORDER_STAFF_NOTIFICATION_REQUESTED_EVENT,
} from '../orderLifecycleEvents'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function subject(overrides: Partial<SalesOrder> = {}) {
  return { cancellationTransitionId: null, staffNotificationDeferred: false, ...overrides } as Pick<
    SalesOrder,
    'cancellationTransitionId' | 'staffNotificationDeferred'
  >
}

describe('applyOrderStatusTransitionState — cancellation identity', () => {
  it.each(['canceled', 'cancelled', ' canceled '])('mints a transition id when entering %p', (nextStatus) => {
    const order = subject()

    applyOrderStatusTransitionState(order, { previousStatus: 'draft', nextStatus })

    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
  })

  it('mints a transition id for an order created as cancelled', () => {
    const order = subject()

    applyOrderStatusTransitionState(order, { previousStatus: null, nextStatus: 'canceled' })

    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
  })

  it('keeps the stored id when the order stays cancelled, in either spelling', () => {
    const order = subject({ cancellationTransitionId: 'stored-id' })

    applyOrderStatusTransitionState(order, { previousStatus: 'canceled', nextStatus: 'cancelled' })

    expect(order.cancellationTransitionId).toBe('stored-id')
  })

  it.each([
    ['draft', 'confirmed'],
    ['confirmed', 'on_hold'],
    ['canceled', 'confirmed'],
    ['draft', null],
  ])('does not touch the id on %p -> %p', (previousStatus, nextStatus) => {
    const order = subject({ cancellationTransitionId: 'stored-id' })

    applyOrderStatusTransitionState(order, { previousStatus, nextStatus })

    expect(order.cancellationTransitionId).toBe('stored-id')
  })

  it('mints a new id on every later cancellation of a revived order', () => {
    const order = subject()

    applyOrderStatusTransitionState(order, { previousStatus: 'draft', nextStatus: 'canceled' })
    const first = order.cancellationTransitionId
    applyOrderStatusTransitionState(order, { previousStatus: 'canceled', nextStatus: 'draft' })
    applyOrderStatusTransitionState(order, { previousStatus: 'draft', nextStatus: 'canceled' })

    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
    expect(order.cancellationTransitionId).not.toBe(first)
  })

  it('mints an id for a restore from deletion as cancelled', () => {
    const order = subject({ cancellationTransitionId: 'logged-id' })

    applyOrderStatusTransitionState(order, { previousStatus: null, nextStatus: 'canceled', restoredFromDeletion: true })

    expect(order.cancellationTransitionId).toMatch(UUID_PATTERN)
    expect(order.cancellationTransitionId).not.toBe('logged-id')
  })
})

describe('applyOrderStatusTransitionState — deferred staff notification', () => {
  it('claims the deferred notification once, on the first entry into confirmed', () => {
    const order = subject({ staffNotificationDeferred: true })

    expect(applyOrderStatusTransitionState(order, { previousStatus: 'draft', nextStatus: 'confirmed' })).toEqual({
      notifyCreated: true,
    })
    expect(order.staffNotificationDeferred).toBe(false)
    expect(applyOrderStatusTransitionState(order, { previousStatus: 'on_hold', nextStatus: 'confirmed' })).toEqual({
      notifyCreated: false,
    })
  })

  it.each([
    ['draft', 'on_hold'],
    ['draft', 'canceled'],
    ['confirmed', 'confirmed'],
  ])('keeps the flag on %p -> %p', (previousStatus, nextStatus) => {
    const order = subject({ staffNotificationDeferred: true })

    expect(applyOrderStatusTransitionState(order, { previousStatus, nextStatus })).toEqual({ notifyCreated: false })
    expect(order.staffNotificationDeferred).toBe(true)
  })

  it('reports nothing for an order that owes no notification', () => {
    const order = subject()

    expect(applyOrderStatusTransitionState(order, { previousStatus: 'draft', nextStatus: 'confirmed' })).toEqual({
      notifyCreated: false,
    })
  })

  it('claims the notification of a cancelled order revived straight to confirmed', () => {
    const order = subject({ staffNotificationDeferred: true })

    applyOrderStatusTransitionState(order, { previousStatus: 'draft', nextStatus: 'canceled' })

    expect(applyOrderStatusTransitionState(order, { previousStatus: 'canceled', nextStatus: 'confirmed' })).toEqual({
      notifyCreated: true,
    })
  })
})

describe('notifyStaffOfCreatedOrder', () => {
  const order = {
    id: '11111111-1111-4111-8111-111111111111',
    orderNumber: 'SO-1',
    grandTotalGrossAmount: '12.30',
    currencyCode: 'EUR',
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '33333333-3333-4333-8333-333333333333',
  } as SalesOrder

  beforeEach(() => {
    createForFeatureMock.mockReset()
    reportTelemetryErrorMock.mockReset()
  })

  it('declares sales.order.staff_notification.requested as a system event excluded from triggers', () => {
    const def = eventsConfig.events.find((event) => event.id === ORDER_STAFF_NOTIFICATION_REQUESTED_EVENT)
    expect(def).toMatchObject({
      id: 'sales.order.staff_notification.requested',
      category: 'system',
      excludeFromTriggers: true,
    })
  })

  it('emits a persistent event via eventBus without awaiting createForFeature inline', async () => {
    const emit = jest.fn(async () => undefined)
    const ctx = {
      container: {
        resolve: jest.fn((name: string) => (name === 'eventBus' ? { emit } : undefined)),
      },
    } as unknown as CommandRuntimeContext

    await notifyStaffOfCreatedOrder(ctx, order)

    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(
      'sales.order.staff_notification.requested',
      {
        orderId: order.id,
        orderNumber: 'SO-1',
        grandTotalGrossAmount: '12.30',
        currencyCode: 'EUR',
        tenantId: order.tenantId,
        organizationId: order.organizationId,
      },
      {
        persistent: true,
        tenantId: order.tenantId,
        organizationId: order.organizationId,
      },
    )
    expect(createForFeatureMock).not.toHaveBeenCalled()
  })

  it('falls back to inline createForFeature when eventBus is absent', async () => {
    await notifyStaffOfCreatedOrder({ container: {} } as unknown as CommandRuntimeContext, order)

    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'sales.order.created',
        requiredFeature: 'sales.orders.manage',
        sourceEntityId: order.id,
        bodyVariables: expect.objectContaining({ orderNumber: 'SO-1', totalAmount: '12.30 EUR' }),
      }),
      { tenantId: order.tenantId, organizationId: order.organizationId },
    )
  })

  it('falls back to inline createForFeature when eventBus resolution throws', async () => {
    const ctx = {
      container: {
        resolve: jest.fn(() => {
          throw new Error('Could not resolve eventBus')
        }),
      },
    } as unknown as CommandRuntimeContext

    await notifyStaffOfCreatedOrder(ctx, order)

    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
  })

  it('skips both event emission and inline fan-out for a bulk import that opted out', async () => {
    const emit = jest.fn(async () => undefined)
    await notifyStaffOfCreatedOrder(
      {
        container: { resolve: jest.fn(() => ({ emit })) },
        bulkImport: { skipNotifications: true },
      } as unknown as CommandRuntimeContext,
      order,
    )
    await notifyStaffOfCreatedOrder(
      { container: {}, bulkImport: { skipNotifications: true } } as unknown as CommandRuntimeContext,
      order,
    )

    expect(emit).not.toHaveBeenCalled()
    expect(createForFeatureMock).not.toHaveBeenCalled()
  })

  it('never fails the caller and reports telemetry when eventBus emit rejects', async () => {
    const failure = new Error('[internal] queue unavailable')
    const emit = jest.fn().mockRejectedValueOnce(failure)
    const ctx = {
      container: {
        resolve: jest.fn((name: string) => (name === 'eventBus' ? { emit } : undefined)),
      },
    } as unknown as CommandRuntimeContext

    await expect(notifyStaffOfCreatedOrder(ctx, order)).resolves.toBeUndefined()

    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(failure, {
      module: 'sales',
      code: 'sales.order_created_notification_failed',
      attributes: { orderId: order.id },
    })
    expect(createForFeatureMock).not.toHaveBeenCalled()
  })

  it('never fails the caller when the fallback notification cannot be created', async () => {
    const failure = new Error('[internal] notifications down')
    createForFeatureMock.mockRejectedValueOnce(failure)

    await expect(
      notifyStaffOfCreatedOrder({ container: {} } as unknown as CommandRuntimeContext, order),
    ).resolves.toBeUndefined()

    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(failure, {
      module: 'sales',
      code: 'sales.order_created_notification_failed',
      attributes: { orderId: order.id },
    })
  })
})
