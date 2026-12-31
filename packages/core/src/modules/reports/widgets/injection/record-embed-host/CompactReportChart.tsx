"use client"

import * as React from 'react'
import Link from 'next/link'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { findColumn, formatReportValue } from '../../../lib/format'
import { ReportChart } from '../../ReportChart'
import { ReportResultView, type ReportRunMeta } from './ReportResultView'

export type CompactReportChartProps = {
  rows: Record<string, unknown>[]
  total: number
  meta: ReportRunMeta
  definition: ReportDefinition | null
  /** Report page with the record's parameters applied. */
  viewHref: string
}

const COMPACT_CHART_HEIGHT = 140

/** Headline value of a compact card: the single summary value, else the row total. */
export function compactHeadline(
  rows: readonly Record<string, unknown>[],
  total: number,
  definition: ReportDefinition | null,
): { key: string | null; value: unknown } {
  if (definition?.type === 'summary' && rows.length === 1) {
    const [key] = Object.keys(rows[0])
    if (key) return { key, value: rows[0][key] }
  }
  return { key: null, value: total }
}

/**
 * `compact` size (record-page embeds spec §5): a small chart with the total
 * and a "View report" link that opens the report with the record filter
 * applied — the related-list chart pattern of record pages.
 */
export function CompactReportChart({ rows, total, meta, definition, viewHref }: CompactReportChartProps) {
  const t = useT()
  const locale = useOptionalLocale() ?? 'en'
  const headline = compactHeadline(rows, total, definition)
  const formatted = headline.key
    ? formatReportValue(headline.value, findColumn(meta.columns, headline.key), {
        locale,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        translate: (key, fallback) => t(key, fallback),
        row: rows[0],
        override: definition?.columnFormats?.[headline.key],
        fkLabels: meta.fkLabels,
      })
    : new Intl.NumberFormat(locale).format(total)
  return (
    <div className="space-y-2" data-testid="reports-embed-compact">
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <p className="text-2xl font-semibold text-foreground">{formatted}</p>
          <p className="text-xs text-muted-foreground">
            {headline.key ? t('reports.embed.compact.value', 'Value') : t('reports.embed.compact.total', 'Total')}
          </p>
        </div>
        <Link href={viewHref} className="text-xs text-muted-foreground hover:text-foreground hover:underline">
          {t('reports.embed.compact.viewReport', 'View report')}
        </Link>
      </div>
      {definition?.type === 'chart' && definition.chart && rows.length > 0 ? (
        <ReportChart
          spec={definition.chart}
          groupBy={definition.groupBy}
          rows={rows}
          columns={meta.columns}
          columnFormats={definition.columnFormats}
          fkLabels={meta.fkLabels}
          height={COMPACT_CHART_HEIGHT}
          dataLabels={false}
        />
      ) : headline.key ? null : (
        <ReportResultView rows={rows} meta={meta} definition={definition} preferTable maxRows={3} />
      )}
    </div>
  )
}

export default CompactReportChart
