import type {
  AnalyticsAttentionRule,
  AnalyticsAttentionSeverity,
} from '@open-mercato/shared/modules/analytics'
import type { WidgetDataRequest, WidgetDataResponse } from '../services/widgetDataService'

export type AttentionStateRecord = {
  ruleId: string
  state: 'snoozed' | 'dismissed'
  snoozedUntil: Date | null
  countAtState: number
  updatedAt?: Date | null
}

export type AttentionItem = {
  id: string
  labelKey: string
  labelFallback: string
  severity: AnalyticsAttentionSeverity
  count: number
  href: string
  updatedAt?: string | null
}

export type AttentionResult = {
  items: AttentionItem[]
  hiddenCount: number
}

export type EvaluateAttentionDeps = {
  rules: AnalyticsAttentionRule[]
  fetchCount(request: WidgetDataRequest, rule: AnalyticsAttentionRule): Promise<WidgetDataResponse>
  /** Runs the widget-data authorization for one count; null hides the rule, a request narrows it. */
  authorize?(request: WidgetDataRequest, rule: AnalyticsAttentionRule): Promise<WidgetDataRequest | null>
  /** Resolves whether the caller may read the rule (entity features + rule features). */
  canRead(rule: AnalyticsAttentionRule): Promise<boolean>
  states: AttentionStateRecord[]
  now?: Date
}

const SEVERITY_RANK: Record<AnalyticsAttentionSeverity, number> = { high: 3, medium: 2, low: 1 }

export function buildAttentionRequest(rule: AnalyticsAttentionRule, now: Date): WidgetDataRequest {
  const filters: NonNullable<WidgetDataRequest['filters']> = (rule.filters ?? []).map((filter) => ({
    field: filter.field,
    operator: filter.operator,
    ...(filter.value !== undefined ? { value: filter.value } : {}),
  }))
  if (rule.olderThan) {
    const threshold = new Date(now.getTime() - Math.max(rule.olderThan.hours, 0) * 3_600_000)
    filters.push({ field: rule.olderThan.field, operator: 'lt', value: threshold.toISOString() })
  }
  return {
    entityType: rule.entityId,
    metric: { field: 'id', aggregate: 'count' },
    ...(filters.length > 0 ? { filters } : {}),
  }
}

/**
 * Snoozed items come back when the snooze expires; dismissed items come back only when the
 * count grows past the value the user dismissed ("until new activity").
 */
export function isSuppressed(state: AttentionStateRecord | undefined, count: number, now: Date): boolean {
  if (!state) return false
  if (state.state === 'snoozed') return state.snoozedUntil !== null && state.snoozedUntil.getTime() > now.getTime()
  return count <= state.countAtState
}

export async function evaluateAttention(deps: EvaluateAttentionDeps): Promise<AttentionResult> {
  const now = deps.now ?? new Date()
  const statesByRule = new Map(deps.states.map((state) => [state.ruleId, state]))
  const evaluated = await Promise.all(
    deps.rules.map(async (rule) => {
      if (!(await deps.canRead(rule))) return null
      const request = buildAttentionRequest(rule, now)
      const authorized = deps.authorize ? await deps.authorize(request, rule) : request
      if (!authorized) return null
      const response = await deps.fetchCount(authorized, rule)
      const count = Math.max(0, Math.round(Number(response.value ?? 0)))
      if (count === 0) return null
      return { rule, count, suppressed: isSuppressed(statesByRule.get(rule.id), count, now) }
    }),
  )
  const visible = evaluated.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  const items = visible
    .filter((entry) => !entry.suppressed)
    .map(({ rule, count }): AttentionItem => ({
      id: rule.id,
      labelKey: rule.labelKey,
      labelFallback: rule.labelFallback,
      severity: rule.severity,
      count,
      href: rule.href,
      updatedAt: statesByRule.get(rule.id)?.updatedAt?.toISOString() ?? null,
    }))
    .sort((left, right) => SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity] || right.count - left.count)
  return { items, hiddenCount: visible.length - items.length }
}
