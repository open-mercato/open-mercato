'use client'

import * as React from 'react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { ProcessKpiSummary } from '../../lib/processes/kpis/snapshotService'
import type { KpiStatus } from '../../lib/processes/kpis/engine'
import { kpiTitle } from './ProcessKpiPanel'
import { formatKpiValue } from './kpiFormat'

const VISIBLE_KPIS = 3

const STATUS_ORDER: Record<KpiStatus, number> = { off_track: 0, at_risk: 1, on_track: 2, no_data: 3 }

const STATUS_DOT: Record<KpiStatus, string> = {
  off_track: 'bg-status-error-icon',
  at_risk: 'bg-status-warning-icon',
  on_track: 'bg-status-success-icon',
  no_data: 'bg-muted-foreground',
}

const STATUS_VALUE: Record<KpiStatus, string> = {
  off_track: 'text-status-error-text',
  at_risk: 'text-status-warning-text',
  on_track: 'text-foreground',
  no_data: 'text-muted-foreground',
}

export function KpiSummaryStrip({ summary }: { summary: ProcessKpiSummary | null }) {
  const t = useT()
  const locale = useLocale()
  if (!summary || summary.kpis.length === 0) {
    return <span className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.list.noKpis', 'No KPIs set')}</span>
  }
  const onTrack = summary.kpis.filter((kpi) => kpi.status === 'on_track').length
  const visible = [...summary.kpis].sort((left, right) => STATUS_ORDER[left.status] - STATUS_ORDER[right.status]).slice(0, VISIBLE_KPIS)
  const hidden = summary.kpis.length - visible.length
  return (
    <div className="min-w-0 space-y-1" title={summary.goal ?? undefined}>
      <p className="text-xs text-muted-foreground">
        {t('agent_orchestrator.kpi.list.onTrack', '{onTrack} of {total} on track · 30 days', { onTrack, total: summary.kpis.length })}
      </p>
      <ul className="space-y-0.5">
        {visible.map((kpi) => (
          <li key={kpi.id} className="flex min-w-0 items-center gap-1.5 text-xs" title={t(`agent_orchestrator.kpi.status.${kpi.status}`)}>
            <span className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT[kpi.status])} aria-hidden />
            <span className="truncate text-muted-foreground">{kpiTitle(t, { ...kpi, statistic: null })}</span>
            <span className={cn('shrink-0 font-medium tabular-nums', STATUS_VALUE[kpi.status])}>{formatKpiValue(kpi.unit, kpi.value, locale)}</span>
          </li>
        ))}
        {hidden > 0 ? (
          <li className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.list.more', '+{count} more', { count: hidden })}</li>
        ) : null}
      </ul>
    </div>
  )
}
