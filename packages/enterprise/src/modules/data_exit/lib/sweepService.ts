import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataExitPart, DataExitRun } from '../data/entities'
import { resolveDataExitConfig, retentionExpiry, type DataExitRuntimeConfig } from './config'
import { DATA_EXIT_MAX_ATTEMPTS } from './constants'
import { reapLocalWorkspaces, reportWorkspaceError } from './localWorkspace'
import { createRunLifecycleHooks, emitRunEvent } from './runHooks'
import { createContainerPartStorage, enqueueDataExitRun } from './runService'
import { DATA_EXIT_STALE_HEARTBEAT_MS, deletePendingPartUpload, deleteSealedPart, finalizeAbandonedRun } from './runStore'
import {
  dispatchDueRuns,
  expireRuns,
  runErasureMaintenanceSweep,
  type DispatchPorts,
  type ErasureMaintenancePorts,
  type ExpirePorts,
  type SweepRun,
} from './sweeps'
import { scrubSubjectRequestPii } from './subjectErasureExecutor'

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
      const failed = await finalizeAbandonedRun(em, run.id, run.attempt, (current, now) => retentionExpiry(current, config, now))
      if (failed) {
        const status = failed.status === 'cancelled' ? 'cancelled' : 'failed'
        await createRunLifecycleHooks(container).onFinished?.(failed, status, failed.errorCode ?? null)
      }
      return Boolean(failed)
    },
  }
}

export function createExpirePorts(container: AwilixContainer): ExpirePorts {
  const em = container.resolve('em') as EntityManager
  const storage = createContainerPartStorage(container)
  return {
    async listExpired(now) {
      return em.execute<SweepRun[]>(`
        select run.id, run.tenant_id as "tenantId", run.organization_id as "organizationId",
               run.status, run.requested_by_user_id as "requestedByUserId", run.attempt
        from data_exit_runs as run
        where run.deleted_at is null and run.kind in ('scope', 'subject') and run.retention_expires_at <= ?
          and (
            run.status in (?, ?, ?, ?)
            or (run.status = 'expired' and (
              exists (select 1 from data_exit_parts as part where part.run_id = run.id and part.deleted_at is null)
              or jsonb_array_length(coalesce(run.checkpoint->'pendingPartUploads', '[]'::jsonb)) > 0
            ))
          )
        order by run.retention_expires_at asc
        limit ?
      `, [now, ...TERMINAL_WITH_DATA, SWEEP_BATCH])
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
    deleteSealedPart(candidate, part, now, remove) {
      return deleteSealedPart(em, { ...part, runId: candidate.id }, now, remove)
    },
    async removePendingUploads(candidate) {
      const run = await em.fork().findOneOrFail(DataExitRun, { id: candidate.id, status: 'expired' })
      const scope = { tenantId: run.tenantId, organizationId: run.organizationId ?? null }
      for (const storageKey of run.checkpoint?.pendingPartUploads ?? []) {
        await deletePendingPartUpload(em, run.id, storageKey, () => storage.removePending(scope, storageKey))
      }
    },
    async claimExpiration(candidate, now) {
      return em.fork().transactional(async (tx) => {
        const run = await tx.findOne(DataExitRun, {
          id: candidate.id,
          tenantId: candidate.tenantId,
          organizationId: candidate.organizationId,
          deletedAt: null,
          kind: { $in: ['scope', 'subject'] },
          retentionExpiresAt: { $lte: now },
          status: { $in: [...TERMINAL_WITH_DATA, 'expired'] },
        }, { lockMode: LockMode.PESSIMISTIC_WRITE })
        if (!run) return false
        if (run.status === 'expired') {
          return Boolean(run.checkpoint?.pendingPartUploads?.length)
            || Boolean(await tx.count(DataExitPart, { runId: run.id, deletedAt: null }))
        }
        run.status = 'expired'
        run.resumable = false
        run.archivePassword = null
        run.lastHeartbeatAt = now
        await tx.flush()
        return true
      })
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

export function createErasureMaintenancePorts(container: AwilixContainer): ErasureMaintenancePorts {
  const em = container.resolve('em') as EntityManager
  return {
    async expireOverdueApprovals(now) {
      return em.fork().transactional(async (tx) => {
        const overdue = await tx.find(
          DataExitRun,
          {
            kind: { $in: ['subject_anonymize', 'subject_delete'] },
            status: 'pending_approval',
            approvalExpiresAt: { $lte: now },
            deletedAt: null,
          },
          { limit: SWEEP_BATCH, lockMode: LockMode.PESSIMISTIC_WRITE },
        )
        for (const run of overdue) {
          run.status = 'expired'
          run.finishedAt = now
          run.approvalExpiresAt = null
          run.subjectRequest = scrubSubjectRequestPii(run.subjectRequest)
        }
        if (overdue.length > 0) await tx.flush()
        return overdue.length
      })
    },
    async scrubAbandonedIncompleteErasures(before, now) {
      return em.fork().transactional(async (tx) => {
        const abandoned = await tx.find(
          DataExitRun,
          {
            kind: { $in: ['subject_anonymize', 'subject_delete'] },
            status: 'incomplete',
            updatedAt: { $lte: before },
            deletedAt: null,
          },
          { limit: SWEEP_BATCH, lockMode: LockMode.PESSIMISTIC_WRITE },
        )
        let scrubbed = 0
        for (const run of abandoned) {
          const req = run.subjectRequest
          const hasPii =
            (req?.identifiers?.length ?? 0) > 0 ||
            (req?.subjects?.some((s) => Boolean(s.maskedLabel)) ?? false)
          if (!hasPii) continue
          run.subjectRequest = scrubSubjectRequestPii(req)
          run.updatedAt = now
          scrubbed += 1
        }
        if (scrubbed > 0) await tx.flush()
        return scrubbed
      })
    },
    async purgeExpiredErasureReports(now) {
      return em.fork().transactional(async (tx) => {
        const expired = await tx.find(
          DataExitRun,
          {
            kind: { $in: ['subject_anonymize', 'subject_delete'] },
            reportExpiresAt: { $lte: now },
            erasureReport: { $ne: null },
            deletedAt: null,
          },
          { limit: SWEEP_BATCH, lockMode: LockMode.PESSIMISTIC_WRITE },
        )
        for (const run of expired) {
          run.erasureReport = null
          run.updatedAt = now
        }
        if (expired.length > 0) await tx.flush()
        return expired.length
      })
    },
  }
}

export async function runExpireSweep(
  container: AwilixContainer,
  now: Date = new Date(),
  config: DataExitRuntimeConfig = resolveDataExitConfig(),
) {
  await reapLocalWorkspaces(config.workspaceDir).catch(reportWorkspaceError)
  const exportResult = await expireRuns(createExpirePorts(container), now)
  const erasureResult = await runErasureMaintenanceSweep(createErasureMaintenancePorts(container), now)
  return { ...exportResult, ...erasureResult }
}
