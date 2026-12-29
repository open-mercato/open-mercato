'use client'

import * as React from 'react'
import Link from 'next/link'
import { RotateCw, TriangleAlert } from 'lucide-react'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { BarChart } from '@open-mercato/ui/backend/charts'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { KPI_WINDOWS, type KpiWindow } from '../../lib/processes/kpis/indicators'
import type { CostStatsGroupBy } from '../../data/validators'
import { CostTiles } from '../../components/costs/CostTiles'
import { formatCostCompact, useCostStats, type CostStatsRow } from '../../components/costs/costStatsView'
import { agentLabelFor, useAgentLabelMap } from '../../components/useAgentLabels'
import { LowSampleHint } from '../../components/costs/LowSampleHint'

type Breakdown = Exclude<CostStatsGroupBy, 'day'>
const BREAKDOWNS: Breakdown[] = ['agent', 'process', 'model']
const MICROS_PER_UNIT = 1_000_000

function rowHref(groupBy: Breakdown, row: CostStatsRow): string | null {
  if (!row.key) return null
  if (groupBy === 'agent') return `/backend/agents/${encodeURIComponent(row.key)}`
  if (groupBy === 'process') return `/backend/processes/definitions/${encodeURIComponent(row.key)}`
  return null
}

export default function AgentCostsPage() {
  const t = useT()
  const locale = useLocale()
  const agentLabels = useAgentLabelMap()
  const [window, setWindow] = React.useState<KpiWindow>('30d')
  const [groupBy, setGroupBy] = React.useState<Breakdown>('agent')
  const [refreshKey, setRefreshKey] = React.useState(0)
  const breakdown = useCostStats({ window, groupBy, refreshKey })
  const daily = useCostStats({ window, groupBy: 'day', refreshKey })

  const currency = breakdown.data?.currency ?? 'USD'
  const money = React.useCallback((micros: number | null) => formatCostCompact(micros, currency, locale), [currency, locale])
  const number = React.useCallback((value: number) => new Intl.NumberFormat(locale).format(value), [locale])
  const totals = breakdown.data?.totals ?? null
  const unpriced = totals?.unpricedRuns ?? 0

  const rowLabel = (row: CostStatsRow): string => {
    if (!row.key) {
      return groupBy === 'process'
        ? t('agent_orchestrator.costs.noProcess', 'Outside any process')
        : t('agent_orchestrator.costs.unknownModel', 'Unknown model')
    }
    if (groupBy === 'agent') return agentLabelFor(agentLabels, row.key)
    return row.label ?? row.key
  }

  const chartData = (daily.data?.groups ?? []).map((row) => ({ day: row.key, cost: row.totalMicros / MICROS_PER_UNIT }))

  return (
    <Page>
      <PageHeader
        title={t('agent_orchestrator.nav.costs', 'Costs')}
        description={t(
          'agent_orchestrator.costs.description',
          'Exact AI cost of every agent run, priced per token meter from the model price catalog.',
        )}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl value={window} onValueChange={(value) => setWindow(value as KpiWindow)}>
              {KPI_WINDOWS.map((entry) => (
                <SegmentedControlItem key={entry} value={entry}>
                  {t(`agent_orchestrator.kpi.window.${entry}`)}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
            <Button variant="outline" onClick={() => setRefreshKey((value) => value + 1)} disabled={breakdown.loading}>
              <RotateCw className="size-4" />
              {t('agent_orchestrator.costs.refresh', 'Refresh')}
            </Button>
          </div>
        }
      />
      <PageBody className="space-y-4">
        {breakdown.error ? <ErrorMessage label={t('agent_orchestrator.costs.loadError', 'Could not load cost statistics.')} /> : null}

        {unpriced > 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
            <TriangleAlert className="size-4 shrink-0" />
            <span>
              {t('agent_orchestrator.costs.unpriced', '{count} runs used a model without a price; their cost is not counted.', { count: number(unpriced) })}
            </span>
            <Button asChild variant="ghost" size="sm">
              <Link href="/backend/settings/model-pricing">{t('agent_orchestrator.costs.openPricing', 'Open model pricing')}</Link>
            </Button>
          </div>
        ) : null}

        <CostTiles stats={breakdown.data} loading={breakdown.loading && !breakdown.data} />

        <BarChart
          title={t('agent_orchestrator.costs.daily', 'AI cost per day')}
          data={chartData}
          index="day"
          categories={['cost']}
          categoryLabels={{ cost: t('agent_orchestrator.costs.tile.total', 'AI cost') }}
          loading={daily.loading && !daily.data}
          valueFormatter={(value) => money(value * MICROS_PER_UNIT)}
          emptyMessage={t('agent_orchestrator.costs.empty', 'No agent runs in this period.')}
          heightClassName="h-56"
        />

        <section className="space-y-3 rounded-xl border border-border bg-card p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold">{t('agent_orchestrator.costs.breakdown', 'Where the money goes')}</h2>
            <SegmentedControl value={groupBy} onValueChange={(value) => setGroupBy(value as Breakdown)}>
              {BREAKDOWNS.map((entry) => (
                <SegmentedControlItem key={entry} value={entry}>
                  {t(`agent_orchestrator.costs.groupBy.${entry}`)}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t(`agent_orchestrator.costs.groupBy.${groupBy}`)}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.runs', 'Runs')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.total', 'Total')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.share', 'Share')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.avg', 'Avg / run')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.p50', 'p50')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.p95', 'p95')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.p99', 'p99')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.perCase', 'Per case')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.perProposal', 'Per proposal')}</TableHead>
                  <TableHead className="text-right">{t('agent_orchestrator.costs.col.tokens', 'Tokens in / out')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(breakdown.data?.groups ?? []).length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={11} className="py-6 text-center text-sm text-muted-foreground">
                      {breakdown.loading ? t('agent_orchestrator.costs.loading', 'Loading costs…') : t('agent_orchestrator.costs.empty', 'No agent runs in this period.')}
                    </TableCell>
                  </TableRow>
                ) : (
                  (breakdown.data?.groups ?? []).map((row) => {
                    const href = rowHref(groupBy, row)
                    const share = totals && totals.totalMicros > 0 ? row.totalMicros / totals.totalMicros : null
                    return (
                      <TableRow key={row.key || 'none'}>
                        <TableCell className="font-medium">
                          <div className="max-w-xs truncate" title={rowLabel(row)}>
                            {href ? (
                              <Link href={href} className="text-primary hover:underline">
                                {rowLabel(row)}
                              </Link>
                            ) : (
                              rowLabel(row)
                            )}
                          </div>
                          {row.unpricedRuns > 0 ? (
                            <span className="block whitespace-nowrap text-xs text-status-warning-text">
                              {t('agent_orchestrator.costs.rowUnpriced', '{count} unpriced', { count: number(row.unpricedRuns) })}
                            </span>
                          ) : null}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{number(row.runs)}</TableCell>
                        <TableCell className="text-right tabular-nums font-medium">{money(row.totalMicros)}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {share == null ? '—' : new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(share)}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{money(row.avgMicros)}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {money(row.p50Micros)}
                          <LowSampleHint count={row.pricedRuns} className="block" />
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{money(row.p95Micros)}</TableCell>
                        <TableCell className="text-right tabular-nums">{money(row.p99Micros)}</TableCell>
                        <TableCell className="text-right tabular-nums">{money(row.costPerCaseMicros)}</TableCell>
                        <TableCell className="text-right tabular-nums">{money(row.costPerProposalMicros)}</TableCell>
                        <TableCell className="text-right tabular-nums text-muted-foreground">
                          <span className="whitespace-nowrap">{number(row.inputTokens)} /</span>{' '}
                          <span className="whitespace-nowrap">{number(row.outputTokens)}</span>
                        </TableCell>
                      </TableRow>
                    )
                  })
                )}
              </TableBody>
            </Table>
          </div>
        </section>
      </PageBody>
    </Page>
  )
}
