import type { AwilixContainer } from 'awilix'
import type { DataExitProfile, DataExitScope } from '@open-mercato/shared/modules/data-exit'
import type { DataExitEstimateSnapshot } from '../data/entities'
import { estimatePlan, type DataExitEstimateResult } from './estimator'
import { createRowDecryptor, createStrategyContextFactory, loadDataExitPlan } from './runtime'

export type EstimateInput = {
  scope: DataExitScope
  profile?: DataExitProfile
  moduleIds: readonly string[] | null
  includeFiles: boolean
  partSizeBytes: number
}

export async function computeDataExitEstimate(
  container: AwilixContainer,
  input: EstimateInput,
): Promise<DataExitEstimateResult & { skippedTables: number }> {
  const profile: DataExitProfile = input.profile ?? 'standard'
  const runtime = await loadDataExitPlan(container, {
    scope: input.scope,
    profile,
    includeFiles: input.includeFiles,
    moduleIds: input.moduleIds,
  })
  const decrypt = createRowDecryptor(container, runtime.em)
  const contextFactory = createStrategyContextFactory({
    container,
    em: runtime.em,
    exec: runtime.exec,
    plan: runtime.plan,
    scope: input.scope,
    mode: profile === 'gdpr_return' ? 'plain' : 'encrypted',
    decrypt,
  })
  const result = await estimatePlan({
    exec: runtime.exec,
    plan: runtime.plan,
    scope: input.scope,
    includeFiles: input.includeFiles,
    partSizeBytes: input.partSizeBytes,
    strategyContext: () => contextFactory(null, null, new AbortController().signal),
  })
  return { ...result, skippedTables: runtime.plan.skipped.length }
}

export function toEstimateSnapshot(result: DataExitEstimateResult, now: Date = new Date()): DataExitEstimateSnapshot {
  return {
    modules: result.modules.map((entry) => ({
      moduleId: entry.moduleId,
      strategyId: entry.strategyId,
      format: entry.format,
      records: entry.records,
      files: entry.files,
      bytes: entry.bytes,
      exact: entry.exact,
    })),
    totals: result.totals,
    estimatedParts: result.estimatedParts,
    computedAt: now.toISOString(),
  }
}
