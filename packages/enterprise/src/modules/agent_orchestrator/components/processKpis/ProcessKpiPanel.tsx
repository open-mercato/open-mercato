"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowDownRight, ArrowUpRight, Lightbulb, Pencil, RotateCw, Target, TrendingUp } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { KpiCard, Sparkline } from '@open-mercato/ui/backend/charts'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { cn } from '@open-mercato/shared/lib/utils'
import type { KpiWindow } from '../../lib/processes/kpis/indicators'
import { CASE_TAIL_STAGE, type KpiResult, type KpiStatus, type ValueVsCost } from '../../lib/processes/kpis/engine'
import type { KpiInsight } from '../../lib/processes/kpis/insights'
import { agentLabelFor, useAgentLabelMap } from '../useAgentLabels'
import { formatKpiValue, formatMinor } from './kpiFormat'
import { LowSampleHint } from '../costs/LowSampleHint'

export type ProcessKpiSnapshotView = {
  window: KpiWindow
  computedAt: string
  goal: string | null
  kpis: KpiResult[]
  valueVsCost: ValueVsCost
  insights: KpiInsight[]
  caseLabels?: Record<string, string>
  truncated?: boolean
  caseCap?: number
}

export function humanizeFacetKey(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return words || key
}

export const KPI_STATUS_VARIANT: Record<KpiStatus, StatusBadgeVariant> = {
  on_track: 'success',
  at_risk: 'warning',
  off_track: 'error',
  no_data: 'neutral',
}

const INSIGHT_TONE: Record<KpiInsight['severity'], string> = {
  critical: 'border-status-error-border bg-status-error-bg',
  warning: 'border-status-warning-border bg-status-warning-bg',
  positive: 'border-status-success-border bg-status-success-bg',
  info: 'border-border bg-muted/30',
}

export function kpiTitle(t: ReturnType<typeof useT>, kpi: Pick<KpiResult, 'indicator' | 'label' | 'statistic'>): string {
  if (kpi.label) return kpi.label
  const base = t(`agent_orchestrator.kpi.indicator.${kpi.indicator}`)
  return kpi.statistic ? `${base} (${t(`agent_orchestrator.kpi.statistic.${kpi.statistic}`)})` : base
}

function KpiTile({ kpi, locale }: { kpi: KpiResult; locale: string }) {
  const t = useT()
  const delta = kpi.value != null && kpi.previousValue != null && kpi.previousValue !== 0
    ? (kpi.value - kpi.previousValue) / Math.abs(kpi.previousValue)
    : null
  const improving = delta != null && (kpi.direction === 'max' ? delta > 0 : delta < 0)
  const seriesValues = kpi.series.map((point) => point.value).filter((value): value is number => value != null)
  return (
    <KpiCard
      title={kpiTitle(t, kpi)}
      value={kpi.value}
      formatValue={(value) => formatKpiValue(kpi.unit, value, locale)}
      headerAction={<StatusBadge variant={KPI_STATUS_VARIANT[kpi.status]} dot>{t(`agent_orchestrator.kpi.status.${kpi.status}`)}</StatusBadge>}
      footer={
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <Target className="size-3.5" />
              {t('agent_orchestrator.kpi.target', 'Target {target}', {
                target: `${kpi.direction === 'max' ? '≥' : '≤'} ${formatKpiValue(kpi.unit, kpi.target, locale)}`,
              })}
            </span>
            {delta != null && Math.abs(delta) >= 0.005 ? (
              <span className={cn('inline-flex items-center gap-0.5 font-medium', improving ? 'text-status-success-text' : 'text-status-error-text')}>
                {delta > 0 ? <ArrowUpRight className="size-3.5" /> : <ArrowDownRight className="size-3.5" />}
                {new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(Math.abs(delta))}
              </span>
            ) : null}
          </div>
          {seriesValues.length >= 2 ? (
            <Sparkline values={seriesValues} ariaLabel={t('agent_orchestrator.kpi.sparkline', 'Trend over the window')} height={28} className="w-full" />
          ) : null}
          <p className="text-xs text-muted-foreground">
            {t('agent_orchestrator.kpi.sample', '{count} cases', { count: kpi.sampleSize })}
          </p>
        </div>
      }
    />
  )
}

