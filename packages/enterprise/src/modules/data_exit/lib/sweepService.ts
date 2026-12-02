import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataExitPart, DataExitRun } from '../data/entities'
import { resolveDataExitConfig } from './config'
import { DATA_EXIT_MAX_ATTEMPTS } from './constants'
import { createRunLifecycleHooks, emitRunEvent } from './runHooks'
import { createContainerPartStorage, enqueueDataExitRun } from './runService'
import { DATA_EXIT_STALE_HEARTBEAT_MS, finalizeRun } from './runStore'
import { retentionExpiry } from './runWorker'
import { dispatchDueRuns, expireRuns, type DispatchPorts, type ExpirePorts, type SweepRun } from './sweeps'

const logger = createLogger('data_exit').child({ component: 'sweeps' })

const SWEEP_BATCH = 100
const TERMINAL_WITH_DATA = ['completed', 'incomplete', 'failed', 'cancelled'] as const

function toSweepRun(run: DataExitRun): SweepRun {
  return {
    id: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    status: run.status,
    requestedByUserId: run.requestedByUserId ?? null,
    attempt: run.attempt,
  }
}

export function createDispatchPorts(container: AwilixContainer): DispatchPorts {
  const em = container.resolve('em') as EntityManager
  const config = resolveDataExitConfig()
  return {
    async claimDueScheduled(now) {
      return em.fork().transactional(async (tx) => {
        await tx.getConnection().execute('select pg_advisory_xact_lock(hashtext(?))', ['data_exit:dispatch'])
        const due = await tx.find(
          DataExitRun,
          { status: 'scheduled', scheduledFor: { $lte: now }, deletedAt: null },
          { limit: SWEEP_BATCH, orderBy: { scheduledFor: 'asc' } },
        )
        for (const run of due) run.status = 'queued'
        await tx.flush()
        return due.map(toSweepRun)
      })
    },
    async listLostQueued(before) {
      const runs = await em.fork().find(DataExitRun, { status: 'queued', updatedAt: { $lt: before }, deletedAt: null }, { limit: SWEEP_BATCH })
      return runs.map(toSweepRun)
    },
    async listAbandoned(staleBefore) {
      const runs = await em
        .fork()
        .find(DataExitRun, { status: 'running', lastHeartbeatAt: { $lt: staleBefore }, deletedAt: null }, { limit: SWEEP_BATCH })
      return runs.map(toSweepRun)
    },
    enqueue: (runId) => enqueueDataExitRun(runId),
    emitQueued: (run) =>
      emitRunEvent('data_exit.run.queued', {
        runId: run.id,
        tenantId: run.tenantId,
        organizationId: run.organizationId,
        status: 'queued',
        requestedByUserId: run.requestedByUserId,
      }),
    async failAbandoned(run) {
      const now = new Date()
      const current = await em.fork().findOne(DataExitRun, { id: run.id })
      if (!current) return
      const failed = await finalizeRun(em, run.id, {
        status: 'failed',
        errorCode: 'worker_lost',
        resumable: true,
        retentionExpiresAt: retentionExpiry(current, config, now),
        now,
      })
      await createRunLifecycleHooks(container).onFinished?.(failed, 'failed', 'worker_lost')
    },
  }
}

export function createExpirePorts(container: AwilixContainer): ExpirePorts {
  const em = container.resolve('em') as EntityManager
  const storage = createContainerPartStorage(container)
  return {
    async listExpired(now) {
      const runs = await em.fork().find(
        DataExitRun,
        { status: { $in: [...TERMINAL_WITH_DATA] }, retentionExpiresAt: { $lte: now }, deletedAt: null },
        { limit: SWEEP_BATCH, orderBy: { retentionExpiresAt: 'asc' } },
      )
      return runs.map(toSweepRun)
    },
    async listLiveParts(runId) {
      const parts = await em.fork().find(DataExitPart, { runId, deletedAt: null }, { orderBy: { seq: 'asc' } })
      return parts.map((part) => ({ id: part.id, storageKey: part.storageKey }))
    },
    removeStored: (scope, storageKey) => storage.remove(scope, storageKey),
    async markPartDeleted(partId, now) {
      const fork = em.fork()
      const part = await fork.findOne(DataExitPart, { id: partId })
      if (!part) return
      part.deletedAt = now
      await fork.flush()
    },
    async markExpired(runId, now) {
      const fork = em.fork()
      const run = await fork.findOne(DataExitRun, { id: runId })
      if (!run) return
      run.status = 'expired'
      run.resumable = false
      run.lastHeartbeatAt = now
      await fork.flush()
    },
    onError(error, runId) {
      logger.warn('Failed to delete an expired data exit part', { err: error, runId })
      getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.expire_failed' })
    },
  }
}

export async function runDispatchSweep(container: AwilixContainer, now: Date = new Date()) {
  return dispatchDueRuns(createDispatchPorts(container), now, {
    staleHeartbeatMs: DATA_EXIT_STALE_HEARTBEAT_MS,
    maxAttempts: DATA_EXIT_MAX_ATTEMPTS,
  })
}

export async function runExpireSweep(container: AwilixContainer, now: Date = new Date()) {
  return expireRuns(createExpirePorts(container), now)
}
