import { createHash } from 'node:crypto'
import { hasPersistedWorkspace, runOnboardingIdentity, runOnboardingTenant, withOnboardingSlowStepWarning, withOnboardingTimeout } from './tenant-continuation'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { SearchIndexer } from '@open-mercato/search'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { flattenSystemEntityIds } from '@open-mercato/shared/lib/entities/system-entities'
import { withoutQueryIndexExcludedEntityTypes } from '@open-mercato/shared/lib/entities/query-index-exclusions'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import type { OnboardingRequest } from '@open-mercato/onboarding/modules/onboarding/data/entities'
import { OnboardingService } from '@open-mercato/onboarding/modules/onboarding/lib/service'
import { sendWorkspaceReadyEmail } from '@open-mercato/onboarding/modules/onboarding/lib/ready-email'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { PREPARATION_CLAIM_STALE_MS } from '@open-mercato/onboarding/modules/onboarding/lib/preparation-claim'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('onboarding').child({ component: 'verify' })

const VECTOR_REINDEX_ENQUEUE_TIMEOUT_MS = 5_000
const SEED_EXAMPLES_SLOW_AFTER_MS = 15_000
// Steady lease-renewal cadence while the chain works. Must stay well below
// PREPARATION_CLAIM_STALE_MS so a live runner is never mistaken for a crashed
// one, regardless of how long any single module's seedExamples takes.
const PREPARATION_HEARTBEAT_MS = 5_000

export function resolveProvisioningIds(request: OnboardingRequest) {
  if (!request.tenantId || !request.organizationId || !request.userId) return null
  return {
    tenantId: request.tenantId,
    organizationId: request.organizationId,
    userId: request.userId,
  }
}

