"use client"

import * as React from 'react'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import type { ReportColumnDescriptor, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { columnHeaderLabel, findColumn, formatReportValue, rollupCellLabel } from '../../../lib/format'
import { TruncatedCell } from '@open-mercato/ui/backend/TruncatedCell'
import { ReportChart } from '../../ReportChart'
import { TruncationNotice } from '../../TruncationNotice'
import { readFkLabels } from '../../run-result'
import { TONE_CELL_CLASSES, cellTone, conditionalFormatMap } from '../../../lib/conditional-format'

export type ReportRunMeta = {
  fields?: string[]
  columns?: ReportColumnDescriptor[]
  mixedCurrencyColumns?: string[]
  fkLabels?: Record<string, string>
  truncated?: boolean
  cap?: number
}

export function readRunMeta(raw: unknown): ReportRunMeta {
  if (!raw || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  return {
    fields: Array.isArray(obj.fields) ? obj.fields.filter((f): f is string => typeof f === 'string') : undefined,
    columns: Array.isArray(obj.columns) ? (obj.columns as ReportColumnDescriptor[]) : undefined,
    mixedCurrencyColumns: Array.isArray(obj.mixedCurrencyColumns)
      ? obj.mixedCurrencyColumns.filter((f): f is string => typeof f === 'string')
      : undefined,
    fkLabels: readFkLabels(obj),
    truncated: obj.truncated === true ? true : undefined,
    cap: typeof obj.cap === 'number' ? obj.cap : undefined,
  }
}

export type ReportResultViewProps = {
  rows: Record<string, unknown>[]
  meta?: ReportRunMeta
  /** Report definition; selects chart / KPI rendering and supplies column format overrides. */
  definition?: ReportDefinition | null
  /** Force a table even for chart / summary reports (dashboard tile `inline` mode with a table preference). */
  preferTable?: boolean
  maxRows?: number
  /** Drill-down (dashboards): chart point click with the x-axis value. */
  onDrillPoint?: (xValue: string | number) => void
  /** Drill-down (dashboards): table row click (grouped / summary rows). */
  onDrillRow?: (row: Record<string, unknown>) => void
  /** Dashboard tile density: fixed columns, truncated cells with a tooltip, no horizontal scroll. */
  compact?: boolean
  /** Plot height in px (dashboard tiles pass their measured body height so the chart fills it). */
  chartHeight?: number
  /** DS text size of single-row summary values (scaled by tile height on dashboards). */
  valueClassName?: string
}

function resolveColumnKeys(rows: Record<string, unknown>[], meta: ReportRunMeta | undefined): string[] {
  if (meta?.fields && meta.fields.length > 0) return meta.fields
  if (meta?.columns && meta.columns.length > 0) return meta.columns.map((column) => column.key)
  return rows[0] ? Object.keys(rows[0]) : []
}

/**
 * Read-only rendering of a report run (`rows` + `meta.columns`). Every value
 * goes through `formatReportValue` with the viewer's locale.
 */
export function ReportResultView(props: ReportResultViewProps) {
  return (
    <>
      <TruncationNotice meta={props.meta} className="mb-2" />
      <ReportResultBody {...props} />
    </>
  )
}

function ReportResultBody({ rows, meta, definition, preferTable, maxRows = 25, onDrillPoint, onDrillRow, compact = false, chartHeight, valueClassName = 'text-2xl' }: ReportResultViewProps) {
  const t = useT()
  const locale = useOptionalLocale() ?? 'en'
  const timeZone = React.useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, [])
  const columnFormats = definition?.columnFormats
  const mixed = React.useMemo(() => new Set(meta?.mixedCurrencyColumns ?? []), [meta?.mixedCurrencyColumns])
  const tones = React.useMemo(() => conditionalFormatMap(definition?.conditionalFormats), [definition?.conditionalFormats])

  const format = React.useCallback(
    (value: unknown, key: string, row?: Record<string, unknown>) =>
      formatReportValue(value, findColumn(meta?.columns, key), {
        locale,
        timeZone,
        translate: (labelKey, fallback) => t(labelKey, fallback),
        row,
        override: columnFormats?.[key],
        fkLabels: meta?.fkLabels,
      }),
    [columnFormats, locale, meta?.columns, meta?.fkLabels, t, timeZone],
  )

  const label = React.useCallback(
    (key: string) => {
      const column = findColumn(meta?.columns, key)
      return column ? columnHeaderLabel(key, column, (labelKey, fallback) => t(labelKey, fallback)) : key
    },
    [meta?.columns, t],
  )

  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }

  if (!preferTable && definition?.type === 'chart' && definition.chart) {
    return <ReportChart spec={definition.chart} groupBy={definition.groupBy} rows={rows} columns={meta?.columns} columnFormats={columnFormats} fkLabels={meta?.fkLabels} onPointClick={onDrillPoint} {...(chartHeight && chartHeight > 0 ? { height: chartHeight } : {})} />
  }

  const keys = resolveColumnKeys(rows, meta)
  const groupKeys = definition?.type === 'grouped' ? definition.groupBy : []
  const translate = (labelKey: string, fallback: string) => t(labelKey, fallback)

  if (!preferTable && definition?.type === 'summary' && rows.length === 1) {
    const row = rows[0]
    return (
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {keys.map((key) => (
          <div key={key} className="min-w-0 rounded-md border border-border bg-background px-3 py-2">
            <dt className="truncate text-xs text-muted-foreground">{label(key)}</dt>
            <dd className={`truncate font-semibold text-foreground ${valueClassName}`}>{format(row[key], key, row)}</dd>
            {mixed.has(key) ? (
              <p className="text-xs text-status-warning-text">{t('reports.format.mixedCurrency', 'Mixed currencies')}</p>
            ) : null}
          </div>
        ))}
      </dl>
    )
  }

  const cellPadding = compact ? 'px-2 py-1' : 'px-3 py-1.5'
  const cell = (content: React.ReactNode) => (compact ? <TruncatedCell maxWidth="100%">{content}</TruncatedCell> : content)
  return (
    <div className={compact ? 'overflow-hidden' : 'overflow-x-auto'}>
      <table className={compact ? 'w-full table-fixed text-xs' : 'w-full text-sm'}>
        <thead>
          <tr className="border-b border-border">
            {keys.map((key) => (
              <th key={key} className={`${cellPadding} text-left text-xs font-medium text-muted-foreground`}>
                {cell(
                  <>
                    <span>{label(key)}</span>
                    {mixed.has(key) ? (
                      <span className="ml-1 text-status-warning-text" title={t('reports.format.mixedCurrency', 'Mixed currencies')}>*</span>
                    ) : null}
                  </>,
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows(rows, maxRows).map((row, idx) => {
            const isRollup = typeof row._level === 'number' && row._level !== 0
            return (
              <tr
                key={idx}
                className={[
                  'border-b border-border/60 last:border-b-0',
                  onDrillRow ? 'cursor-pointer hover:bg-muted/50' : '',
                  isRollup ? 'bg-muted/50 font-medium' : '',
                ].filter(Boolean).join(' ')}
                onClick={onDrillRow ? () => onDrillRow(row) : undefined}
              >
                {keys.map((key) => (
                  <td key={key} className={`${cellPadding} align-top ${toneClass(tones.get(key), row[key])}`.trim()}>
                    {cell(rollupCellLabel(row, groupKeys, key, translate) ?? format(row[key], key, row))}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
      {rows.length > maxRows ? (
        <p className="px-3 pt-1.5 text-xs text-muted-foreground" data-testid="reports-rows-shown">
          {t('reports.embed.rowsShown', 'Showing {shown} of {total} rows.', { shown: Math.max(0, maxRows), total: rows.length })}
        </p>
      ) : null}
    </div>
  )
}

export default ReportResultView

/** The first `maxRows` rows; a grand total cut off by the slice stays as the last row. */
export function visibleRows(rows: Record<string, unknown>[], maxRows: number): Record<string, unknown>[] {
  if (rows.length <= maxRows) return rows
  const total = rows.find((row) => row._level === -1)
  if (!total || maxRows < 1) return rows.slice(0, maxRows)
  return [...rows.slice(0, maxRows - 1).filter((row) => row !== total), total]
}

function toneClass(format: Parameters<typeof cellTone>[0], value: unknown): string {
  const tone = cellTone(format, value)
  return tone ? TONE_CELL_CLASSES[tone] : ''
}