export function insightText(t: ReturnType<typeof useT>, insight: KpiInsight, kpis: KpiResult[], locale: string, agentLabel: (id: string) => string): string {
  const kpi = kpis.find((entry) => entry.id === insight.kpiId)
  const raw = insight.params
  const params: Record<string, string | number> = { ...raw, kpi: kpi ? kpiTitle(t, kpi) : '' }
  if (typeof raw.dimension === 'string') {
    const dimension = raw.dimension
    params.dimension = dimension === 'agent'
      ? t('agent_orchestrator.kpi.dimension.agent')
      : dimension === 'outcome'
        ? t('agent_orchestrator.kpi.dimension.outcome')
        : humanizeFacetKey(dimension.replace(/^facet:/, ''))
    params.segment = dimension === 'agent' ? agentLabel(String(raw.value)) : String(raw.value)
  }
  if (insight.metric) {
    params.value = formatKpiValue(insight.metric.unit, insight.metric.value, locale)
    if (insight.metric.baseline != null) params.baseline = formatKpiValue(insight.metric.unit, insight.metric.baseline, locale)
  }
  if (typeof raw.agentId === 'string') params.agent = agentLabel(raw.agentId)
  if (typeof raw.stage === 'string') {
    params.stage = raw.stage === CASE_TAIL_STAGE
      ? t('agent_orchestrator.kpi.stage.tail', 'closing the case')
      : raw.stage.replace(/^(stage|status):/, '')
  }
  if (insight.kind === 'correction_reasons') {
    const reasons = [1, 2, 3]
      .filter((index) => insight.params[`reason${index}`] != null)
      .map((index) => `„${insight.params[`reason${index}`]}” (${insight.params[`count${index}`]})`)
    params.reasons = reasons.join(', ')
  }
  return t(`agent_orchestrator.kpi.insight.${insight.kind}`, params)
}

export type ProcessKpiPanelProps = {
  definitionId: string
  goal: string | null
  hasKpis: boolean
  canEdit: boolean
  onEdit: () => void
  agentLabel?: (agentId: string) => string
  refreshKey?: number
}

