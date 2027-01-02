import fs from 'node:fs/promises'
import path from 'node:path'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import type { DataExitRun } from '../data/entities'
import { retentionExpiry, type DataExitRuntimeConfig } from './config'
import { DATA_EXIT_HEARTBEAT_INTERVAL_MS, DATA_EXIT_MAX_ATTEMPTS, isErasureRunKind } from './constants'
import { buildGdprReturnSummary, runProfile, type DataExitGdprReturnSummary } from './gdprReturn'
import { createLocalWorkspace, reapLocalWorkspaces, reportWorkspaceError } from './localWorkspace'
import type { DataExitPlan } from './planner'
import {
  executeDataExit,
  type ExecutorCheckpoint,
  type ExecutorDeps,
  type ExecutorItemState,
  type ExecutorProgress,
  type ExecutorResult,
} from './runExecutor'
import { isLeaseLost, type ClaimResult } from './runStore'
import { DataExitError } from './tableJsonExporter'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { SealedPart } from './zipPartWriter'

export { retentionExpiry } from './config'

const logger = createLogger('data_exit').child({ component: 'run-worker' })

export type RunRuntime = Omit<ExecutorDeps, 'onSeal' | 'onProgress' | 'isCancelled' | 'now'> & {
  plan: DataExitPlan
  archivePassword?: string | null
}

export type FinalStatus = 'completed' | 'incomplete' | 'refused' | 'cancelled' | 'failed'

export type ErasureWorkerResult = {
  status: 'completed' | 'incomplete' | 'refused' | 'cancelled'
  finishedRun: DataExitRun
  errorCode: string | null
}

export type RunWorkerPorts = {
  claim(runId: string): Promise<ClaimResult>
  loadRuntime(run: DataExitRun): Promise<RunRuntime>
  ensureItems(run: DataExitRun, plan: DataExitPlan): Promise<void>
  loadCheckpoint(run: DataExitRun): Promise<ExecutorCheckpoint | null>
  storeSeal(run: DataExitRun, part: SealedPart, checkpoint: ExecutorCheckpoint): Promise<void>
  heartbeat(
    runId: string,
    totals: { records: number; files: number; bytes: number; parts: number },
    leaseId?: string | null,
  ): Promise<boolean>
  isCancelRequested(runId: string): Promise<boolean>
  markRetrying(runId: string, errorCode: string, leaseId?: string | null): Promise<void>
  finalize(
    runId: string,
    input: {
      status: Exclude<FinalStatus, 'refused'>
      items?: readonly ExecutorItemState[]
      parts?: number
      files?: number
      errorCode?: string | null
      resumable?: boolean
      retentionExpiresAt?: Date | null
      gdprReturnSummary?: DataExitGdprReturnSummary | null
      leaseId?: string | null
    },
  ): Promise<DataExitRun>
  freeBytes(dir: string): Promise<number>
  recordEstimate?(run: DataExitRun, runtime: RunRuntime): Promise<void>
  executeSubject?(
    run: DataExitRun,
    ctx: {
      workspaceDir: string
      resume: ExecutorCheckpoint | null
      now: () => Date
      onSeal: (part: SealedPart, checkpoint: ExecutorCheckpoint) => Promise<void>
      onProgress: (progress: ExecutorProgress, items: readonly ExecutorItemState[]) => Promise<void>
      isCancelled: () => Promise<boolean>
    },
  ): Promise<ExecutorResult>
  executeErasure?(
    run: DataExitRun,
    ctx: {
      now: () => Date
      leaseId: string | null
      onProgress: (progress: ExecutorProgress) => Promise<void>
    },
  ): Promise<ErasureWorkerResult>
}

export type RunWorkerHooks = {
  onStarted?(run: DataExitRun, resumed: boolean): Promise<void>
  onProgress?(run: DataExitRun, progress: ExecutorProgress): Promise<boolean | void>
  onFinished?(run: DataExitRun, status: FinalStatus, errorCode: string | null): Promise<void>
}

export type RunWorkerOutcome =
  | { outcome: 'deferred' }
  | { outcome: 'skipped'; reason: string }
  | { outcome: FinalStatus; result?: ExecutorResult }

export type RunWorkerDeps = {
  ports: RunWorkerPorts
  config: DataExitRuntimeConfig
  hooks?: RunWorkerHooks
  now?: () => Date
  heartbeatIntervalMs?: number
  maxAttempts?: number
}