async function runModuleSetupHook(args: {
  moduleId: string
  phase: 'seedExamples'
  slowAfterMs: number
  run: () => Promise<void>
}) {
  const startedAt = Date.now()
  logger.info('Module hook started', {
    moduleId: args.moduleId,
    phase: args.phase,
    slowAfterMs: args.slowAfterMs,
  })
  try {
    await withOnboardingSlowStepWarning(args.slowAfterMs, args.run, () => {
      logger.warn('Module hook still running', {
        moduleId: args.moduleId,
        phase: args.phase,
        slowAfterMs: args.slowAfterMs,
      })
    })
    logger.info('Module hook completed', {
      moduleId: args.moduleId,
      phase: args.phase,
      durationMs: Math.max(0, Date.now() - startedAt),
    })
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Deferred provisioning is re-triggered on every preparing-page status
      // poll until preparationCompletedAt is set. seedExamples is not fully
      // idempotent (e.g. catalog product handles are unique-scoped), so a
      // re-run that lands before completion collides on an already-seeded row.
      // The workspace is already provisioned and the collision is expected and
      // harmless — log at info so genuine failures still stand out.
      logger.info('Module hook skipped (already seeded)', {
        moduleId: args.moduleId,
        phase: args.phase,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    } else {
      logger.error('Module hook failed', {
        moduleId: args.moduleId,
        phase: args.phase,
        durationMs: Math.max(0, Date.now() - startedAt),
        err: error,
      })
    }
    throw error
  }
}

async function markWorkspaceReady(args: {
  requestId: string
  service: OnboardingService
  tenantId: string
  organizationId: string
  tokenHash: string
}) {
  const request = await args.service.findById(args.requestId)
  // The status guard protects a request that was re-submitted (and reset to
  // pending) while this chain was still running — completing it would let the
  // new flow skip its own deferred provisioning.
  if (!request || request.preparationCompletedAt || request.status !== 'completed'
    || request.tenantId !== args.tenantId || request.organizationId !== args.organizationId
    || request.tokenHash !== args.tokenHash) return
  await args.service.markPreparationCompleted(request, new Date())
}

async function enqueueVectorReindex(args: {
  container: { resolve: <T = unknown>(name: string) => T }
  tenantId: string
  organizationId: string
}) {
  let searchIndexer: SearchIndexer | null = null
  try {
    searchIndexer = args.container.resolve<SearchIndexer>('searchIndexer')
  } catch {
    searchIndexer = null
  }
  if (!searchIndexer) return

  await withOnboardingTimeout('vector reindex enqueue', VECTOR_REINDEX_ENQUEUE_TIMEOUT_MS, () => searchIndexer!.reindexAllToVector({
      tenantId: args.tenantId,
      organizationId: args.organizationId,
      purgeFirst: true,
      useQueue: true,
    }))
}

type PersistentEventBus = {
  emitEvent: (
    event: string,
    payload: unknown,
    options?: { persistent?: boolean; deliverInline?: boolean; tenantId?: string; enqueue?: { jobId: string } },
  ) => Promise<void>
}

async function enqueueQueryIndexRebuild(args: {
  container: { resolve: <T = unknown>(name: string) => T }
  requestId: string
  tenantId: string
}) {
  // Hand the heavy query-index rebuild to the durable queue instead of running
  // a multi-minute force purge+reindex of every system entity inline — that
  // inline rebuild was what stalled the preparing page and exhausted the PG
  // pool. Each entity becomes a persistent `query_index.reindex` job, so it
  // survives a worker/process restart and is retried independently of
  // onboarding. reindexEntity({ force: true }) purges the scope and refreshes
  // coverage internally, so no explicit purge/coverage sweep is needed here.
  //
  // Scope is the whole tenant (no organizationId): the previous inline rebuild
  // reindexed tenant-wide, which also covers organization_id IS NULL rows and
  // entities whose org is derived from the row (e.g. directory:organization).
  // Narrowing to a single org would silently drop those.
  let eventBus: PersistentEventBus | null = null
  try {
    eventBus = args.container.resolve<PersistentEventBus>('eventBus')
  } catch {
    eventBus = null
  }
  const entityIds = withoutQueryIndexExcludedEntityTypes(flattenSystemEntityIds(getEntityIds()))
  if (!eventBus) return entityIds.length === 0 || (hasEnabledModulesRegistry() && !isModuleEnabled('query_index'))
  let submitted = true
  for (const entityType of entityIds) {
    try {
      // deliverInline: false is load-bearing here. A bare `{ persistent: true }`
      // emit dual-dispatches: the events worker drains the queued job AND the
      // subscriber runs inline in THIS request — so the multi-minute force
      // reindex of every system entity would still block onboarding (and reuse
      // the request's already-committed em, spamming "Transaction is already
      // committed" from the vector-purge status-log prune). Enqueue-only hands
      // the rebuild to the worker and returns immediately.
      const jobId = createHash('sha256').update(`onboarding:${args.tenantId}:${args.requestId}:${entityType}`).digest('base64url')
      await eventBus.emitEvent(
        'query_index.reindex',
        {
          entityType,
          tenantId: args.tenantId,
          force: true,
        },
        { persistent: true, deliverInline: false, tenantId: args.tenantId, enqueue: { jobId: `onboarding-${jobId}` } },
      )
    } catch (error) {
      submitted = false
      getTelemetryRuntime()?.reportError(error, { module: 'onboarding', code: 'onboarding.index_enqueue_failed' })
      logger.error('Failed to enqueue query index rebuild', {
        entityType,
        tenantId: args.tenantId,
        err: error,
      })
    }
  }
  return submitted
}

export async function runDeferredProvisioning(args: {
  requestId: string
  tenantId: string
  organizationId: string
}) {
  const verified = await runOnboardingIdentity(async () => {
    const container = await createRequestContainer()
    try {
      const em = container.resolve('em') as EntityManager
      const request = await new OnboardingService(em).findById(args.requestId)
      if (!request || request.status !== 'completed' || request.preparationCompletedAt
        || request.tenantId !== args.tenantId || request.organizationId !== args.organizationId
        || !request.userId || !await hasPersistedWorkspace(em, request)) return false
      return { tenantId: request.tenantId, organizationId: request.organizationId, tokenHash: request.tokenHash }
    } finally {
      await container.dispose()
    }
  })
  if (!verified) return
  return runOnboardingTenant(args.tenantId, async (container) => {
    const em = container.resolve('em') as EntityManager
    const service = new OnboardingService(em)

    // Single-flight guard: the preparing page polls the status endpoint every
    // second and each poll (plus the verify handler) schedules this chain. The
    // atomic claim collapses those triggers into one run per request — without
    // it, dozens of concurrent seed + full-reindex chains exhaust the PG
    // connection pool (2026-06-11 demo outage). A stale claim (crashed runner)
    // becomes reclaimable after PREPARATION_CLAIM_STALE_MS.
    const claimedAt = new Date()
    const claimed = await service.claimPreparation(
      args.requestId,
      claimedAt,
      new Date(claimedAt.getTime() - PREPARATION_CLAIM_STALE_MS),
      verified,
    )
    if (!claimed) {
      logger.info('Deferred provisioning skipped (already claimed or completed)', {
        requestId: args.requestId,
        tenantId: args.tenantId,
      })
      return
    }

    const current = await service.findById(args.requestId)
    if (!current || current.status !== 'completed' || current.preparationCompletedAt
      || current.tenantId !== args.tenantId || current.organizationId !== args.organizationId
      || current.tokenHash !== verified.tokenHash) return

    // Steady heartbeat on a SEPARATE EntityManager (own connection) so renewal can
    // never interleave with the chain's own DB work on `em`. This keeps the lease
    // fresh on a fixed cadence independent of how long any single module's
    // seedExamples takes, which is what lets PREPARATION_CLAIM_STALE_MS stay short:
    // a runner that actually crashes stops renewing and is reclaimable in seconds,
    // while a genuinely-working one is never falsely reclaimed. renewPreparation is
    // a no-op once the request is completed, so a late tick can't resurrect a
    // finished lease.
    const heartbeatEm = typeof (em as { fork?: () => EntityManager }).fork === 'function'
      ? em.fork()
      : em
    const heartbeatService = new OnboardingService(heartbeatEm)
    let renewal = Promise.resolve()
    const heartbeat = setInterval(() => {
      renewal = renewal.then(async () => { await heartbeatService.renewPreparation(args.requestId, new Date(), verified).catch(() => {}) })
    }, PREPARATION_HEARTBEAT_MS)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()

    try {
      const modules = current.processingStartedAt ? [] : getModules()

      for (const mod of modules) {
        if (!mod.setup?.seedExamples) continue
        const current = await service.findById(args.requestId)
        if (!current || current.status !== 'completed' || current.preparationCompletedAt
          || current.tenantId !== verified.tenantId || current.organizationId !== verified.organizationId
          || current.tokenHash !== verified.tokenHash) return
        // Renew immediately before each module too, so even a long-running module
        // starts from a fresh lease in addition to the steady heartbeat above.
        await service.renewPreparation(args.requestId, new Date(), verified).catch(() => {})
        try {
          await runOnboardingTenant(args.tenantId, async (seedContainer) => runModuleSetupHook({
            moduleId: mod.id,
            phase: 'seedExamples',
            slowAfterMs: SEED_EXAMPLES_SLOW_AFTER_MS,
            run: () => mod.setup!.seedExamples!({
              em: seedContainer.resolve('em') as EntityManager,
              tenantId: args.tenantId,
              organizationId: args.organizationId,
              container: seedContainer,
              creationSource: 'self-service',
            }),
          }))
        } catch (error) {
          if (isUniqueViolation(error)) {
            logger.info('Deferred seedExamples skipped (already applied)', {
              moduleId: mod.id,
              tenantId: args.tenantId,
              organizationId: args.organizationId,
            })
          } else {
            logger.error('Deferred seedExamples failed', {
              moduleId: mod.id,
              tenantId: args.tenantId,
              organizationId: args.organizationId,
              err: error,
            })
          }
        }
      }

      // The query-index rebuild is ENQUEUED before the completion flag, not run
      // inline: preparationCompletedAt is the terminal gate for both the
      // status-route scheduling and claimPreparation, so a runner that dies before
      // the jobs are queued must leave the flag unset — the stale claim then makes
      // the chain reclaimable and re-enqueues (a repeated force reindex is
      // harmless). Enqueuing is fast, so the workspace is marked ready in seconds
      // while the actual reindex runs in the background workers.
      const latest = await service.findById(args.requestId)
      if (!latest || latest.status !== 'completed' || latest.preparationCompletedAt
        || latest.tenantId !== verified.tenantId || latest.organizationId !== verified.organizationId
        || latest.tokenHash !== verified.tokenHash) return
      if (!latest.processingStartedAt && !await service.startIndexProcessing(latest)) return
      const submitted = await enqueueQueryIndexRebuild({
        container,
        requestId: args.requestId,
        tenantId: args.tenantId,
      })
      if (!submitted) return

      await markWorkspaceReady({
        requestId: args.requestId,
        service,
        tokenHash: verified.tokenHash,
        tenantId: args.tenantId,
        organizationId: args.organizationId,
      })
    } finally {
      // Stop renewing as soon as the chain finishes (or throws): a crashed runner
      // must let the lease go stale so a status poll can reclaim it.
      clearInterval(heartbeat)
      await renewal
    }

    // Non-fatal (#2954 contract): an email failure must not abort the chain.
    // The status endpoint retries the ready email on later polls while
    // readyEmailSentAt is unset.
    await sendWorkspaceReadyEmail({
      requestId: args.requestId,
      tenantId: args.tenantId,
    }).catch((error) => {
      logger.error('Ready email failed', {
        requestId: args.requestId,
        tenantId: args.tenantId,
        organizationId: args.organizationId,
        err: error,
      })
    })

    await enqueueVectorReindex({
      container,
      tenantId: args.tenantId,
      organizationId: args.organizationId,
    }).catch((error) => {
      logger.warn('Vector reindex enqueue did not complete promptly', {
        tenantId: args.tenantId,
        organizationId: args.organizationId,
        reason: error instanceof Error ? error.message : String(error),
      })
    })
  })
}
