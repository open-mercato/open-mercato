import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_ERASURE_INCOMPLETE_SCRUB_MS } from './constants'

export const DATA_EXIT_LOST_JOB_AFTER_MS = 10 * 60_000

export type SweepRun = {
  id: string
  tenantId: string
  organizationId: string | null
  status: string
  requestedByUserId: string | null
  attempt: number
}

export type DispatchPorts = {
  claimDueScheduled(now: Date): Promise<SweepRun[]>
  listLostQueued(before: Date): Promise<SweepRun[]>
  listAbandoned(staleBefore: Date): Promise<SweepRun[]>
  enqueue(runId: string): Promise<void>
  emitQueued(run: SweepRun): Promise<void>
  failAbandoned(run: SweepRun): Promise<boolean | void>
}

export type DispatchResult = { dispatched: number; requeued: number; failed: number }

export async function dispatchDueRuns(
  ports: DispatchPorts,
  now: Date = new Date(),
  options: { staleHeartbeatMs?: number; maxAttempts?: number } = {},
): Promise<DispatchResult> {
  const staleHeartbeatMs = options.staleHeartbeatMs ?? 60_000
  const maxAttempts = options.maxAttempts ?? 3
  const due = await ports.claimDueScheduled(now)
  for (const run of due) {
    await ports.enqueue(run.id)
    await ports.emitQueued(run)
  }
  const lost = await ports.listLostQueued(new Date(now.getTime() - DATA_EXIT_LOST_JOB_AFTER_MS))
  const abandoned = await ports.listAbandoned(new Date(now.getTime() - staleHeartbeatMs))
  let requeued = 0
  let failed = 0
  for (const run of [...lost, ...abandoned]) {
    if (run.status === 'running' && run.attempt >= maxAttempts) {
      if (await ports.failAbandoned(run) !== false) failed += 1
      continue
    }
    await ports.enqueue(run.id)
    requeued += 1
  }
  return { dispatched: due.length, requeued, failed }
}

export type ExpirablePart = { id: string; storageKey: string }

export type ExpirePorts = {
  listExpired(now: Date): Promise<SweepRun[]>
  listLiveParts(runId: string): Promise<ExpirablePart[]>
  removeStored(scope: DataExitScope, storageKey: string): Promise<void>
  markPartDeleted(partId: string, now: Date): Promise<void>
  deleteSealedPart?(run: SweepRun, part: ExpirablePart, now: Date, remove: () => Promise<void>): Promise<boolean>
  removePendingUploads?(run: SweepRun): Promise<void>
  claimExpiration(run: SweepRun, now: Date): Promise<boolean>
  onError?(error: unknown, runId: string): void
}

export type ExpireResult = { expired: number; partsDeleted: number; failed: number }

export async function expireRuns(ports: ExpirePorts, now: Date = new Date()): Promise<ExpireResult> {
  const result: ExpireResult = { expired: 0, partsDeleted: 0, failed: 0 }
  for (const run of await ports.listExpired(now)) {
    if (!(await ports.claimExpiration(run, now))) continue
    const scope = { tenantId: run.tenantId, organizationId: run.organizationId }
    let complete = true
    for (const part of await ports.listLiveParts(run.id)) {
      try {
        if (ports.deleteSealedPart) {
          if (await ports.deleteSealedPart(run, part, now, () => ports.removeStored(scope, part.storageKey))) result.partsDeleted += 1
        } else {
          await ports.removeStored(scope, part.storageKey)
          await ports.markPartDeleted(part.id, now)
          result.partsDeleted += 1
        }
      } catch (error) {
        complete = false
        ports.onError?.(error, run.id)
      }
    }
    try {
      await ports.removePendingUploads?.(run)
    } catch (error) {
      complete = false
      ports.onError?.(error, run.id)
    }
    if (complete) {
      result.expired += 1
    } else {
      result.failed += 1
    }
  }
  return result
}

export type ErasureMaintenancePorts = {
  expireOverdueApprovals(now: Date): Promise<number>
  scrubAbandonedIncompleteErasures(before: Date, now: Date): Promise<number>
  purgeExpiredErasureReports(now: Date): Promise<number>
}

export type ErasureMaintenanceResult = {
  approvalsExpired: number
  incompleteScrubbed: number
  reportsPurged: number
}

export async function runErasureMaintenanceSweep(
  ports: ErasureMaintenancePorts,
  now: Date = new Date(),
  options: { incompleteScrubAfterMs?: number } = {},
): Promise<ErasureMaintenanceResult> {
  const scrubAfterMs = options.incompleteScrubAfterMs ?? DATA_EXIT_ERASURE_INCOMPLETE_SCRUB_MS
  const before = new Date(now.getTime() - scrubAfterMs)
  const approvalsExpired = await ports.expireOverdueApprovals(now)
  const incompleteScrubbed = await ports.scrubAbandonedIncompleteErasures(before, now)
  const reportsPurged = await ports.purgeExpiredErasureReports(now)
  return { approvalsExpired, incompleteScrubbed, reportsPurged }
}
