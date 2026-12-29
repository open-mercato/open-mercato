'use client'

import * as React from 'react'
import Link from 'next/link'
import { Coins } from 'lucide-react'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { ProcessValueModel } from '../../lib/processes/kpis/indicators'
import type { ValueVsCost } from '../../lib/processes/kpis/engine'
import { formatCostCompact } from '../costs/costStatsView'
import { formatMinor } from './kpiFormat'
import { LowSampleHint } from '../costs/LowSampleHint'

type CasePosition = 'below_median' | 'above_median' | 'outlier'

type SnapshotSlice = { valueVsCost: ValueVsCost; valueModel: ProcessValueModel | null }

const POSITION_VARIANT: Record<CasePosition, StatusBadgeVariant> = {
  below_median: 'success',
  above_median: 'info',
  outlier: 'warning',
}

export function caseCostPosition(costMicros: number | null, p50: number | null, p95: number | null): CasePosition | null {
  if (costMicros == null || p50 == null) return null
  if (p95 != null && costMicros > p95) return 'outlier'
  return costMicros > p50 ? 'above_median' : 'below_median'
}

export function caseValueAtStake(model: ProcessValueModel | null, subjectValueMinor: number | null): number | null {
  if (!model || model.kind === 'none') return null
  if (model.kind === 'fixed_per_case') return model.amountMinor ?? null
  if (subjectValueMinor == null) return null
  if (model.kind === 'subject_value') return subjectValueMinor
  return Math.round((subjectValueMinor * (model.percent ?? 0)) / 100)
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <div className="mt-0.5 text-sm font-medium text-foreground">{children}</div>
    </div>
  )
}

export function CaseCostValueCard(props: {
  processDefinitionId: string | null
  costMicros: number | null
  runCount: number
  subjectValueMinor: number | null
  subjectCurrency: string | null
}) {
  const { processDefinitionId, costMicros, runCount, subjectValueMinor, subjectCurrency } = props
  const t = useT()
  const locale = useLocale()
  const scopeVersion = useOrganizationScopeVersion()
  const [snapshot, setSnapshot] = React.useState<SnapshotSlice | null>(null)

  React.useEffect(() => {
    if (!processDefinitionId) {
      setSnapshot(null)
      return
    }
    let cancelled = false
    setSnapshot(null)
    apiCall<SnapshotSlice>(`/api/agent_orchestrator/processes/${encodeURIComponent(processDefinitionId)}/kpis?window=90d`)
      .then((call) => {
        if (cancelled) return
        setSnapshot(call.ok && call.result ? call.result : null)
      })
      .catch(() => {
        if (!cancelled) setSnapshot(null)
      })
    return () => {
      cancelled = true
    }
  }, [processDefinitionId, scopeVersion])

  const benchmark = snapshot?.valueVsCost ?? null
  const position = caseCostPosition(costMicros, benchmark?.p50CostMicros ?? null, benchmark?.p95CostMicros ?? null)
  const valueModel = snapshot?.valueModel ?? null
  const valueCurrency = valueModel?.currency ?? subjectCurrency ?? benchmark?.currency ?? null
  const value = caseValueAtStake(valueModel, subjectValueMinor)
  const ratio = value != null && costMicros != null && costMicros > 0 ? (value * 10_000) / costMicros : null
  const money = (micros: number | null | undefined) => formatCostCompact(micros, 'USD', locale)

  return (
    <section className="rounded-xl border border-border bg-card p-5 shadow-sm" data-testid="case-cost-value">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Coins className="size-4 text-muted-foreground" />
          {t('agent_orchestrator.costs.case.title', 'Cost & value')}
        </h2>
        {position ? (
          <StatusBadge variant={POSITION_VARIANT[position]} dot>
            {t(`agent_orchestrator.costs.case.position.${position}`)}
          </StatusBadge>
        ) : null}
      </div>
      <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label={t('agent_orchestrator.costs.case.aiCost', 'AI cost of this case')}>
          <span className="tabular-nums">{money(costMicros)}</span>
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            {t('agent_orchestrator.costs.case.runs', '{count} runs', { count: runCount })}
          </span>
        </Fact>
        <Fact label={t('agent_orchestrator.costs.case.benchmark', 'This process, 90 days')}>
          <span className="tabular-nums">
            {benchmark
              ? t('agent_orchestrator.kpi.vvc.percentiles', 'p50 {p50} · p95 {p95}', { p50: money(benchmark.p50CostMicros), p95: money(benchmark.p95CostMicros) })
              : '—'}
          </span>
          <LowSampleHint count={benchmark?.pricedCases} className="ml-1" />
        </Fact>
        <Fact label={valueModel?.label ?? t('agent_orchestrator.costs.case.value', 'Case value')}>
          <span className="tabular-nums">{value != null && valueCurrency ? formatMinor(value, valueCurrency, locale) : '—'}</span>
        </Fact>
        <Fact label={t('agent_orchestrator.kpi.vvc.roi', 'Value ÷ AI cost')}>
          {ratio != null ? (
            <span className="tabular-nums">{new Intl.NumberFormat(locale, { maximumFractionDigits: ratio >= 100 ? 0 : 1 }).format(ratio)}×</span>
          ) : processDefinitionId && snapshot && (!valueModel || valueModel.kind === 'none') ? (
            <Link href={`/backend/processes/definitions/${encodeURIComponent(processDefinitionId)}`} className="text-sm font-normal text-primary hover:underline">
              {t('agent_orchestrator.costs.case.setValueModel', 'Set a value model')}
            </Link>
          ) : (
            '—'
          )}
        </Fact>
      </div>
    </section>
  )
}
