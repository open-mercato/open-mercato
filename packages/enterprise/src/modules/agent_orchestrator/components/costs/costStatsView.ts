'use client'

import * as React from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { KpiWindow } from '../../lib/processes/kpis/indicators'
import type { CostStats } from '../../lib/costs/costStats'
import type { CostStatsGroupBy } from '../../data/validators'

export type { CostStats, CostStatsRow } from '../../lib/costs/costStats'

export const COST_STATS_URL = '/api/agent_orchestrator/cost-stats'

export function useCostStats(params: {
  window: KpiWindow
  groupBy: CostStatsGroupBy
  agentId?: string
  processDefinitionId?: string
  refreshKey?: number
  enabled?: boolean
}): { data: CostStats | null; loading: boolean; error: boolean } {
  const { window, groupBy, agentId, processDefinitionId, refreshKey = 0, enabled = true } = params
  const scopeVersion = useOrganizationScopeVersion()
  const [state, setState] = React.useState<{ scopeVersion: number; data: CostStats | null; loading: boolean; error: boolean }>({
    scopeVersion, data: null, loading: true, error: false,
  })
  React.useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const search = new URLSearchParams({ window, groupBy })
    if (agentId) search.set('agentId', agentId)
    if (processDefinitionId) search.set('processDefinitionId', processDefinitionId)
    setState((current) => ({
      scopeVersion,
      data: current.scopeVersion === scopeVersion ? current.data : null,
      loading: true,
      error: false,
    }))
    apiCall<CostStats>(`${COST_STATS_URL}?${search.toString()}`)
      .then((call) => {
        if (cancelled) return
        setState({ scopeVersion, data: call.ok && call.result ? call.result : null, loading: false, error: !call.ok || !call.result })
      })
      .catch(() => {
        if (!cancelled) setState({ scopeVersion, data: null, loading: false, error: true })
      })
    return () => {
      cancelled = true
    }
  }, [window, groupBy, agentId, processDefinitionId, refreshKey, enabled, scopeVersion])
  if (state.scopeVersion !== scopeVersion) return { data: null, loading: enabled, error: false }
  return { data: state.data, loading: state.loading, error: state.error }
}

export function relativeChange(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null || previous === 0) return null
  return (current - previous) / previous
}

export function formatCostCompact(micros: number | null | undefined, currency: string, locale?: string): string {
  if (micros == null || !Number.isFinite(micros)) return '—'
  const amount = micros / 1_000_000
  const options: Intl.NumberFormatOptions = Math.abs(amount) >= 1 || amount === 0
    ? { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }
    : { style: 'currency', currency, maximumSignificantDigits: 3 }
  return new Intl.NumberFormat(locale, options).format(amount)
}
