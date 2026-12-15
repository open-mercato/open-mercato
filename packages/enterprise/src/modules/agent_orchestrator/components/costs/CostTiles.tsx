'use client'

import * as React from 'react'
import { ArrowDownRight, ArrowUpRight } from 'lucide-react'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { formatCostCompact, relativeChange, type CostStats } from './costStatsView'
import { LowSampleHint } from './LowSampleHint'

type CostTileProps = {
  title: string
  value: number | null
  previous?: number | null
  currency: string
  footer?: React.ReactNode
  loading?: boolean
}

function CostDelta({ value, previous }: { value: number | null; previous: number | null | undefined }) {
  const t = useT()
  const locale = useLocale()
  const change = relativeChange(value, previous ?? null)
  if (change == null || Math.abs(change) < 0.005) return null
  const cheaper = change < 0
  return (
    <span
      className={cn('inline-flex items-center gap-0.5 text-xs font-medium', cheaper ? 'text-status-success-text' : 'text-status-error-text')}
      title={t('agent_orchestrator.costs.vsPrevious', 'vs the previous period')}
    >
      {change > 0 ? <ArrowUpRight className="size-3.5" /> : <ArrowDownRight className="size-3.5" />}
      {new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(Math.abs(change))}
    </span>
  )
}

export function CostTile({ title, value, previous, currency, footer, loading }: CostTileProps) {
  const locale = useLocale()
  return (
    <KpiCard
      title={title}
      value={value}
      loading={loading}
      formatValue={(amount) => formatCostCompact(amount, currency, locale)}
      headerAction={<CostDelta value={value} previous={previous} />}
      footer={footer ? <div className="text-xs text-muted-foreground">{footer}</div> : undefined}
    />
  )
}

export function CostTiles({ stats, loading, scope = 'all' }: { stats: CostStats | null; loading: boolean; scope?: 'all' | 'agent' }) {
  const t = useT()
  const locale = useLocale()
  const totals = stats?.totals ?? null
  const previous = stats?.previousTotals ?? null
  const currency = stats?.currency ?? 'USD'
  const number = (value: number) => new Intl.NumberFormat(locale).format(value)
  const money = (value: number | null) => formatCostCompact(value, currency, locale)
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <CostTile
        title={t('agent_orchestrator.costs.tile.total', 'AI cost')}
        value={totals ? totals.totalMicros : null}
        previous={previous?.totalMicros}
        currency={currency}
        loading={loading}
        footer={totals ? t('agent_orchestrator.costs.tile.totalFooter', '{runs} runs · {tokens} tokens', { runs: number(totals.runs), tokens: number(totals.inputTokens + totals.outputTokens) }) : null}
      />
      <CostTile
        title={t('agent_orchestrator.costs.tile.avgRun', 'Average per run')}
        value={totals?.avgMicros ?? null}
        previous={previous?.avgMicros}
        currency={currency}
        loading={loading}
        footer={totals ? <>{t('agent_orchestrator.costs.tile.median', 'Median {value}', { value: money(totals.p50Micros) })} <LowSampleHint count={totals.pricedRuns} /></> : null}
      />
      <CostTile
        title={t('agent_orchestrator.costs.tile.p95Run', 'p95 per run')}
        value={totals?.p95Micros ?? null}
        previous={previous?.p95Micros}
        currency={currency}
        loading={loading}
        footer={totals ? <>{t('agent_orchestrator.costs.tile.p99', 'p99 {value}', { value: money(totals.p99Micros) })} <LowSampleHint count={totals.pricedRuns} /></> : null}
      />
      {scope === 'agent' ? (
        <CostTile
          title={t('agent_orchestrator.costs.tile.perProposal', 'Cost per proposal')}
          value={totals?.costPerProposalMicros ?? null}
          previous={previous?.costPerProposalMicros}
          currency={currency}
          loading={loading}
          footer={totals ? t('agent_orchestrator.costs.tile.proposals', '{count} proposals', { count: number(totals.proposals) }) : null}
        />
      ) : (
        <CostTile
          title={t('agent_orchestrator.costs.tile.perCase', 'Cost per case')}
          value={totals?.costPerCaseMicros ?? null}
          previous={previous?.costPerCaseMicros}
          currency={currency}
          loading={loading}
          footer={totals ? t('agent_orchestrator.costs.tile.cases', '{count} cases · {proposals} proposals', { count: number(totals.cases), proposals: number(totals.proposals) }) : null}
        />
      )}
    </div>
  )
}
