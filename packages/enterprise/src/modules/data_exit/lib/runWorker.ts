import fs from 'node:fs/promises'
import path from 'node:path'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import type { DataExitRun } from '../data/entities'
import type { DataExitRuntimeConfig } from './config'
import { DATA_EXIT_HEARTBEAT_INTERVAL_MS, DATA_EXIT_MAX_ATTEMPTS } from './constants'
import type { PartStorage } from './partStorage'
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

const logger = createLogger('data_exit').child({ component: 'run-worker' })

export type RunRuntime = Omit<ExecutorDeps, 'onSeal' | 'onProgress' | 'isCancelled' | 'now'> & {
  plan: DataExitPlan
}

export type FinalStatus = 'completed' | 'incomplete' | 'cancelled' | 'failed'

export type RunWorkerPorts = {
  claim(runId: string): Promise<ClaimResult>
  loadRuntime(run: DataExitRun): Promise<RunRuntime>
  ensureItems(run: DataExitRun, plan: DataExitPlan): Promise<void>
  loadCheckpoint(run: DataExitRun): Promise<ExecutorCheckpoint | null>
  persistSeal(runId: string, part: SealedPart, storageKey: string, checkpoint: ExecutorCheckpoint, leaseId?: string | null): Promise<void>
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
      status: FinalStatus
      items?: readonly ExecutorItemState[]
      parts?: number
      errorCode?: string | null
      resumable?: boolean
      retentionExpiresAt?: Date | null
      leaseId?: string | null
    },
  ): Promise<DataExitRun>
  freeBytes(dir: string): Promise<number>
  recordEstimate?(run: DataExitRun, runtime: RunRuntime): Promise<void>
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
  partStorage: PartStorage
  config: DataExitRuntimeConfig
  hooks?: RunWorkerHooks
  now?: () => Date
  heartbeatIntervalMs?: number
  maxAttempts?: number
}

export function runScope(run: DataExitRun): DataExitScope {
  return { tenantId: run.tenantId, organizationId: run.organizationId ?? null }
}

export function retentionExpiry(run: DataExitRun, config: DataExitRuntimeConfig, finishedAt: Date): Date {
  const ms = run.mode === 'plain' ? config.plainRetentionHours * 3_600_000 : config.retentionDays * 86_400_000
  return new Date(finishedAt.getTime() + ms)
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
  const { ports, partStorage, config, hooks } = deps
  const now = deps.now ?? (() => new Date())
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DATA_EXIT_HEARTBEAT_INTERVAL_MS
  const maxAttempts = deps.maxAttempts ?? DATA_EXIT_MAX_ATTEMPTS

  const claim = await ports.claim(runId)
  if (claim.kind === 'busy') return { outcome: 'deferred' }
  if (claim.kind === 'skip') {
    if (claim.reason === 'cancelled') {
      const cancelled = await ports.finalize(runId, { status: 'cancelled', resumable: true, retentionExpiresAt: null })
      await hooks?.onFinished?.(cancelled, 'cancelled', null)
    }
    return { outcome: 'skipped', reason: claim.reason }
  }

  const run = claim.run
  const leaseId = run.leaseId ?? null
  const scope = runScope(run)
  const partSizeBytes = Number(run.partSizeBytes)
  const workspace = runWorkspaceDir(config, run.id, leaseId)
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
      else logger.warn('Data exit heartbeat failed', { err: error, runId: run.id })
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
    await fs.mkdir(config.workspaceDir, { recursive: true })
    if ((await ports.freeBytes(config.workspaceDir)) < partSizeBytes * 2) throw new DataExitError('workspace_insufficient')
    await fs.rm(workspace, { recursive: true, force: true })
    await fs.mkdir(workspace, { recursive: true, mode: 0o700 })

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

    const { plan, ...runtimeDeps } = runtime
    const result = await executeDataExit(
      {
        runId: run.id,
        scope,
        mode: run.mode,
        includeFiles: run.includeFiles,
        partSizeBytes,
        plan,
        workspaceDir: workspace,
        resume,
      },
      {
        ...runtimeDeps,
        now,
        onSeal: async (part, checkpoint) => {
          const storageKey = await partStorage.upload(run.id, scope, part)
          await ports.persistSeal(run.id, part, storageKey, checkpoint, leaseId)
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

    if (leaseLost) {
      await fs.rm(workspace, { recursive: true, force: true })
      return superseded()
    }
    const finishedAt = now()
    const status: FinalStatus = result.status
    const finished = await ports.finalize(run.id, {
      status,
      items: result.items,
      parts: result.parts.length,
      resumable: status === 'cancelled',
      retentionExpiresAt: retentionExpiry(run, config, finishedAt),
      leaseId,
    })
    await fs.rm(workspace, { recursive: true, force: true })
    await hooks?.onFinished?.(finished, status, null)
    return { outcome: status, result }
  } catch (error) {
    await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined)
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
        resumable: true,
        retentionExpiresAt: retentionExpiry(run, config, now()),
        leaseId,
      })
      await hooks?.onFinished?.(failed, 'failed', code)
      return { outcome: 'failed' }
    }
    await ports.markRetrying(run.id, code, leaseId)
    throw error
  } finally {
    if (keepAlive) clearInterval(keepAlive)
  }
}