export function runScope(run: DataExitRun): DataExitScope {
  return { tenantId: run.tenantId, organizationId: run.organizationId ?? null }
}

export function errorCodeOf(error: unknown): string {
  if (error instanceof DataExitError) return error.code
  return 'internal_error'
}

export function runWorkspaceDir(config: DataExitRuntimeConfig, runId: string, leaseId?: string | null): string {
  return path.join(config.workspaceDir, leaseId ? `data-exit-${runId}-${leaseId}` : `data-exit-${runId}`)
}

function reportRunError(error: unknown, runId: string, code: string): void {
  logger.error('Data exit run failed', { err: error, runId, code })
  getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: `data_exit.${code}` })
}

export async function processDataExitRun(runId: string, deps: RunWorkerDeps): Promise<RunWorkerOutcome> {
  const { ports, config, hooks } = deps
  const now = deps.now ?? (() => new Date())
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DATA_EXIT_HEARTBEAT_INTERVAL_MS
  const maxAttempts = deps.maxAttempts ?? DATA_EXIT_MAX_ATTEMPTS

  const claim = await ports.claim(runId)
  if (claim.kind === 'busy') return { outcome: 'deferred' }
  if (claim.kind === 'skip') return { outcome: 'skipped', reason: claim.reason }
  if (claim.kind === 'cancelled') {
    await hooks?.onFinished?.(claim.run, 'cancelled', null)
    return { outcome: 'skipped', reason: 'cancelled' }
  }

  const run = claim.run
  const leaseId = run.leaseId ?? null
  const scope = runScope(run)
  const partSizeBytes = Number(run.partSizeBytes)
  let workspace: Awaited<ReturnType<typeof createLocalWorkspace>> | undefined
  const superseded = (): RunWorkerOutcome => ({ outcome: 'skipped', reason: 'superseded' })

  let leaseLost = false
  let cancelFromProgress = false
  let lastBeat = now().getTime()
  let beating = false
  let latest: ExecutorProgress | null = null
  const beat = async () => {
    if (beating || leaseLost) return
    beating = true
    lastBeat = now().getTime()
    try {
      const progress = latest
      const cancelled = await ports.heartbeat(
        run.id,
        {
          records: progress?.recordsDone ?? run.totals?.records ?? 0,
          files: progress?.filesDone ?? run.totals?.files ?? 0,
          bytes: progress?.bytesDone ?? run.totals?.bytes ?? 0,
          parts: progress?.partsSealed ?? run.totals?.parts ?? 0,
        },
        leaseId,
      )
      const hookCancelled = progress ? await hooks?.onProgress?.(run, progress) : undefined
      if (cancelled || hookCancelled === true) cancelFromProgress = true
    } catch (error) {
      if (isLeaseLost(error)) leaseLost = true
      else {
        logger.warn('Data exit heartbeat failed', { err: error, runId: run.id })
        try {
          getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.heartbeat_failed' })
        } catch {
          // Telemetry must not interrupt heartbeat handling.
        }
      }
    } finally {
      beating = false
    }
  }
  const keepAlive =
    heartbeatIntervalMs > 0
      ? setInterval(() => {
          if (now().getTime() - lastBeat >= heartbeatIntervalMs) void beat()
        }, heartbeatIntervalMs)
      : null
  keepAlive?.unref?.()

  try {
    // Dispatch erasure runs before any ZIP workspace setup
    if (isErasureRunKind(run.kind)) {
      if (!ports.executeErasure) {
        throw new DataExitError('erasure_executor_unavailable', 'Subject erasure executor is not configured')
      }
      const resumed = Boolean(run.erasureCheckpoint?.domainEffectsCommitted || (run.attempt ?? 0) > 1)
      await hooks?.onStarted?.(run, resumed)
      const erasureResult = await ports.executeErasure(run, {
        now,
        leaseId,
        onProgress: async (progress) => {
          latest = progress
          if (now().getTime() - lastBeat < heartbeatIntervalMs) return
          await beat()
        },
      })
      if (leaseLost) return superseded()
      await hooks?.onFinished?.(erasureResult.finishedRun, erasureResult.status, erasureResult.errorCode)
      return { outcome: erasureResult.status }
    }

    await fs.mkdir(config.workspaceDir, { recursive: true })
    await reapLocalWorkspaces(config.workspaceDir).catch(reportWorkspaceError)
    if ((await ports.freeBytes(config.workspaceDir)) < partSizeBytes * 2) throw new DataExitError('workspace_insufficient')
    workspace = await createLocalWorkspace(runWorkspaceDir(config, run.id, leaseId))

    let result: ExecutorResult
    if (run.kind === 'subject') {
      if (!ports.executeSubject) {
        throw new DataExitError('subject_executor_unavailable', 'Subject export executor is not configured')
      }
      const resume = await ports.loadCheckpoint(run)
      await hooks?.onStarted?.(run, resume !== null)
      result = await ports.executeSubject(run, {
        workspaceDir: workspace.directory,
        resume,
        now,
        onSeal: async (part, checkpoint) => {
          await ports.storeSeal(run, part, checkpoint)
          await fs.rm(part.filePath, { force: true })
        },
        onProgress: async (progress) => {
          latest = progress
          if (now().getTime() - lastBeat < heartbeatIntervalMs) return
          await beat()
        },
        isCancelled: async () => leaseLost || cancelFromProgress || (await ports.isCancelRequested(run.id)),
      })
    } else {
      const runtime = await ports.loadRuntime(run)
      await ports.ensureItems(run, runtime.plan)
      const resume = await ports.loadCheckpoint(run)
      if (!run.estimate && ports.recordEstimate) {
        try {
          await ports.recordEstimate(run, runtime)
        } catch (error) {
          logger.warn('Data exit estimate failed; progress continues without a total', { err: error, runId: run.id })
          getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.estimate_failed' })
        }
      }
      await hooks?.onStarted?.(run, resume !== null)

      const { plan, archivePassword, ...runtimeDeps } = runtime
      result = await executeDataExit(
        {
          runId: run.id,
          scope,
          mode: run.mode,
          profile: plan.profile ?? runProfile(run),
          includeFiles: run.includeFiles,
          partSizeBytes,
          plan,
          workspaceDir: workspace.directory,
          archivePassword,
          resume,
        },
        {
          ...runtimeDeps,
          now,
          onSeal: async (part, checkpoint) => {
            await ports.storeSeal(run, part, checkpoint)
            await fs.rm(part.filePath, { force: true })
          },
          onProgress: async (progress) => {
            latest = progress
            if (now().getTime() - lastBeat < heartbeatIntervalMs) return
            await beat()
          },
          isCancelled: async () => leaseLost || cancelFromProgress || (await ports.isCancelRequested(run.id)),
        },
      )
    }

    if (leaseLost) return superseded()
    const finishedAt = now()
    const status: Exclude<FinalStatus, 'refused'> = result.status
    const finished = await ports.finalize(run.id, {
      status,
      items: result.items,
      parts: result.parts.length,
      files: result.totals.files,
      resumable: status === 'cancelled' || (run.kind === 'subject' && status === 'incomplete' && !run.archiveEncrypted),
      retentionExpiresAt: retentionExpiry(run, config, finishedAt),
      ...(runProfile(run) === 'gdpr_return' ? { gdprReturnSummary: buildGdprReturnSummary(result.manifest) } : {}),
      leaseId,
    })
    await hooks?.onFinished?.(finished, status, null)
    return { outcome: status, result }
  } catch (error) {
    if (leaseLost || isLeaseLost(error)) {
      logger.warn('Data exit run was taken over by another worker; stopping', { runId: run.id })
      return superseded()
    }
    const code = errorCodeOf(error)
    reportRunError(error, run.id, code)
    if (run.attempt >= maxAttempts) {
      const failed = await ports.finalize(run.id, {
        status: 'failed',
        errorCode: code,
        resumable: !isErasureRunKind(run.kind),
        retentionExpiresAt: isErasureRunKind(run.kind) ? null : retentionExpiry(run, config, now()),
        leaseId,
      })
      await hooks?.onFinished?.(failed, 'failed', code)
      return { outcome: 'failed' }
    }
    await ports.markRetrying(run.id, code, leaseId)
    throw error
  } finally {
    if (keepAlive) clearInterval(keepAlive)
    await workspace?.close().catch(reportWorkspaceError)
  }
}
