/** @jest-environment node */
const mockExpire = jest.fn(async (..._args: unknown[]) => ({ expiredCount: 0, failedCount: 0 }))
const mockReconcile = jest.fn(async (..._args: unknown[]) => ({
  releasedHolds: 0,
  orphanWmsReleased: 0,
  convertedHolds: 0,
  reportedCommittedHolds: 0,
  failedRepairs: 0,
}))
const mockReportError = jest.fn()

jest.mock('../../lib/reservationSweep', () => ({
  expireAvailabilityReservations: (...args: unknown[]) => mockExpire(...args),
  reconcileAvailabilityReservations: (...args: unknown[]) => mockReconcile(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import type { QueuedJob } from '@open-mercato/queue'
import { AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE } from '../../lib/queues'
import expiryHandle, { metadata as expiryMetadata, type ReservationExpiryTickPayload } from '../reservation-expiry.worker'
import reconciliationHandle, { metadata as reconciliationMetadata } from '../reservation-reconciliation.worker'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'

type Payload = ReservationExpiryTickPayload & Record<string, unknown>

function job(payload: Payload): QueuedJob<Payload> {
  return { id: 'job-1', payload, createdAt: new Date().toISOString() } as QueuedJob<Payload>
}

function context(queueName: string) {
  const resolve = jest.fn((name: string) => {
    throw new Error(`[internal] not registered: ${name}`)
  })
  return { jobId: 'job-1', attemptNumber: 1, queueName, resolve } as never
}

/** What `sanitizeSchedulerTargetPayload` dispatches for the tenant-scoped schedule `lib/scheduling.ts` registers. */
function scheduledTenantTick(tenantId: string): Payload {
  return { scope: { tenantId, organizationId: null } }
}

const workers = [
  { name: 'expiry', handle: expiryHandle, metadata: expiryMetadata, sweep: mockExpire, queue: AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, id: 'availability:expire-reservations', code: 'availability.expire_reservations.failed' },
  { name: 'reconciliation', handle: reconciliationHandle, metadata: reconciliationMetadata, sweep: mockReconcile, queue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE, id: 'availability:reconcile-reservations', code: 'availability.reconcile_reservations.failed' },
]

beforeEach(() => {
  mockExpire.mockClear()
  mockReconcile.mockClear()
  mockReportError.mockClear()
})

describe.each(workers)('availability $name worker', (worker) => {
  it('declares its own queue with concurrency 1', () => {
    expect(worker.metadata).toEqual({ queue: worker.queue, id: worker.id, concurrency: 1 })
  })

  it('runs the sweep for the tenant the scheduler puts into the dispatched scope', async () => {
    const ctx = context(worker.queue)

    await worker.handle(job(scheduledTenantTick(TENANT_ID)), ctx)

    expect(worker.sweep).toHaveBeenCalledTimes(1)
    expect(worker.sweep).toHaveBeenCalledWith(ctx, { tenantId: TENANT_ID })
  })

  it('accepts a top-level tenantId', async () => {
    await worker.handle(job({ tenantId: TENANT_ID }), context(worker.queue))

    expect(worker.sweep).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT_ID })
  })

  it('skips a tick without a tenantId', async () => {
    await worker.handle(job({}), context(worker.queue))
    await worker.handle(job({ scope: { tenantId: null } }), context(worker.queue))

    expect(worker.sweep).not.toHaveBeenCalled()
  })

  it('reports and rethrows a failed tick', async () => {
    const failure = new Error('[internal] boom')
    worker.sweep.mockRejectedValueOnce(failure)

    await expect(worker.handle(job(scheduledTenantTick(TENANT_ID)), context(worker.queue))).rejects.toBe(failure)

    expect(mockReportError).toHaveBeenCalledWith(failure, expect.objectContaining({ module: 'availability', code: worker.code }))
  })
})
