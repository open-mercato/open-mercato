"use client"

import * as React from 'react'
import { KpiCard } from '@open-mercato/ui/backend/charts'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDateTime, formatDurationSeconds } from '@open-mercato/shared/lib/time'
import type { QuoteViewsSummary } from './types'

export type QuoteViewKpisProps = {
  summary: QuoteViewsSummary
}

const formatCount = (value: number) => String(Math.round(value))

export function QuoteViewKpis({ summary }: QuoteViewKpisProps) {
  const t = useT()
  const locale = useLocale()
  const formatDuration = React.useCallback((value: number) => formatDurationSeconds(value, locale), [locale])
  const emptyValue = t('sales.quotes.views.noValue', 'None')

  return (
    <div className="space-y-4">
      {summary.viewingNow ? (
        <StatusBadge variant="success" dot>
          {t('sales.quotes.views.viewingNow', 'Viewing now')}
        </StatusBadge>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          title={t('sales.quotes.views.kpi.visits', 'Visits')}
          value={summary.visitCount}
          formatValue={formatCount}
        />
        <KpiCard
          title={t('sales.quotes.views.kpi.totalActive', 'Total active time')}
          value={summary.totalActiveSeconds}
          formatValue={formatDuration}
          footer={
            <span className="text-xs text-muted-foreground">
              {t('sales.quotes.views.kpi.totalTab', 'Tab time: {{duration}}', {
                duration: formatDurationSeconds(summary.totalTabSeconds, locale),
              })}
            </span>
          }
        />
        <KpiCard
          title={t('sales.quotes.views.kpi.scrollDepth', 'Deepest scroll')}
          value={summary.maxScrollPercent}
          formatValue={formatCount}
          suffix="%"
        />
        <KpiCard
          title={t('sales.quotes.views.kpi.printOpened', 'Print opened')}
          value={summary.printedCount}
          formatValue={formatCount}
        />
      </div>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
        <div className="flex gap-2">
          <dt className="text-muted-foreground">{t('sales.quotes.views.kpi.firstViewed', 'First viewed')}</dt>
          <dd>{formatDateTime(summary.firstViewedAt) ?? emptyValue}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="text-muted-foreground">{t('sales.quotes.views.kpi.lastViewed', 'Last viewed')}</dt>
          <dd>{formatDateTime(summary.lastViewedAt) ?? emptyValue}</dd>
        </div>
      </dl>
    </div>
  )
}

export default QuoteViewKpis
