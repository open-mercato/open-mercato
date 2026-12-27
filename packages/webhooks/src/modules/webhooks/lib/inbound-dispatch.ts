import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  WebhookHandlerContext,
  WebhookHandlerPayload,
  WebhookHandlerResult,
} from '@open-mercato/shared/lib/webhooks'
import { WebhookIngestionEntity } from '../data/entities'
import { emitWebhooksEvent } from '../events'
import { resolveWebhookHandlers } from './inbound-registry'
import { enqueueInboundDispatch } from './queue'

const MAX_HANDLER_RESULTS = 50
const MAX_ERROR_MESSAGE_LENGTH = 1024
const CLAIM_RECHECK_MARGIN_MS = 1_000
const MAX_CLAIM_ATTEMPTS = 2
const MAX_RECLAIM_LIMIT = 200
const MAX_RECLAIM_THROTTLE_ENTRIES = 1_000

export const INBOUND_DISPATCH_LEASE_ENV_VAR = 'OM_WEBHOOKS_INBOUND_DISPATCH_LEASE_MS'
export const DEFAULT_INBOUND_DISPATCH_LEASE_MS = 5 * 60 * 1000
export const MIN_INBOUND_DISPATCH_LEASE_MS = 1_000
export const MAX_INBOUND_DISPATCH_LEASE_MS = 24 * 60 * 60 * 1000
export const DEFAULT_STALE_RECLAIM_LIMIT = 25
export const DEFAULT_STALE_RECLAIM_INTERVAL_MS = 60_000

const logger = createLogger('webhooks').child({ component: 'inbound-dispatch' })
const reclaimThrottleByScope = new Map<string, number>()

export type InboundDispatchJob = {
  ingestionId: string
  sourceKey: string
  eventType: string
  tenantId: string
  organizationId: string
}

export type ProcessInboundDispatchOptions = {
  leaseMs?: number
  scheduleRecheck?: boolean
  now?: () => Date
}

export type ReclaimStaleInboundIngestionsOptions = {
  tenantId: string
  organizationId: string
  sourceKey?: string
  limit?: number
  leaseMs?: number
  now?: Date
  startLocalWorker?: boolean
}

export type MaybeReclaimStaleInboundIngestionsOptions = ReclaimStaleInboundIngestionsOptions & {
  intervalMs?: number
}

export type ReclaimStaleInboundIngestionsResult = {
  scanned: number
  enqueued: number
  failed: number
}

export function resolveInboundDispatchLeaseMs(overrideMs?: number): number {
  if (overrideMs !== undefined) {
    if (Number.isFinite(overrideMs) && overrideMs > 0) {
      return Math.min(MAX_INBOUND_DISPATCH_LEASE_MS, Math.max(1, Math.floor(overrideMs)))
    }
    return DEFAULT_INBOUND_DISPATCH_LEASE_MS
  }
  const parsed = parseNumberWithDefault(
    process.env[INBOUND_DISPATCH_LEASE_ENV_VAR],
    DEFAULT_INBOUND_DISPATCH_LEASE_MS,
    { integer: true, min: MIN_INBOUND_DISPATCH_LEASE_MS },
  )
  return Math.min(MAX_INBOUND_DISPATCH_LEASE_MS, parsed)
}

function sanitizeJobIdSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '-')
  return cleaned.length > 0 ? cleaned : 'unknown'
}

export function buildInboundRecheckJobId(ingestionId: string, leaseExpiresAtMs: number): string {
  return `webhook-inbound-recheck-${sanitizeJobIdSegment(ingestionId)}-${Math.max(0, Math.floor(leaseExpiresAtMs))}`
}

export function buildInboundReclaimJobId(ingestionId: string, windowBucket: number): string {
  return `webhook-inbound-reclaim-${sanitizeJobIdSegment(ingestionId)}-${Math.max(0, Math.floor(windowBucket))}`
}

/** @internal Reset the per-process stale-reclaim throttle map in unit tests. */
export function resetInboundDispatchReclaimThrottle(): void {
  reclaimThrottleByScope.clear()
}

