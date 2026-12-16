"use client"

import { emitProgressUpdate } from '@open-mercato/shared/lib/frontend/progressEvents'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ui')

export type ClientBulkOperationKind = 'delete' | 'update'

export type ClientBulkOperationFailure = {
  id: string
  code: string | null
  message: string
}

export type ClientBulkOperationOutcome<T extends { id: string }> = {
  succeeded: T[]
  failures: ClientBulkOperationFailure[]
  /** True when the run was stopped (for example by an organization switch) before every row was processed. */
  stopped: boolean
}

export type ClientBulkOperationProgress = {
  jobId?: string
  jobType: string
  name: string
  description?: string | null
  meta?: Record<string, unknown> | null
}

export type ClientBulkOperationOptions = {
  /** What the run does to each row; picks the wording of the organization-switch prompt. Default `update`. */
  kind?: ClientBulkOperationKind
  fallbackErrorMessage?: string
  logTag?: string
  progress?: ClientBulkOperationProgress
}

export type RunningClientBulkOperation = {
  id: string
  kind: ClientBulkOperationKind
  name: string | null
}

type RunningEntry = RunningClientBulkOperation & { stopRequested: boolean }

const runningOperations = new Map<string, RunningEntry>()

export function createClientProgressJobId(jobType: string): string {
  const cryptoRef =
    typeof globalThis !== 'undefined'
      ? (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
      : undefined
  if (cryptoRef && typeof cryptoRef.randomUUID === 'function') {
    return `client:${cryptoRef.randomUUID()}`
  }
  return `client:${jobType}:${Date.now()}:${Math.random().toString(36).slice(2)}`
}

/** Client-side bulk runs that are still processing rows in this browser tab. */
export function getRunningClientBulkOperations(): RunningClientBulkOperation[] {
  return Array.from(runningOperations.values())
    .filter((entry) => !entry.stopRequested)
    .map(({ id, kind, name }) => ({ id, kind, name }))
}

/**
 * Asks every running client-side bulk run to stop before its next row. The row in flight
 * finishes; rows not started yet are skipped and reported by the run as `stopped`.
 */
export function stopRunningClientBulkOperations(): void {
  for (const entry of runningOperations.values()) {
    entry.stopRequested = true
  }
}

function calculateProgress(processed: number, total: number): number {
  if (total <= 0) return 100
  return Math.max(0, Math.min(100, Math.round((processed / total) * 100)))
}

function calculateEtaSeconds(startedAtMs: number, processed: number, total: number): number | null {
  if (processed <= 0 || processed >= total) return null
  const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000))
  return Math.ceil((elapsedSeconds / processed) * (total - processed))
}

function resolveFinalStatus(stopped: boolean, failed: number, total: number): 'completed' | 'failed' | 'cancelled' {
  if (stopped) return 'cancelled'
  return failed === total && total > 0 ? 'failed' : 'completed'
}

/**
 * Runs `runOne` for each row in sequence in the browser, reporting client-local progress to
 * `ProgressTopBar` and registering the run so an organization switch can stop it. Any browser-bound
 * bulk loop MUST go through this runner (or `runBulkDelete`) rather than a hand-written loop.
 */
export async function runClientBulkOperation<T extends { id: string }>(
  rows: T[],
  runOne: (row: T) => Promise<unknown>,
  options?: ClientBulkOperationOptions,
): Promise<ClientBulkOperationOutcome<T>> {
  const kind = options?.kind ?? 'update'
  const fallback = options?.fallbackErrorMessage ?? (kind === 'delete' ? 'Delete failed' : 'Operation failed')
  const logTag = options?.logTag
  const succeeded: T[] = []
  const failures: ClientBulkOperationFailure[] = []
  const progress = options?.progress
  const progressJobId = progress && rows.length > 0 ? progress.jobId ?? createClientProgressJobId(progress.jobType) : null
  const operationId = progressJobId ?? createClientProgressJobId(progress?.jobType ?? 'bulk')
  const entry: RunningEntry = { id: operationId, kind, name: progress?.name ?? null, stopRequested: false }
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  let stopped = false

  const emit = (status: 'running' | 'completed' | 'failed' | 'cancelled') => {
    if (!progress || !progressJobId) return
    const processed = succeeded.length + failures.length
    const finished = status !== 'running'
    const everythingFailed = status === 'failed'
    emitProgressUpdate({
      jobId: progressJobId,
      jobType: progress.jobType,
      name: progress.name,
      description: progress.description ?? null,
      meta: finished
        ? { ...(progress.meta ?? {}), succeededCount: succeeded.length, failedCount: failures.length }
        : progress.meta ?? null,
      status,
      progressPercent: finished && status !== 'cancelled' ? 100 : calculateProgress(processed, rows.length),
      processedCount: finished && status !== 'cancelled' ? rows.length : processed,
      totalCount: rows.length,
      etaSeconds: finished ? 0 : calculateEtaSeconds(startedAtMs, processed, rows.length),
      cancellable: false,
      startedAt,
      ...(finished ? { finishedAt: new Date().toISOString() } : {}),
      ...(finished
        ? { errorMessage: everythingFailed && failures[0]?.message ? failures[0].message : null }
        : {}),
    })
  }

  if (rows.length > 0) runningOperations.set(operationId, entry)
  try {
    if (rows.length > 0 && progressJobId) emit('running')
    for (const row of rows) {
      if (entry.stopRequested) {
        stopped = true
        break
      }
      try {
        await runOne(row)
        succeeded.push(row)
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0 ? err.message : fallback
        const rawCode =
          err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
        const code = typeof rawCode === 'string' && rawCode.length > 0 ? rawCode : null
        failures.push({ id: row.id, code, message })
        if (logTag) {
          logger.warn(kind === 'delete' ? 'Bulk delete failed' : 'Bulk operation failed', { logTag, id: row.id, code, message, err })
        }
      }
      emit('running')
    }
  } finally {
    runningOperations.delete(operationId)
  }
  emit(resolveFinalStatus(stopped, failures.length, rows.length))
  return { succeeded, failures, stopped }
}
