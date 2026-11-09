"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowRight } from 'lucide-react'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { Sparkline, type KpiSignal } from '@open-mercato/ui/backend/charts'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { DateGranularity } from '../../../lib/aggregations'
import { nextBucket, resolveSeriesWindow, startOfBucket } from '../../../lib/kpiSignal'
import type { WidgetDataRequest } from '../../../services/widgetDataService'

export type MetricDetail = {
  title: string
  periodLabel: string
  valueLabel: string
  deltaLabel: string | null
  badge: { variant: StatusBadgeVariant; label: string } | null
  values: number[]
  signal?: KpiSignal
  request: WidgetDataRequest
  reportHref: string
}

type MetricDetailDialogProps = {
  detail: MetricDetail | null
  onOpenChange: (open: boolean) => void
}

const AXIS_LABELS = 5

/** Period caption for a series: the dashboard range plus how the points are bucketed. */
export function describeSeriesPeriod(request: WidgetDataRequest, rangeLabel: string, t: ReturnType<typeof useT>): string {
  const window = resolveSeriesWindow(request)
  if (!window) return rangeLabel
  return t('dashboards.widgets.brief.period', '{range}, {granularity}', { range: rangeLabel, granularity: t(`dashboards.widgets.brief.granularity.${window.granularity}`) })
}

function bucketStarts(request: WidgetDataRequest, count: number): { starts: Date[]; granularity: DateGranularity } | null {
  const window = resolveSeriesWindow(request)
  if (!window) return null
  const starts: Date[] = []
  let cursor = startOfBucket(window.from, window.granularity)
  while (starts.length < count) {
    starts.push(cursor)
    cursor = nextBucket(cursor, window.granularity)
  }
  return { starts, granularity: window.granularity }
}

function formatAxisDate(date: Date, granularity: DateGranularity, locale?: string): string {
  const options: Intl.DateTimeFormatOptions = granularity === 'year'
    ? { year: 'numeric', timeZone: 'UTC' }
    : granularity === 'month' || granularity === 'quarter'
      ? { month: 'short', year: '2-digit', timeZone: 'UTC' }
      : { day: 'numeric', month: 'short', timeZone: 'UTC' }
  return new Intl.DateTimeFormat(locale, options).format(date)
}

/** Full-size view of one metric: value, signal, the series with its natural-limits band, dated axis and legend. */
export function MetricDetailDialog({ detail, onOpenChange }: MetricDetailDialogProps) {
  const t = useT()
  const locale = useLocale()
  const reportRef = React.useRef<HTMLAnchorElement>(null)
  const axis = React.useMemo(() => (detail ? bucketStarts(detail.request, detail.values.length) : null), [detail])
  const axisLabels = React.useMemo(() => {
    if (!axis || axis.starts.length === 0) return []
    const count = Math.min(AXIS_LABELS, axis.starts.length)
    if (count === 1) return [formatAxisDate(axis.starts[0], axis.granularity, locale)]
    return Array.from({ length: count }, (_, index) => {
      const position = Math.round((index * (axis.starts.length - 1)) / (count - 1))
      return formatAxisDate(axis.starts[position], axis.granularity, locale)
    })
  }, [axis, locale])

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      reportRef.current?.click()
    }
  }

  return (
    <Dialog open={detail !== null} onOpenChange={onOpenChange}>
      <DialogContent size="lg" onKeyDown={handleKeyDown}>
        {detail ? (
          <>
            <DialogHeader>
              <DialogTitle>{detail.title}</DialogTitle>
              <DialogDescription>{detail.periodLabel}</DialogDescription>
            </DialogHeader>
            <div className="space-y-5">
              <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
                <p className="text-4xl tabular-nums tracking-tight text-foreground">{detail.valueLabel}</p>
                <div className="flex flex-wrap items-center gap-2 pb-1">
                  {detail.badge ? <StatusBadge variant={detail.badge.variant}>{detail.badge.label}</StatusBadge> : null}
                  {detail.deltaLabel ? <span className="text-sm tabular-nums text-muted-foreground">{detail.deltaLabel}</span> : null}
                </div>
              </div>
              {detail.signal?.description ? <p className="max-w-prose text-sm text-muted-foreground">{detail.signal.description}</p> : null}
              <div className="space-y-2">
                <Sparkline
                  values={detail.values}
                  band={detail.signal?.band}
                  completeCount={detail.signal?.completeCount}
                  highlightIndexes={detail.signal?.highlightIndexes}
                  width={720}
                  height={220}
                  className="h-56 w-full text-chart-1"
                  ariaLabel={detail.title}
                />
                {axisLabels.length > 0 ? (
                  <div className="flex justify-between text-xs tabular-nums text-muted-foreground" aria-hidden="true">
                    {axisLabels.map((label, index) => <span key={`${label}-${index}`}>{label}</span>)}
                  </div>
                ) : null}
              </div>
              <ul className="flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted-foreground">
                <li className="flex items-center gap-2"><span className="h-0.5 w-5 rounded-full bg-chart-1" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendValue')}</li>
                {detail.signal?.band ? <li className="flex items-center gap-2"><span className="h-3 w-5 rounded-sm bg-chart-1/15" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendBand')}</li> : null}
                {detail.signal?.highlightIndexes?.length ? <li className="flex items-center gap-2"><span className="size-2.5 rounded-full bg-chart-1" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendSignal')}</li> : null}
                {detail.signal && detail.signal.completeCount !== undefined && detail.signal.completeCount < detail.values.length ? (
                  <li className="flex items-center gap-2"><span className="w-5 border-t-2 border-dotted border-chart-1" aria-hidden="true" />{t('dashboards.widgets.brief.detail.legendInProgress')}</li>
                ) : null}
              </ul>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('dashboards.widgets.brief.detail.close')}</Button>
              <Button asChild>
                <Link ref={reportRef} href={detail.reportHref}>
                  {t('dashboards.widgets.brief.detail.open')}
                  <ArrowRight className="size-4" aria-hidden="true" />
                </Link>
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