function truncateError(message: string): string {
  return message.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`
    : message
}

function moduleOfHandler(handlerId: string): string {
  const separatorIndex = handlerId.indexOf(':')
  return separatorIndex > 0 ? handlerId.slice(0, separatorIndex) : handlerId
}

function safeReportError(
  error: unknown,
  code: string,
  attributes: Record<string, string | number | boolean>,
): void {
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'webhooks',
      code,
      attributes,
    })
  } catch {
    logger.warn('Failed to report inbound dispatch telemetry error', { code, ...attributes })
  }
}

function mergeHandlerResults(
  previousResults: WebhookHandlerResult[],
  currentResults: WebhookHandlerResult[],
): WebhookHandlerResult[] {
  const merged = [...currentResults]
  const seenIds = new Set(currentResults.map((result) => result.handlerId))
  for (const previous of previousResults) {
    if (!previous?.handlerId || seenIds.has(previous.handlerId)) continue
    seenIds.add(previous.handlerId)
    merged.push(previous)
  }
  return merged
}

async function scheduleInboundDispatchClaimRecheck(
  job: InboundDispatchJob,
  remainingMs: number,
  leaseExpiresAtMs: number,
): Promise<void> {
  const delayMs = Math.min(
    MAX_INBOUND_DISPATCH_LEASE_MS,
    Math.max(0, Math.ceil(remainingMs)) + CLAIM_RECHECK_MARGIN_MS,
  )
  await enqueueInboundDispatch(
    {
      ingestionId: job.ingestionId,
      sourceKey: job.sourceKey,
      eventType: job.eventType,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
    },
    {
      startLocalWorker: false,
      delayMs,
      jobId: buildInboundRecheckJobId(job.ingestionId, leaseExpiresAtMs),
    },
  )
}

async function releaseInboundDispatchClaim(
  em: EntityManager,
  job: InboundDispatchJob,
  claimToken: string,
  fallbackStatus: 'received' | 'failed',
  releasedAt: Date,
): Promise<void> {
  try {
    await em.nativeUpdate(
      WebhookIngestionEntity,
      {
        id: job.ingestionId,
        tenantId: job.tenantId,
        organizationId: job.organizationId,
        status: 'processing',
        claimToken,
      },
      {
        status: fallbackStatus,
        claimToken: null,
        claimExpiresAt: null,
        updatedAt: releasedAt,
      },
    )
  } catch (releaseError) {
    logger.error('Failed to release inbound ingestion processing claim', {
      ingestionId: job.ingestionId,
      sourceKey: job.sourceKey,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
      err: releaseError,
    })
    safeReportError(releaseError, 'webhooks.inbound_dispatch_claim_release_failed', {
      ingestionId: job.ingestionId,
      sourceKey: job.sourceKey,
    })
  }
}

/**
 * Process a queued inbound-dispatch job: atomically claim the ingestion under a
 * scoped compare-and-swap lease (reclaiming expired `processing` leases), run
 * every matching handler independently (a failing handler never blocks the
 * others), fence checkpoints and completion on the active claim token, and emit
 * lifecycle events. The payload and headers are read from the (decrypted)
 * ingestion row rather than carried on the job, so the queue never stores the
 * raw webhook body. Idempotent — a job whose ingestion is already `processed`
 * or `duplicate` returns early, and a retry after a partial failure re-runs
 * only the handlers that have not already succeeded.
 */
export async function processInboundDispatchJob(
  em: EntityManager,
  job: InboundDispatchJob,
  ctx: WebhookHandlerContext,
  options: ProcessInboundDispatchOptions = {},
): Promise<void> {
  if (!job?.ingestionId || !job.tenantId || !job.organizationId) return

  const nowFn = options.now ?? (() => new Date())
  const leaseMs = resolveInboundDispatchLeaseMs(options.leaseMs)
  const claimToken = randomUUID()

  let claimedAt = nowFn()
  let claimed = false
  let lastClaimableAtMs: number | null = null

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    claimedAt = nowFn()
    const leaseExpiresAt = new Date(claimedAt.getTime() + leaseMs)
    const staleLegacyBefore = new Date(claimedAt.getTime() - leaseMs)

    const affected = await em.nativeUpdate(
      WebhookIngestionEntity,
      {
        id: job.ingestionId,
        tenantId: job.tenantId,
        organizationId: job.organizationId,
        $or: [
          { status: 'received' },
          { status: 'failed' },
          { status: 'processing', claimExpiresAt: { $lte: claimedAt } },
          { status: 'processing', claimExpiresAt: null, updatedAt: { $lte: staleLegacyBefore } },
        ],
      },
      {
        status: 'processing',
        claimToken,
        claimExpiresAt: leaseExpiresAt,
        updatedAt: claimedAt,
      },
    )

    if (affected > 0) {
      claimed = true
      break
    }

    const current = await findOneWithDecryption(
      em,
      WebhookIngestionEntity,
      {
        id: job.ingestionId,
        tenantId: job.tenantId,
        organizationId: job.organizationId,
      },
      {
        fields: ['id', 'status', 'claimExpiresAt', 'updatedAt'],
        refresh: true,
      },
      { tenantId: job.tenantId, organizationId: job.organizationId },
    )

    if (!current || current.status === 'processed' || current.status === 'duplicate') {
      return
    }

    if (current.status === 'processing') {
      const effectiveExpiresAtMs = current.claimExpiresAt
        ? current.claimExpiresAt.getTime()
        : current.updatedAt.getTime() + leaseMs
      const remainingMs = effectiveExpiresAtMs - claimedAt.getTime()
      if (remainingMs > 0) {
        if (options.scheduleRecheck !== false) {
          await scheduleInboundDispatchClaimRecheck(job, remainingMs, effectiveExpiresAtMs)
        }
        return
      }
      lastClaimableAtMs = claimedAt.getTime()
      continue
    }

    lastClaimableAtMs = claimedAt.getTime()
  }

  if (!claimed) {
    if (lastClaimableAtMs !== null && options.scheduleRecheck !== false) {
      await scheduleInboundDispatchClaimRecheck(job, 0, lastClaimableAtMs)
    }
    return
  }

  const startedAtMs = claimedAt.getTime()
  let fallbackReleaseStatus: 'received' | 'failed' = 'received'
  let completedHandlers = 0
  let completedFailures = 0
  let shouldEmitProcessed = false

  try {
    const ingestion = await findOneWithDecryption(
      em,
      WebhookIngestionEntity,
      {
        id: job.ingestionId,
        tenantId: job.tenantId,
        organizationId: job.organizationId,
        claimToken,
      },
      { refresh: true },
      { tenantId: job.tenantId, organizationId: job.organizationId },
    )

    if (!ingestion) return

    const previousResults = Array.isArray(ingestion.handlerResults) ? ingestion.handlerResults : []
    if (previousResults.some((result) => result?.status === 'failed')) {
      fallbackReleaseStatus = 'failed'
    }

    const handlers = resolveWebhookHandlers(job.sourceKey, job.eventType)
    const payload: WebhookHandlerPayload = {
      data: ingestion.payload,
      eventType: job.eventType,
      sourceKey: job.sourceKey,
      headers: ingestion.headers ?? {},
      ingestionId: job.ingestionId,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
    }

    const alreadySucceeded = new Map(
      previousResults
        .filter((result) => result?.status === 'success')
        .map((result) => [result.handlerId, result]),
    )

    const results: WebhookHandlerResult[] = []
    let failedCount = 0

    for (let index = 0; index < handlers.length; index += 1) {
      const entry = handlers[index]
      const previousSuccess = alreadySucceeded.get(entry.meta.id)
      if (previousSuccess) {
        results.push(previousSuccess)
        continue
      }

      const handlerStartedMs = nowFn().getTime()
      const handlerStartedAt = new Date(handlerStartedMs).toISOString()
      try {
        const mod = await entry.handler()
        await mod.default(payload, ctx)
        results.push({
          handlerId: entry.meta.id,
          module: moduleOfHandler(entry.meta.id),
          status: 'success',
          durationMs: Math.max(0, nowFn().getTime() - handlerStartedMs),
          startedAt: handlerStartedAt,
        })
      } catch (error) {
        failedCount += 1
        fallbackReleaseStatus = 'failed'
        const message = truncateError(error instanceof Error ? error.message : String(error))
        results.push({
          handlerId: entry.meta.id,
          module: moduleOfHandler(entry.meta.id),
          status: 'failed',
          errorMessage: message,
          durationMs: Math.max(0, nowFn().getTime() - handlerStartedMs),
          startedAt: handlerStartedAt,
        })
        safeReportError(error, 'webhooks.inbound_handler_failed', {
          ingestionId: job.ingestionId,
          sourceKey: job.sourceKey,
          handlerId: entry.meta.id,
        })
        await emitWebhooksEvent('webhooks.inbound.handler_failed', {
          ingestionId: job.ingestionId,
          sourceKey: job.sourceKey,
          eventType: job.eventType,
          handlerId: entry.meta.id,
          errorMessage: message,
          tenantId: job.tenantId,
          organizationId: job.organizationId,
        })
      }

      const hasRemainingUnfinishedHandler = handlers
        .slice(index + 1)
        .some((next) => !alreadySucceeded.has(next.meta.id))
      if (hasRemainingUnfinishedHandler) {
        const checkpointAt = nowFn()
        const checkpointResults = mergeHandlerResults(previousResults, results).slice(0, MAX_HANDLER_RESULTS)
        const checkpointed = await em.nativeUpdate(
          WebhookIngestionEntity,
          {
            id: job.ingestionId,
            tenantId: job.tenantId,
            organizationId: job.organizationId,
            status: 'processing',
            claimToken,
          },
          {
            handlerCount: handlers.length,
            handlerResults: checkpointResults,
            claimExpiresAt: new Date(checkpointAt.getTime() + leaseMs),
            updatedAt: checkpointAt,
          },
        )
        if (checkpointed === 0) {
          logger.warn('Inbound ingestion processing claim lost during handler execution', {
            ingestionId: job.ingestionId,
            sourceKey: job.sourceKey,
            tenantId: job.tenantId,
            organizationId: job.organizationId,
          })
          return
        }
      }
    }

    const finishedAt = nowFn()
    const finalStatus = failedCount > 0 ? 'failed' : 'processed'
    const finalErrorMessage = failedCount > 0
      ? `${failedCount}/${handlers.length} handlers failed`
      : null
    const finalResults = results.slice(0, MAX_HANDLER_RESULTS)
    const durationMs = Math.max(0, finishedAt.getTime() - startedAtMs)

    const completed = await em.nativeUpdate(
      WebhookIngestionEntity,
      {
        id: job.ingestionId,
        tenantId: job.tenantId,
        organizationId: job.organizationId,
        status: 'processing',
        claimToken,
      },
      {
        handlerCount: handlers.length,
        handlerResults: finalResults,
        status: finalStatus,
        processedAt: finishedAt,
        durationMs,
        errorMessage: finalErrorMessage,
        claimToken: null,
        claimExpiresAt: null,
        updatedAt: finishedAt,
      },
    )

    if (completed === 0) {
      logger.warn('Inbound ingestion processing claim lost before completion', {
        ingestionId: job.ingestionId,
        sourceKey: job.sourceKey,
        tenantId: job.tenantId,
        organizationId: job.organizationId,
      })
      return
    }

    ingestion.handlerCount = handlers.length
    ingestion.handlerResults = finalResults
    ingestion.status = finalStatus
    ingestion.processedAt = finishedAt
    ingestion.durationMs = durationMs
    ingestion.errorMessage = finalErrorMessage
    ingestion.claimToken = null
    ingestion.claimExpiresAt = null
    ingestion.updatedAt = finishedAt

    completedHandlers = handlers.length
    completedFailures = failedCount
    shouldEmitProcessed = true
  } catch (error) {
    await releaseInboundDispatchClaim(em, job, claimToken, fallbackReleaseStatus, nowFn())
    throw error
  }

  if (shouldEmitProcessed) {
    await emitWebhooksEvent('webhooks.inbound.processed', {
      ingestionId: job.ingestionId,
      sourceKey: job.sourceKey,
      eventType: job.eventType,
      handlerCount: completedHandlers,
      failedCount: completedFailures,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
    })
  }
}

export async function reclaimStaleInboundIngestions(
  em: EntityManager,
  options: ReclaimStaleInboundIngestionsOptions,
): Promise<ReclaimStaleInboundIngestionsResult> {
  if (!options.tenantId || !options.organizationId) {
    return { scanned: 0, enqueued: 0, failed: 0 }
  }

  const now = options.now ?? new Date()
  const leaseMs = resolveInboundDispatchLeaseMs(options.leaseMs)
  const staleLegacyBefore = new Date(now.getTime() - leaseMs)
  const limit = Math.min(
    MAX_RECLAIM_LIMIT,
    Math.max(1, Math.floor(options.limit ?? DEFAULT_STALE_RECLAIM_LIMIT)),
  )

  const staleRows = await findWithDecryption(
    em,
    WebhookIngestionEntity,
    {
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      ...(options.sourceKey ? { sourceKey: options.sourceKey } : {}),
      status: 'processing',
      $or: [
        { claimExpiresAt: { $lte: now } },
        { claimExpiresAt: null, updatedAt: { $lte: staleLegacyBefore } },
      ],
    },
    {
      fields: ['id', 'sourceKey', 'eventType', 'tenantId', 'organizationId', 'claimExpiresAt', 'updatedAt'],
      orderBy: { updatedAt: 'ASC' },
      limit,
      refresh: true,
    },
    { tenantId: options.tenantId, organizationId: options.organizationId },
  )

  const windowBucket = Math.floor(now.getTime() / Math.max(leaseMs, 1))
  let enqueued = 0
  let failed = 0

  for (const row of staleRows) {
    try {
      await enqueueInboundDispatch(
        {
          ingestionId: row.id,
          sourceKey: row.sourceKey,
          eventType: row.eventType,
          tenantId: row.tenantId,
          organizationId: row.organizationId,
        },
        {
          startLocalWorker: options.startLocalWorker ?? false,
          jobId: buildInboundReclaimJobId(row.id, windowBucket),
        },
      )
      enqueued += 1
    } catch (error) {
      failed += 1
      logger.error('Failed to enqueue stale inbound ingestion reclaim job', {
        ingestionId: row.id,
        sourceKey: row.sourceKey,
        tenantId: row.tenantId,
        organizationId: row.organizationId,
        err: error,
      })
      safeReportError(error, 'webhooks.inbound_reclaim_enqueue_failed', {
        ingestionId: row.id,
        sourceKey: row.sourceKey,
      })
    }
  }

  return { scanned: staleRows.length, enqueued, failed }
}

function pruneThrottleMap(nowMs: number, intervalMs: number): void {
  if (reclaimThrottleByScope.size < MAX_RECLAIM_THROTTLE_ENTRIES) return
  for (const [key, lastRunMs] of reclaimThrottleByScope.entries()) {
    if (nowMs - lastRunMs >= intervalMs) {
      reclaimThrottleByScope.delete(key)
    }
  }
  while (reclaimThrottleByScope.size >= MAX_RECLAIM_THROTTLE_ENTRIES) {
    const oldestKey = reclaimThrottleByScope.keys().next().value
    if (oldestKey === undefined) break
    reclaimThrottleByScope.delete(oldestKey)
  }
}

export async function maybeReclaimStaleInboundIngestions(
  em: EntityManager,
  options: MaybeReclaimStaleInboundIngestionsOptions,
): Promise<ReclaimStaleInboundIngestionsResult | null> {
  if (!options.tenantId || !options.organizationId) return null

  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_STALE_RECLAIM_INTERVAL_MS))
  const scopeKey = `${options.tenantId}:${options.organizationId}:${options.sourceKey ?? '*'}`
  const lastRunMs = reclaimThrottleByScope.get(scopeKey)

  if (lastRunMs !== undefined && nowMs - lastRunMs < intervalMs) {
    return null
  }

  pruneThrottleMap(nowMs, intervalMs)
  reclaimThrottleByScope.set(scopeKey, nowMs)

  try {
    return await reclaimStaleInboundIngestions(em, { ...options, now })
  } catch (error) {
    logger.warn('Opportunistic stale inbound ingestion reclaim sweep failed', {
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      sourceKey: options.sourceKey,
      err: error,
    })
    safeReportError(error, 'webhooks.inbound_reclaim_sweep_failed', {
      sourceKey: options.sourceKey ?? 'all',
    })
    return null
  }
}
