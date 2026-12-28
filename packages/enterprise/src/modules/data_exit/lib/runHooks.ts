import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataExitRun } from '../data/entities'
import { emitDataExitEvent, type DataExitEventId } from '../events'
import { DATA_EXIT_PROGRESS_JOB_TYPE } from './constants'
import type { DataExitRunEventPayload } from './notify'
import type { ExecutorProgress } from './runExecutor'
import type { FinalStatus, RunWorkerHooks } from './runWorker'

const logger = createLogger('data_exit').child({ component: 'run-hooks' })

type ProgressJobLike = { id: string; status: string }

export type DataExitProgressService = {
  createJob(
    input: { jobType: string; name: string; description?: string; totalCount?: number; cancellable?: boolean; meta?: Record<string, unknown> },
    ctx: { tenantId: string; organizationId?: string | null; userId?: string | null },
  ): Promise<ProgressJobLike>
  getJob(jobId: string, ctx: { tenantId: string; organizationId?: string | null }): Promise<ProgressJobLike | null>
  startJob(jobId: string, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  updateProgress(
    jobId: string,
    input: { processedCount?: number; progressPercent?: number; totalCount?: number; meta?: Record<string, unknown> },
    ctx: { tenantId: string; organizationId?: string | null },
  ): Promise<unknown>
  completeJob(jobId: string, input: { resultSummary?: Record<string, unknown> } | undefined, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  failJob(jobId: string, input: { errorMessage: string; resultSummary?: Record<string, unknown> }, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  markCancelled(jobId: string, ctx: { tenantId: string; organizationId?: string | null }): Promise<unknown>
  isCancellationRequested(jobId: string, tenantId: string, organizationId?: string | null): Promise<boolean>
}

export type RunHookDeps = {
  progress: DataExitProgressService | null
  emit: (eventId: DataExitEventId, payload: DataExitRunEventPayload) => Promise<void>
  saveProgressJobId: (runId: string, progressJobId: string) => Promise<void>
}

const ACTIVE_JOB_STATUSES = new Set(['pending', 'running'])

function eventPayload(run: DataExitRun, status: string, errorCode: string | null = null): DataExitRunEventPayload {
  return {
    runId: run.id,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    status,
    requestedByUserId: run.requestedByUserId ?? null,
    errorCode,
    totals: run.totals ?? null,
  }
}

function report(error: unknown, code: string): void {
  logger.warn('Data exit lifecycle side effect failed', { err: error, code })
  getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code })
}

export const FINAL_EVENTS: Record<FinalStatus, DataExitEventId> = {
  completed: 'data_exit.run.completed',
  incomplete: 'data_exit.run.completed',
  refused: 'data_exit.run.failed',
  failed: 'data_exit.run.failed',
  cancelled: 'data_exit.run.cancelled',
}

export function createRunHooks(deps: RunHookDeps): RunWorkerHooks {
  const jobs = new Map<string, string>()

  const scopeOf = (run: DataExitRun) => ({ tenantId: run.tenantId, organizationId: run.organizationId ?? null })

  return {
    async onStarted(run, resumed) {
      if (deps.progress) {
        try {
          const ctx = scopeOf(run)
          const existing = run.progressJobId ? await deps.progress.getJob(run.progressJobId, ctx) : null
          let jobId = existing && ACTIVE_JOB_STATUSES.has(existing.status) ? existing.id : null
          if (!jobId) {
            const estimated = run.estimate?.totals?.records
            const { translate } = await resolveTranslations()
            const job = await deps.progress.createJob(
              {
                jobType: DATA_EXIT_PROGRESS_JOB_TYPE,
                name: translate('data_exit.progress.name', 'Data exit'),
                description: run.organizationId
                  ? translate('data_exit.progress.organization', 'Organization data export')
                  : translate('data_exit.progress.tenant', 'Tenant data export'),
                totalCount: estimated && estimated > 0 ? estimated : undefined,
                cancellable: true,
                meta: { runId: run.id, mode: run.mode },
              },
              { ...ctx, userId: run.requestedByUserId ?? null },
            )
            jobId = job.id
            await deps.saveProgressJobId(run.id, jobId)
            run.progressJobId = jobId
          }
          jobs.set(run.id, jobId)
          if (!existing || existing.status === 'pending') await deps.progress.startJob(jobId, ctx)
        } catch (error) {
          report(error, 'data_exit.progress_start_failed')
        }
      }
      try {
        await deps.emit('data_exit.run.started', { ...eventPayload(run, 'running'), resumed })
      } catch (error) {
        report(error, 'data_exit.event_failed')
      }
    },

    async onProgress(run, progress: ExecutorProgress) {
      const jobId = jobs.get(run.id)
      if (!deps.progress || !jobId) return false
      const ctx = scopeOf(run)
      try {
        const estimated = run.estimate?.totals?.records
        await deps.progress.updateProgress(
          jobId,
          {
            processedCount: progress.recordsDone,
            ...(estimated && estimated > 0 ? { progressPercent: Math.min(99, Math.floor((progress.recordsDone / estimated) * 100)) } : {}),
            meta: { files: progress.filesDone, bytes: progress.bytesDone, parts: progress.partsSealed, currentItem: progress.currentItem },
          },
          ctx,
        )
        return await deps.progress.isCancellationRequested(jobId, ctx.tenantId, ctx.organizationId)
      } catch (error) {
        report(error, 'data_exit.progress_update_failed')
        return false
      }
    },

    async onFinished(run, status, errorCode) {
      const jobId = jobs.get(run.id) ?? run.progressJobId ?? null
      jobs.delete(run.id)
      if (deps.progress && jobId) {
        const ctx = scopeOf(run)
        const summary = { status, records: run.totals?.records ?? 0, files: run.totals?.files ?? 0, parts: run.totals?.parts ?? 0 }
        try {
          await deps.progress.updateProgress(jobId, { processedCount: summary.records, meta: { files: summary.files, parts: summary.parts } }, ctx)
          if (status === 'cancelled') await deps.progress.markCancelled(jobId, ctx)
          else if (status === 'failed' || status === 'refused') await deps.progress.failJob(jobId, { errorMessage: errorCode ?? 'internal_error', resultSummary: summary }, ctx)
          else await deps.progress.completeJob(jobId, { resultSummary: summary }, ctx)
        } catch (error) {
          report(error, 'data_exit.progress_finish_failed')
        }
      }
      try {
        await deps.emit(FINAL_EVENTS[status], eventPayload(run, status, errorCode))
      } catch (error) {
        report(error, 'data_exit.event_failed')
      }
    },
  }
}

export async function emitRunEvent(eventId: DataExitEventId, payload: DataExitRunEventPayload): Promise<void> {
  await emitDataExitEvent(eventId, payload, {
    persistent: true,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  })
}

export function createRunLifecycleHooks(container: AwilixContainer): RunWorkerHooks {
  const em = container.resolve('em') as EntityManager
  return createRunHooks({
    progress: tryResolve<DataExitProgressService>(container, 'progressService') ?? null,
    emit: emitRunEvent,
    async saveProgressJobId(runId, progressJobId) {
      const fork = em.fork()
      const run = await fork.findOne(DataExitRun, { id: runId })
      if (!run) return
      run.progressJobId = progressJobId
      await fork.flush()
    },
  })
}