export function ProcessKpiPanel({ definitionId, goal, hasKpis, canEdit, onEdit, agentLabel: agentLabelProp, refreshKey = 0 }: ProcessKpiPanelProps) {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const lastScopeVersionRef = React.useRef(scopeVersion)
  const requestSeqRef = React.useRef(0)
  const agentLabels = useAgentLabelMap()
  const agentLabel = React.useCallback((agentId: string) => agentLabelProp?.(agentId) ?? agentLabelFor(agentLabels, agentId), [agentLabelProp, agentLabels])
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const [window, setWindow] = React.useState<KpiWindow>('30d')
  const [snapshot, setSnapshot] = React.useState<ProcessKpiSnapshotView | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState(false)

  const load = React.useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    const call = await apiCall<ProcessKpiSnapshotView>(
      `/api/agent_orchestrator/processes/${encodeURIComponent(definitionId)}/kpis?window=${window}`,
    )
    if (seq !== requestSeqRef.current) return
    if (call.ok && call.result && Array.isArray(call.result.kpis)) {
      setSnapshot(call.result)
      setError(false)
    } else {
      setSnapshot(null)
      setError(true)
    }
    setLoading(false)
  }, [definitionId, window])

  React.useEffect(() => {
    if (lastScopeVersionRef.current !== scopeVersion) {
      lastScopeVersionRef.current = scopeVersion
      setSnapshot(null)
    }
    void load()
    return () => {
      requestSeqRef.current += 1
    }
  }, [load, refreshKey, scopeVersion])

  const valueVsCost = snapshot?.valueVsCost ?? null
  const insights = snapshot?.insights ?? []

  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="inline-flex items-center gap-2 text-base font-semibold text-foreground">
            <TrendingUp className="size-4 shrink-0 text-muted-foreground" />
            {t('agent_orchestrator.kpi.title')}
          </h2>
          {goal ? (
            <p className="text-sm text-foreground">
              <span className="font-medium text-muted-foreground">{t('agent_orchestrator.kpi.goalPrefix')} </span>
              {goal}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.kpi.noGoal')}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <SegmentedControl value={window} onValueChange={(value) => setWindow(value as KpiWindow)}>
            <SegmentedControlItem value="7d">{t('agent_orchestrator.kpi.window.7d')}</SegmentedControlItem>
            <SegmentedControlItem value="30d">{t('agent_orchestrator.kpi.window.30d')}</SegmentedControlItem>
            <SegmentedControlItem value="90d">{t('agent_orchestrator.kpi.window.90d')}</SegmentedControlItem>
          </SegmentedControl>
          <Button type="button" variant="ghost" size="sm" onClick={() => void load()} disabled={loading} aria-label={t('agent_orchestrator.kpi.refresh')}>
            <RotateCw className="size-4" />
          </Button>
          {canEdit ? (
            <Button type="button" variant="outline" size="sm" onClick={onEdit}>
              <Pencil className="mr-2 size-4" />
              {t('agent_orchestrator.kpi.edit')}
            </Button>
          ) : null}
        </div>
      </div>

      {error ? <p className="text-sm text-status-error-text">{t('agent_orchestrator.kpi.loadError')}</p> : null}
      {loading && !snapshot ? (
        <div className="flex justify-center py-6"><Spinner /></div>
      ) : null}

      {snapshot && !hasKpis ? (
        <EmptyState
          title={t('agent_orchestrator.kpi.emptyTitle')}
          description={t('agent_orchestrator.kpi.emptyDescription')}
          actions={canEdit ? <Button type="button" size="sm" onClick={onEdit}>{t('agent_orchestrator.kpi.emptyAction')}</Button> : undefined}
        />
      ) : null}

      {snapshot?.truncated ? (
        <p className="text-xs text-muted-foreground">
          {t('agent_orchestrator.kpi.truncated', 'This window has more cases than can be analysed at once, so the figures cover the most recent {count} cases.', {
            count: (snapshot.caseCap ?? 0).toLocaleString(locale),
          })}
        </p>
      ) : null}

      {snapshot && snapshot.kpis.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {snapshot.kpis.map((kpi) => <KpiTile key={kpi.id} kpi={kpi} locale={locale} />)}
        </div>
      ) : null}

      {valueVsCost ? (
        <div className="grid gap-3 rounded-lg border border-border bg-muted/30 p-4 text-sm sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.vvc.cases')}</div>
            <div className="text-base font-semibold tabular-nums">{valueVsCost.cases}</div>
            <div className="text-xs text-muted-foreground">
              {t('agent_orchestrator.kpi.vvc.casesBreakdown', '{completed} done · {open} open · {failed} failed', {
                completed: valueVsCost.completed,
                open: valueVsCost.open,
                failed: valueVsCost.failed,
              })}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.vvc.aiCost')}</div>
            <div className="text-base font-semibold tabular-nums">{formatKpiValue('micros', valueVsCost.totalCostMicros, locale)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.vvc.costPerCase')}</div>
            <div className="text-base font-semibold tabular-nums">{formatKpiValue('micros', valueVsCost.avgCostMicros, locale)}</div>
            <div className="text-xs text-muted-foreground">
              {t('agent_orchestrator.kpi.vvc.percentiles', 'p50 {p50} · p95 {p95}', {
                p50: formatKpiValue('micros', valueVsCost.p50CostMicros, locale),
                p95: formatKpiValue('micros', valueVsCost.p95CostMicros, locale),
              })}{' '}
              <LowSampleHint count={valueVsCost.pricedCases} />
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{valueVsCost.valueLabel ?? t('agent_orchestrator.kpi.vvc.value')}</div>
            <div className="text-base font-semibold tabular-nums">
              {valueVsCost.totalValueMinor == null ? '—' : formatMinor(valueVsCost.totalValueMinor, valueVsCost.currency, locale)}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.vvc.roi')}</div>
            <div className="text-base font-semibold tabular-nums text-status-success-text">{formatKpiValue('ratio', valueVsCost.roi, locale)}</div>
            {valueVsCost.roi != null && valueVsCost.currency !== 'USD' ? (
              <div className="text-xs text-muted-foreground">{t('agent_orchestrator.kpi.vvc.currencyNote', 'Value in {currency}, cost in USD', { currency: valueVsCost.currency })}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      {snapshot && hasKpis ? (
        <div className="space-y-2">
          <h3 className="inline-flex items-center gap-2 text-sm font-semibold text-foreground">
            <Lightbulb className="size-4 text-muted-foreground" />
            {t('agent_orchestrator.kpi.insights.title')}
          </h3>
          {snapshot.kpis.every((kpi) => kpi.sampleSize === 0) ? (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.kpi.insights.noCases')}</p>
          ) : insights.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.kpi.insights.none')}</p>
          ) : (
            <ul className="space-y-2">
              {insights.map((insight) => (
                <li key={insight.id} className={cn('rounded-md border px-3 py-2 text-sm', INSIGHT_TONE[insight.severity])}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="min-w-0 flex-1 text-foreground">{insightText(t, insight, snapshot.kpis, locale, agentLabel)}</span>
                    <StatusBadge variant={insight.severity === 'critical' ? 'error' : insight.severity === 'warning' ? 'warning' : insight.severity === 'positive' ? 'success' : 'neutral'}>
                      {t(`agent_orchestrator.kpi.severity.${insight.severity}`)}
                    </StatusBadge>
                  </div>
                  {insight.caseIds && insight.caseIds.length > 0 ? (
                    <div className="mt-1.5 flex flex-wrap gap-1.5 text-xs">
                      {insight.caseIds.slice(0, 6).map((caseId, index) => (
                        <Link key={caseId} href={`/backend/processes/${caseId}`} className="rounded border border-border bg-background px-1.5 py-0.5 text-muted-foreground hover:text-foreground">
                          {snapshot.caseLabels?.[caseId] ?? t('agent_orchestrator.kpi.insights.case', 'Case {index}', { index: index + 1 })}
                        </Link>
                      ))}
                      {insight.caseIds.length > 6 ? (
                        <span className="px-1 py-0.5 text-muted-foreground">+{insight.caseIds.length - 6}</span>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {snapshot ? (() => {
            const computedAtLabel = formatDisplayDateTime(snapshot.computedAt, locale, dateLocaleSettings)
            return computedAtLabel ? (
              <p className="text-xs text-muted-foreground">
                {t('agent_orchestrator.kpi.computedAt', 'Computed {date}', {
                  date: computedAtLabel,
                })}
              </p>
            ) : null
          })() : null}
        </div>
      ) : null}
    </section>
  )
}

export default ProcessKpiPanel
