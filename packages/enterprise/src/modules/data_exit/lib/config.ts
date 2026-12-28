import os from 'node:os'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'

export type DataExitRuntimeConfig = {
  workspaceDir: string
  retentionDays: number
  plainRetentionHours: number
  erasureReportRetentionDays: number
  maxParallelRuns: number
  batchDelayMs: number
}

export function resolveDataExitConfig(env: NodeJS.ProcessEnv = process.env): DataExitRuntimeConfig {
  return {
    workspaceDir: env.OM_DATA_EXIT_WORKSPACE?.trim() || os.tmpdir(),
    retentionDays: parseNumberWithDefault(env.OM_DATA_EXIT_RETENTION_DAYS, 7, { min: 1, integer: true }),
    plainRetentionHours: parseNumberWithDefault(env.OM_DATA_EXIT_PLAIN_RETENTION_HOURS, 48, { min: 1, integer: true }),
    erasureReportRetentionDays: parseNumberWithDefault(
      env.OM_DATA_EXIT_ERASURE_REPORT_RETENTION_DAYS,
      90,
      { min: 1, integer: true },
    ),
    maxParallelRuns: parseNumberWithDefault(env.OM_DATA_EXIT_MAX_PARALLEL_RUNS, 1, { min: 1, integer: true }),
    batchDelayMs: parseNumberWithDefault(env.OM_DATA_EXIT_BATCH_DELAY_MS, 0, { min: 0, integer: true }),
  }
}

export function retentionExpiry(run: { mode: 'plain' | 'encrypted' }, config: DataExitRuntimeConfig, finishedAt: Date): Date {
  const ms = run.mode === 'plain' ? config.plainRetentionHours * 3_600_000 : config.retentionDays * 86_400_000
  return new Date(finishedAt.getTime() + ms)
}

export function erasureReportExpiry(config: DataExitRuntimeConfig, finishedAt: Date): Date {
  return new Date(finishedAt.getTime() + config.erasureReportRetentionDays * 86_400_000)
}
