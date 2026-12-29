import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE } from '../lib/queues'
import type { Resolver } from '../lib/reservationCommands'
import { reconcileAvailabilityReservations } from '../lib/reservationSweep'

const logger = createLogger('availability').child({ component: 'reservation-reconciliation-worker' })

/** The scheduler dispatches `{ scope: { tenantId, organizationId: null } }` for a tenant schedule; a top-level `tenantId` is accepted too. */
export type ReservationReconciliationTickPayload = {
  scope?: { tenantId?: string | null }
  tenantId?: string | null
}

export const metadata: WorkerMeta = {
  queue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE,
  id: 'availability:reconcile-reservations',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export default async function handle(job: QueuedJob<ReservationReconciliationTickPayload>, ctx: HandlerContext): Promise<void> {
  const raw = (job?.payload ?? {}) as ReservationReconciliationTickPayload
  const tenantId = raw.scope?.tenantId ?? raw.tenantId ?? null
  if (!tenantId) {
    logger.warn('availability:reconcile-reservations skipping tick: payload has no tenantId', { payload: raw })
    return
  }

  try {
    await reconcileAvailabilityReservations(ctx as unknown as Resolver, { tenantId })
  } catch (error) {
    logger.error('availability:reconcile-reservations tick failed', { tenantId, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'availability', code: 'availability.reconcile_reservations.failed', attributes: { tenantId } })
    throw error
  }
}
