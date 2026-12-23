"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ComposedSeriesChart, Sparkline } from '@open-mercato/ui/backend/charts'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import type {
  ApmLatencyPoint,
  ApmRuntimePoint,
  ApmTrafficPoint,
} from '../lib/health'
import type { ApmRange } from '../lib/storage/types'
import {
  computeAvgAndPeak,
  formatBucketTime,
  formatCompactNumber,
  formatMb,
  formatMs,
} from './apmFormatters'

export type ApmChartsSectionProps = {
  range: ApmRange
  sloTargetMs: number
  paused: boolean
  latencySeries: ApmLatencyPoint[]
  trafficSeries: ApmTrafficPoint[]
  runtimeSeries: ApmRuntimePoint[]
}

export function ApmChartsSection({
  range,
  sloTargetMs,
  paused,
  latencySeries,
  trafficSeries,
  runtimeSeries,
}: ApmChartsSectionProps) {
  const t = useT()

  const latencyData = React.useMemo(
    () =>
      latencySeries.map((pt) => ({
        label: formatBucketTime(pt.bucketTs, range),
        okP95Ms: pt.okP95Ms,
        p95Ms: pt.p95Ms,
      })),
    [latencySeries, range],
  )

  const trafficData = React.useMemo(
    () =>
      trafficSeries.map((pt) => ({
        label: formatBucketTime(pt.bucketTs, range),
        reqCount: pt.reqCount,
        err5xxCount: pt.err5xxCount,
        conflict409Count: pt.conflict409Count,
      })),
    [trafficSeries, range],
  )

  const loopValues = React.useMemo(
    () => runtimeSeries.map((p) => p.eventLoopExcessP99Ms).filter((v): v is number => v !== null),
    [runtimeSeries],
  )
  const heapValues = React.useMemo(
    () => runtimeSeries.map((p) => p.heapUsedMb).filter((v): v is number => v !== null),
    [runtimeSeries],
  )
  const poolValues = React.useMemo(
    () => runtimeSeries.map((p) => p.pgPoolUsed).filter((v): v is number => v !== null),
    [runtimeSeries],
  )

  const loopStats = computeAvgAndPeak(loopValues)
  const heapStats = computeAvgAndPeak(heapValues)
  const poolStats = computeAvgAndPeak(poolValues)
  const emptyChartText = t('apm.charts.empty', 'No series data recorded for this window.')

  const loopBadgeVariant = paused
    ? 'neutral'
    : loopStats.peak !== null && loopStats.peak > 50
      ? 'warning'
      : 'success'

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg border bg-card p-4">
          <div className="mb-3">
            <h2 className="text-base font-medium text-card-foreground">
              {t('apm.charts.latencyTitle', 'HTTP Latency')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t('apm.charts.latencySubtitle', 'p95 latency across all instances vs SLO target')}
            </p>
          </div>
          <ComposedSeriesChart
            bare
            data={latencyData}
            index="label"
            heightClassName="h-60"
            animate={false}
            emptyMessage={emptyChartText}
            valueFormatter={(val) => formatMs(val)}
            leftAxisFormatter={(val) => `${Math.round(val)}ms`}
            series={[
              {
                key: 'okP95Ms',
                label: t('apm.charts.seriesOkP95', '2xx/3xx p95'),
                type: 'area',
                color: 'emerald',
                yAxisId: 'left',
              },
              {
                key: 'p95Ms',
                label: t('apm.charts.seriesAllP95', 'All p95'),
                type: 'line',
                color: 'blue',
                yAxisId: 'left',
              },
            ]}
            referenceLines={[
              {
                y: sloTargetMs,
                label: t('apm.charts.seriesSloTarget', 'SLO target'),
                color: 'amber',
                yAxisId: 'left',
                strokeDasharray: '4 4',
              },
            ]}
          />
        </div>

        <div className="rounded-lg border bg-card p-4">
          <div className="mb-3">
            <h2 className="text-base font-medium text-card-foreground">
              {t('apm.charts.trafficTitle', 'Throughput & Errors')}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t('apm.charts.trafficSubtitle', 'Request volume on left axis; 5xx and 409 errors on right axis')}
            </p>
          </div>
          <ComposedSeriesChart
            bare
            data={trafficData}
            index="label"
            heightClassName="h-60"
            animate={false}
            emptyMessage={emptyChartText}
            rightAxisMinMax={20}
            leftAxisFormatter={(val) => formatCompactNumber(val)}
            rightAxisFormatter={(val) => String(Math.round(val))}
            series={[
              {
                key: 'reqCount',
                label: t('apm.charts.seriesRequests', 'Requests'),
                type: 'area',
                color: 'emerald',
                yAxisId: 'left',
              },
              {
                key: 'err5xxCount',
                label: t('apm.charts.seriesErrors5xx', '5xx errors'),
                type: 'line',
                color: 'rose',
                yAxisId: 'right',
              },
              {
                key: 'conflict409Count',
                label: t('apm.charts.seriesConflicts409', '409 conflicts'),
                type: 'line',
                color: 'orange',
                yAxisId: 'right',
              },
            ]}
          />
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <div className="rounded-lg border bg-card p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-card-foreground">
              {t('apm.charts.runtimeLoop', 'Event loop lag (p99)')}
            </span>
            <StatusBadge variant={loopBadgeVariant} dot>
              {paused
                ? t('apm.statusBadge.historical', 'Historical')
                : loopBadgeVariant === 'warning'
                  ? t('apm.statusBadge.elevated', 'Elevated')
                  : t('apm.statusBadge.normal', 'Normal')}
            </StatusBadge>
          </div>
          <div className="h-10 w-full text-chart-emerald">
            <Sparkline
              values={loopValues.length > 0 ? loopValues : [0]}
              ariaLabel={t('apm.charts.runtimeLoopAria', 'Event loop lag p99 trend sparkline')}
              className="size-full"
              width={240}
              height={40}
            />
          </div>
          <p className="mt-2 text-xs text-muted-foreground tabular-nums">
            {t('apm.charts.avgVsPeak', 'Avg {{avg}} · Peak {{peak}}', {
              avg: formatMs(loopStats.avg),
              peak: formatMs(loopStats.peak),
            })}
          </p>
        </div>

        <div className="rounded-lg border bg-card p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-card-foreground">
              {t('apm.charts.runtimeHeap', 'Node heap used')}
            </span>
            <StatusBadge variant={paused ? 'neutral' : 'success'} dot>
              {paused
                ? t('apm.statusBadge.historical', 'Historical')
                : t('apm.statusBadge.normal', 'Normal')}
            </StatusBadge>
          </div>
          <div className="h-10 w-full text-chart-blue">
            <Sparkline
              values={heapValues.length > 0 ? heapValues : [0]}
              ariaLabel={t('apm.charts.runtimeHeapAria', 'Node heap memory used trend sparkline')}
              className="size-full"
              width={240}
              height={40}
            />
          </div>
          <p className="mt-2 text-xs text-muted-foreground tabular-nums">
            {t('apm.charts.avgVsPeak', 'Avg {{avg}} · Peak {{peak}}', {
              avg: formatMb(heapStats.avg),
              peak: formatMb(heapStats.peak),
            })}
          </p>
        </div>

        <div className="rounded-lg border bg-card p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-card-foreground">
              {t('apm.charts.runtimePool', 'DB pool connections used')}
            </span>
            <StatusBadge variant={paused ? 'neutral' : 'success'} dot>
              {paused
                ? t('apm.statusBadge.historical', 'Historical')
                : t('apm.statusBadge.normal', 'Normal')}
            </StatusBadge>
          </div>
          <div className="h-10 w-full text-chart-teal">
            <Sparkline
              values={poolValues.length > 0 ? poolValues : [0]}
              ariaLabel={t('apm.charts.runtimePoolAria', 'Database pool connections used trend sparkline')}
              className="size-full"
              width={240}
              height={40}
            />
          </div>
          <p className="mt-2 text-xs text-muted-foreground tabular-nums">
            {t('apm.charts.avgVsPeak', 'Avg {{avg}} · Peak {{peak}}', {
              avg: formatCompactNumber(poolStats.avg),
              peak: formatCompactNumber(poolStats.peak),
            })}
          </p>
        </div>
      </div>
    </div>
  )
}

export default ApmChartsSection
