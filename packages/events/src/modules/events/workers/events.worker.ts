import { databaseTenantInferred, eventScopeProvenanceVersion, hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveWorkerCacheTenantId, runWithNormalizedCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'
import { currentDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { QueuedJob, JobContext, WorkerMeta } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { trimToUndefined } from '@open-mercato/shared/lib/string'
import type { ScopedResolveContainer } from '@open-mercato/shared/lib/di/scopedContainer'
import type { EmitOptions, EventBus, QueuedDispatchResult } from '../../../types'

/** An `EventBus` proven at runtime to implement the optional `dispatchQueued`. */
type DispatchCapableBus = EventBus & Required<Pick<EventBus, 'dispatchQueued'>>

export const EVENTS_QUEUE_NAME = 'events'

const logger = createLogger('events')

const DEFAULT_CONCURRENCY = 1
const MAX_CONCURRENCY = 20

export function resolveEventsWorkerConcurrency(raw: string | undefined): number {
  const parsed = parseNumberWithDefault(raw, DEFAULT_CONCURRENCY, { integer: true, min: 1 })
  return Math.min(parsed, MAX_CONCURRENCY)
}

export const metadata: WorkerMeta = {
  queue: EVENTS_QUEUE_NAME,
  concurrency: resolveEventsWorkerConcurrency(process.env.WORKERS_EVENTS_CONCURRENCY),
}

type EventJobPayload = {
  event: string
  payload: unknown
  options?: Pick<EmitOptions, 'tenantId' | 'organizationId' | 'organizationIds' | 'allowAllTenants' | 'causation'>
  scopeProvenance?: number
  /**
   * Producer stamp: the emitting process already ran the persistent subscribers
   * inline because single-delivery was reconciled off there. Dispatching again
   * here would double-run them, so the job is a no-op.
   */
  persistentDeliveredInline?: boolean
  /**
   * Optional subscriber-ID allowlist for isolated retry jobs. When set, only
   * these persistent subscribers run so already-succeeded sibling subscribers
   * are never replayed.
   */
  targetSubscriberIds?: string[]
}

type HandlerContext = {
  resolve: <T = unknown>(name: string) => T
  /** The per-job REAL container, when `createPerJobWorkerHandler`'s factory has one. */
  container?: ScopedResolveContainer
  eventName?: string
  tenantId?: string | null
  organizationId?: string | null
}

/**
 * Resolves the DI event bus that owns subscriber dispatch for this job.
 *
 * The worker deliberately has no subscriber registry of its own. It used to build
 * one from `getCliModules()`, which is populated only by the `mercato` bin, so any
 * process that started a worker another way dispatched zero subscribers and
 * completed the job silently - dropping webhook deliveries, workflow event
 * triggers and business-rule triggers with no error and no log. The per-job
 * request container already carries a bus with every module subscriber registered,
 * so that is the single source of truth. When it is missing, fail the job loudly
 * rather than repeat the silent drop.
 */
function resolveEventBus(ctx: HandlerContext, event: string): DispatchCapableBus {
  let bus: unknown
  try {
    bus = ctx.resolve('eventBus')
  } catch (error) {
    throw new Error(
      `[internal] Events worker cannot dispatch "${event}": no "eventBus" in the job container ` +
      `(${error instanceof Error ? error.message : String(error)}). The events worker must run inside a ` +
      `bootstrapped process, e.g. \`mercato queue worker events\` or \`mercato queue worker --all\`. ` +
      `Failing the job so it retries instead of dropping the event's subscribers.`,
    )
  }
  if (!bus || typeof (bus as EventBus).dispatchQueued !== 'function') {
    throw new Error(
      `[internal] Events worker cannot dispatch "${event}": the resolved "eventBus" has no ` +
      `dispatchQueued(). Either the bus failed to initialize and the degraded no-op fallback is in ` +
      `place, or a stale @open-mercato/events build is loaded alongside a newer one. Failing the job ` +
      `so it retries instead of dropping the event's subscribers.`,
    )
  }
  return bus as DispatchCapableBus
}

function reportFailures(event: string, results: QueuedDispatchResult[]): void {
  // Keyed on `ok`, never on `error !== undefined`: a handler can reject with
  // `undefined`, which would otherwise be scored as a success and the job
  // completed despite a failed subscriber.
  const failures = results.filter((result) => !result.ok)
  if (failures.length === 0) {
    return
  }

  for (const failure of failures) {
    logger.error('Subscriber failed for event', {
      event,
      subscriberId: failure.subscriberId,
      err: failure.error,
    })
  }

  const failedIds = failures.map((failure) => failure.subscriberId).join(', ')
  throw new Error(
    `[internal] ${failures.length}/${results.length} subscriber(s) failed for event "${event}": ${failedIds}`,
  )
}

// Event names already reported as having no subscriber. The empty-result case is
// worth surfacing once - it is the residual silent-loss path - but an install
// carrying none of the wildcard persistent subscribers (webhooks outbound,
// workflow triggers, business-rule triggers) would otherwise log one `warn` per
// queued event forever, and a warning that fires in steady state is one operators
// learn to skip past.
const MAX_REPORTED_EVENTS_WITHOUT_SUBSCRIBERS = 1_000
const eventsReportedWithoutSubscribers = new Set<string>()
const QUEUED_CACHE_TENANT_SYMBOL = Symbol.for('@open-mercato/events/queued-cache-tenant')

/**
 * Events worker handler.
 * Dispatches queued events to the subscribers registered on the DI event bus.
 * Each subscriber is isolated - failures in one don't affect others.
 */
export default async function handle(
  job: QueuedJob<EventJobPayload>,
  ctx: JobContext & HandlerContext
): Promise<void> {
  const { event, payload, options, scopeProvenance, persistentDeliveredInline } = job.payload
  const retryState = job.metadata?.retryState as { targetSubscriberIds?: unknown } | undefined
  const savedIds = ctx.attemptNumber > 1 ? retryState?.targetSubscriberIds : undefined
  const targetSubscriberIds = Array.isArray(savedIds) && savedIds.length > 0 && savedIds.every(id => typeof id === 'string')
    ? savedIds as string[]
    : job.payload.targetSubscriberIds
  if (persistentDeliveredInline) {
    return
  }

  const cacheTenantId = resolveWorkerCacheTenantId({
    databaseContext: currentDatabaseExecutionContext(),
    payload: job.payload,
    metadata: job.metadata,
  })

  await runWithNormalizedCacheTenant(cacheTenantId, async () => {
    const bus = resolveEventBus(ctx, event)
    const inferredTenant = hasDatabaseInferredTenant(options)
    const unprovenLegacyTenant = scopeProvenance !== eventScopeProvenanceVersion
      && !inferredTenant
      && trimToUndefined(options?.tenantId) !== undefined
      && trimToUndefined(options?.organizationId) === undefined
    if (unprovenLegacyTenant) {
      logger.warn('Outbound webhook dispatch withheld for legacy queued event without producer scope provenance', {
        event,
        jobId: ctx.jobId,
      })
    }
    const dispatchOptions = {
      tenantId: options?.tenantId,
      organizationId: options?.organizationId,
      organizationIds: options?.organizationIds,
      allowAllTenants: options?.allowAllTenants,
      ...(options?.causation ? { causation: options.causation } : {}),
      ...(inferredTenant || unprovenLegacyTenant ? databaseTenantInferred : {}),
    }
    const queuedDispatchOptions = Object.defineProperty(
      { ...dispatchOptions },
      QUEUED_CACHE_TENANT_SYMBOL,
      { value: cacheTenantId, enumerable: false },
    )
    // `ctx.resolve` is the per-job request container `createPerJobWorkerHandler`
    // built for this job. Handing it to the bus keeps subscribers on that job's
    // `em` instead of whichever container happened to construct the bus.
    // `ctx.container` (when present) is that SAME container with `.register()` —
    // see `SubscriberContext.container`'s own doc for why a bound resolve alone
    // cannot support a persistent subscriber's trusted-auth override.
    const results = await bus.dispatchQueued(
      event,
      payload,
      queuedDispatchOptions,
      ctx.resolve,
      ctx.container,
      targetSubscriberIds,
    )

    // A resolvable bus with an empty registry is the residual silent-loss path:
    // `core/bootstrap.ts` logs and continues when `getModules()` fails, leaving a
    // valid bus with no subscribers, and this job would then complete green.
    // Zero subscribers is legitimate for an event nobody listens to, so this
    // cannot throw - but at job-dispatch time it is more often a bug than a no-op,
    // so make it visible rather than silent. Once per event name: see the note on
    // `eventsReportedWithoutSubscribers`.
    if (results.length === 0) {
      if (Array.isArray(targetSubscriberIds) && targetSubscriberIds.length > 0) {
        logger.warn('Targeted retry event matched zero subscribers', {
          event,
          jobId: ctx.jobId,
          targetSubscriberIds,
        })
        reportTelemetryError(new Error('[internal] Targeted retry event matched zero subscribers'), {
          module: 'events',
          code: 'events.targeted_retry_missing_subscribers',
          attributes: { event },
        })
        return
      }
      const alreadyReported = eventsReportedWithoutSubscribers.has(event)
      if (!alreadyReported) {
        if (eventsReportedWithoutSubscribers.size >= MAX_REPORTED_EVENTS_WITHOUT_SUBSCRIBERS) {
          const oldest = eventsReportedWithoutSubscribers.values().next().value
          if (oldest !== undefined) eventsReportedWithoutSubscribers.delete(oldest)
        }
        eventsReportedWithoutSubscribers.add(event)
      }
      if (alreadyReported) {
        logger.debug('Queued event dispatched to zero subscribers', { event, jobId: ctx.jobId })
        return
      }
      logger.warn('Queued event dispatched to zero subscribers', { event, jobId: ctx.jobId })
      return
    }

    if (targetSubscriberIds?.length) {
      const matched = new Set(results.map((result) => result.subscriberId))
      const missing = targetSubscriberIds.filter((id) => !matched.has(id))
      if (missing.length) {
        logger.warn('Targeted retry subscribers no longer registered', { event, jobId: ctx.jobId, targetSubscriberIds: missing })
        reportTelemetryError(new Error('[internal] Targeted retry subscribers unavailable'), {
          module: 'events',
          code: 'events.targeted_retry_missing_subscribers',
          attributes: { event, count: missing.length },
        })
      }
    }

    const failures = results.filter((result) => !result.ok)
    if (
      failures.length > 0 &&
      failures.length < results.length &&
      new Set(results.map((result) => result.subscriberId)).size === results.length &&
      typeof bus.enqueueQueuedRetry === 'function'
    ) {
      for (const failure of failures) {
        const sanitizedError = new Error('[internal] Isolated event subscriber failed')
        reportTelemetryError(sanitizedError, {
          module: 'events',
          code: 'events.subscriber_failed',
          attributes: { event, subscriberId: failure.subscriberId },
        })
        logger.error('Subscriber failed for event', {
          event,
          subscriberId: failure.subscriberId,
          err: failure.error,
        })
      }
      const failedSubscriberIds = failures.map((failure) => failure.subscriberId)
      try {
        await bus.enqueueQueuedRetry(event, payload, dispatchOptions, failedSubscriberIds)
        return
      } catch {
        const enqueueError = new Error('[internal] Failed to enqueue isolated event retry')
        reportTelemetryError(enqueueError, { module: 'events', code: 'events.retry_enqueue_failed' })
        for (const failure of failures) {
          logger.error('Failed to enqueue isolated retry for subscriber', {
            event,
            subscriberId: failure.subscriberId,
            err: enqueueError,
          })
        }
        // When the broker cannot accept a new job, the existing job retries
        // with only the unfinished targets, using its original attempt budget.
        await ctx.saveRetryState?.({ targetSubscriberIds: failedSubscriberIds })
        const failedIds = failedSubscriberIds.join(', ')
        throw new Error(
          `[internal] ${failures.length}/${results.length} subscriber(s) failed for event "${event}": ${failedIds}`,
        )
      }
    }

    reportFailures(event, results)
  })
}

/**
 * @deprecated The worker no longer keeps a listener cache; subscriber resolution
 * lives on the DI event bus. Kept as a no-op for one minor so existing callers
 * (tests, custom worker harnesses) keep compiling.
 */
export function clearListenerCache(): void {}
