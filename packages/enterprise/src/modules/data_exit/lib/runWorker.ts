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
import type { ClaimResult } from './runStore'
import { DataExitError } from './tableJsonExporter'
import { createLogger } from '@open-mercato/shared/lib/logger'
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
  persistSeal(runId: string, part: SealedPart, storageKey: string, checkpoint: ExecutorCheckpoint): Promise<void>
  heartbeat(runId: string, totals: { records: number; files: number; bytes: number; parts: number }): Promise<boolean>
  isCancelRequested(runId: string): Promise<boolean>
  markRetrying(runId: string, errorCode: string): Promise<void>
  finalize(
    runId: string,
    input: {
      status: FinalStatus
      items?: readonly ExecutorItemState[]
      parts?: number
      errorCode?: string | null
      resumable?: boolean
      retentionExpiresAt?: Date | null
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

export function runWorkspaceDir(config: DataExitRuntimeConfig, runId: string): string {
  return path.join(config.workspaceDir, `data-exit-${runId}`)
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
  const scope = runScope(run)
  const partSizeBytes = Number(run.partSizeBytes)
  const workspace = runWorkspaceDir(config, run.id)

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
      }
    }
    await hooks?.onStarted?.(run, resume !== null)

    let lastBeat = 0
    let cancelFromProgress = false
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
          await ports.persistSeal(run.id, part, storageKey, checkpoint)
          await fs.rm(part.filePath, { force: true })
        },
        onProgress: async (progress) => {
          const current = now().getTime()
          if (current - lastBeat < heartbeatIntervalMs) return
          lastBeat = current
          const cancelled = await ports.heartbeat(run.id, {
            records: progress.recordsDone,
            files: progress.filesDone,
            bytes: progress.bytesDone,
            parts: progress.partsSealed,
          })
          const hookCancelled = await hooks?.onProgress?.(run, progress)
          if (cancelled || hookCancelled === true) cancelFromProgress = true
        },
        isCancelled: async () => cancelFromProgress || (await ports.isCancelRequested(run.id)),
      },
    )

    const finishedAt = now()
    const status: FinalStatus = result.status
    const finished = await ports.finalize(run.id, {
      status,
      items: result.items,
      parts: result.parts.length,
      resumable: status === 'cancelled',
      retentionExpiresAt: retentionExpiry(run, config, finishedAt),
    })
    await fs.rm(workspace, { recursive: true, force: true })
    await hooks?.onFinished?.(finished, status, null)
    return { outcome: status, result }
  } catch (error) {
    const code = errorCodeOf(error)
    await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined)
    if (run.attempt >= maxAttempts) {
      const failed = await ports.finalize(run.id, {
        status: 'failed',
        errorCode: code,
        resumable: true,
        retentionExpiresAt: retentionExpiry(run, config, now()),
      })
      await hooks?.onFinished?.(failed, 'failed', code)
      return { outcome: 'failed' }
    }
    await ports.markRetrying(run.id, code)
    throw error
  }
}
