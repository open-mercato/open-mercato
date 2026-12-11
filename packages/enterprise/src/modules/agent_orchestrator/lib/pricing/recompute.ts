import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentRun, AgentSpan } from '../../data/entities'
import { GEN_AI_ATTRIBUTES, LEGACY_LLM_ATTRIBUTES } from '../trace/genAiAttributes'
import { computeRunCost } from './runCost'
import { normalizeAiSdkUsage, normalizeTotalsUsage } from './usageNormalizer'
import type { NormalizedUsage } from './types'

/**
 * Re-prices stored runs with the catalog in force at each run's creation time.
 * Per-request usage is rebuilt from the run's llm spans (which carry the cache
 * and reasoning split when the runtime reported it); a run without spans falls
 * back to its token totals, flagged as an estimate. Only runs whose cost is
 * missing are touched unless `force` is set — a stored cost is otherwise final.
 */

export type RecomputeOptions = {
  tenantId?: string | null
  since?: Date | null
  model?: string | null
  force?: boolean
  limit?: number
}

export type RecomputeSummary = {
  scanned: number
  priced: number
  unpriced: number
  workflowInstanceIds: Array<{ tenantId: string; organizationId: string; workflowInstanceId: string }>
}

function readNumber(attributes: Record<string, unknown>, key: string): number | undefined {
  const value = attributes[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function requestsFromSpans(spans: Array<{ attributes?: Record<string, unknown> | null }>): NormalizedUsage[] {
  const requests: NormalizedUsage[] = []
  for (const span of spans) {
    const attributes = span.attributes ?? {}
    const inputTokens = readNumber(attributes, GEN_AI_ATTRIBUTES.usageInputTokens) ?? readNumber(attributes, LEGACY_LLM_ATTRIBUTES.inputTokens)
    const outputTokens = readNumber(attributes, GEN_AI_ATTRIBUTES.usageOutputTokens) ?? readNumber(attributes, LEGACY_LLM_ATTRIBUTES.outputTokens)
    if (inputTokens === undefined && outputTokens === undefined) continue
    const cachedInputTokens = readNumber(attributes, GEN_AI_ATTRIBUTES.usageCacheReadInputTokens)
    const reasoningTokens = readNumber(attributes, GEN_AI_ATTRIBUTES.usageReasoningOutputTokens)
    const usage = normalizeAiSdkUsage({ inputTokens, outputTokens, cachedInputTokens, reasoningTokens })
    if (usage) requests.push(usage)
  }
  return requests
}

export async function recomputeRunCosts(em: EntityManager, options: RecomputeOptions = {}): Promise<RecomputeSummary> {
  const where: Record<string, unknown> = { deletedAt: null, status: { $ne: 'running' } }
  if (options.tenantId) where.tenantId = options.tenantId
  if (options.since) where.createdAt = { $gte: options.since }
  if (options.model) where.model = options.model
  if (!options.force) where.costMicros = null
  const runs = await em.find(AgentRun, where, { orderBy: { createdAt: 'asc' }, limit: options.limit ?? 5_000 })
  const summary: RecomputeSummary = { scanned: runs.length, priced: 0, unpriced: 0, workflowInstanceIds: [] }
  const seen = new Set<string>()
  for (const run of runs) {
    const spans = await em.find(AgentSpan, { agentRunId: run.id, kind: 'llm' }, { orderBy: { sequence: 'asc' }, fields: ['id', 'attributes'] })
    const fromSpans = requestsFromSpans(spans as Array<{ attributes?: Record<string, unknown> | null }>)
    const requests = fromSpans.length > 0 ? fromSpans : [normalizeTotalsUsage(run.inputTokens, run.outputTokens)].filter((usage): usage is NormalizedUsage => usage != null)
    const cost = await computeRunCost(em, { model: run.model, tenantId: run.tenantId, at: run.createdAt, requests })
    if (cost.usageDetail) run.usageDetail = cost.usageDetail as unknown as Record<string, unknown>
    if (cost.costMicros == null) {
      summary.unpriced += 1
      continue
    }
    run.costMicros = cost.costMicros
    run.costMinor = cost.costMinor
    run.currency = cost.currency
    run.pricingVersionId = cost.pricingVersionId
    run.costBreakdown = cost.costBreakdown as unknown as Record<string, unknown>
    summary.priced += 1
    if (run.workflowInstanceId) {
      const key = `${run.tenantId}:${run.organizationId}:${run.workflowInstanceId}`
      if (!seen.has(key)) {
        seen.add(key)
        summary.workflowInstanceIds.push({ tenantId: run.tenantId, organizationId: run.organizationId, workflowInstanceId: run.workflowInstanceId })
      }
    }
  }
  await em.flush()
  return summary
}
