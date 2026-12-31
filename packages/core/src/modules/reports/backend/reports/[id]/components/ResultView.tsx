"use client"

import * as React from 'react'
import Link from 'next/link'
import { ChevronDown, ChevronRight, SlidersHorizontal } from 'lucide-react'
import { useOptionalLocale } from '@open-mercato/shared/lib/i18n/context'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import {
  measureAlias,
  type ConditionalFormat,
  type ConditionalFormatRule,
  type DatasetFieldKind,
  type FieldFormat,
  type MeasureExpr,
  type ReportColumnDescriptor,
} from '@open-mercato/shared/modules/reports/dsl'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Button } from '@open-mercato/ui/primitives/button'
import { cn } from '@open-mercato/shared/lib/utils'
import { NULL_DISPLAY, findColumn, formatReportValue } from '../../../../lib/format'
import type { BuilderDefinition } from '../../../../lib/definition-migrate'
import { TONE_CELL_CLASSES, cellTone, conditionalFormatMap } from '../../../../lib/conditional-format'
import { isRowCollapsed, rollupRowInfo, subtotalGroupId } from './authoring-helpers'
import { ConditionalFormatEditor } from './ConditionalFormatEditor'
import { planRecordColumns, recordHrefFor } from '../../../../lib/record-links'

type EnumOption = string | number | { value: string | number; labelKey?: string }

export type ResultField = {
  key: string
  labelKey: string
  /** Author label (computed columns) or a qualified joined-field label; wins over `labelKey`. */
  label?: string
  kind: string
  options?: EnumOption[]
}

/** Display label of a builder / result field. */
export function resultFieldLabel(field: ResultField, t: TranslateFn): string {
  return field.label ?? t(field.labelKey, field.key)
}

const DESCRIPTOR_KINDS: ReadonlySet<string> = new Set<DatasetFieldKind>([
  'id', 'text', 'integer', 'float', 'money', 'boolean', 'date', 'datetime', 'enum', 'fk', 'json',
])

function isDescriptorKind(kind: string): kind is Exclude<DatasetFieldKind, 'custom_field'> {
  return DESCRIPTOR_KINDS.has(kind)
}

/** Client-side descriptor for a dataset field, used for pivot column header values. */
export function describeResultField(field: ResultField | undefined, key: string): ReportColumnDescriptor {
  if (!field) return { key, kind: 'text' }
  return {
    key,
    labelKey: field.labelKey,
    kind: isDescriptorKind(field.kind) ? field.kind : 'text',
    ...(field.options ? { options: field.options } : {}),
  }
}

export function definitionMeasureList(definition: BuilderDefinition): MeasureExpr[] {
  switch (definition.type) {
    case 'grouped':
    case 'summary':
    case 'chart':
      return definition.measures
    case 'pivot':
      return definition.value && definition.value.field ? [definition.value] : []
    default:
      return []
  }
}

export function measureLabel(measure: MeasureExpr, fieldByKey: ReadonlyMap<string, ResultField>, t: TranslateFn): string {
  if (measure.alias && measure.alias.trim()) return measure.alias.trim()
  const field = fieldByKey.get(measure.field)
  const fieldLabel = field ? resultFieldLabel(field, t) : measure.field
  return t('reports.detail.result.measureLabel', '{aggregation} · {field}', {
    aggregation: t(`reports.detail.aggregation.${measure.aggregation}`, measure.aggregation),
    field: fieldLabel,
  })
}

/** Legend / tooltip labels for chart series, keyed by measure alias. */
export function buildSeriesLabels(
  definition: BuilderDefinition,
  fieldByKey: ReadonlyMap<string, ResultField>,
  t: TranslateFn,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const measure of definitionMeasureList(definition)) out[measureAlias(measure)] = measureLabel(measure, fieldByKey, t)
  return out
}

export type ValueFormatter = (value: unknown, key: string, row?: Record<string, unknown>) => string

export function useReportValueFormatter(
  columns: readonly ReportColumnDescriptor[] | undefined,
  definition: BuilderDefinition,
  t: TranslateFn,
  fkLabels?: Readonly<Record<string, string>>,
): ValueFormatter {
  const locale = useOptionalLocale() ?? 'en'
  const overrides = definition.columnFormats
  return React.useCallback(
    (value, key, row) =>
      formatReportValue(value, findColumn(columns, key), {
        locale,
        translate: (labelKey, fallback) => t(labelKey, fallback),
        row,
        override: overrides?.[key],
        fkLabels,
      }),
    [columns, fkLabels, locale, overrides, t],
  )
}

function columnHeaderLabel(
  key: string,
  definition: BuilderDefinition,
  fieldByKey: ReadonlyMap<string, ResultField>,
  locale: string,
  t: TranslateFn,
  fkLabels?: Readonly<Record<string, string>>,
  columns?: readonly ReportColumnDescriptor[],
): string {
  const measure = definitionMeasureList(definition).find((m) => measureAlias(m) === key)
  if (measure) return measureLabel(measure, fieldByKey, t)
  if (definition.type === 'pivot' && !definition.rows.includes(key)) {
    if (definition.cols.length === 0 && definition.value) return measureLabel(definition.value, fieldByKey, t)
    const parts = key.split('|')
    return parts
      .map((part, idx) => {
        const colKey = definition.cols[idx]
        if (part === '∅') return NULL_DISPLAY
        if (!colKey) return part
        return formatReportValue(part, describeResultField(fieldByKey.get(colKey), colKey), {
          locale,
          translate: (labelKey, fallback) => t(labelKey, fallback),
          fkLabels,
        })
      })
      .join(' · ')
  }
  const field = fieldByKey.get(key)
  if (field) return resultFieldLabel(field, t)
  const column = findColumn(columns, key)
  if (column?.label) return column.label
  if (column?.labelKey) return t(column.labelKey, key)
  return key
}

const NUMERIC_FORMAT_KINDS = new Set(['integer', 'float', 'money', 'pivot_cell'])
const LINK_KINDS = new Set(['text'])
const DATE_FORMAT_KINDS = new Set(['date', 'datetime'])

function formatEditorKind(column: ReportColumnDescriptor | undefined): 'numeric' | 'date' | null {
  if (!column) return null
  if (NUMERIC_FORMAT_KINDS.has(column.kind)) return 'numeric'
  if (DATE_FORMAT_KINDS.has(column.kind)) return 'date'
  return null
}

/** Drop empty keys so an all-default override removes the entry entirely. */
export function cleanFieldFormat(format: FieldFormat): FieldFormat | undefined {
  const out: FieldFormat = {}
  if (typeof format.precision === 'number') out.precision = format.precision
  if (format.dateStyle) out.dateStyle = format.dateStyle
  if (format.percent) out.percent = true
  if (format.compact) out.compact = true
  return Object.keys(out).length > 0 ? out : undefined
}

const PRECISION_OPTIONS = [0, 1, 2, 3, 4, 5, 6]
const DATE_STYLES: Array<NonNullable<FieldFormat['dateStyle']>> = ['short', 'medium', 'long']

type ColumnFormatEditorProps = {
  label: string
  kind: 'numeric' | 'date'
  value: FieldFormat | undefined
  onChange: (next: FieldFormat | undefined) => void
  t: TranslateFn
}

function ColumnFormatEditor({ label, kind, value, onChange, t }: ColumnFormatEditorProps) {
  const current = value ?? {}
  const update = (patch: Partial<FieldFormat>) => onChange(cleanFieldFormat({ ...current, ...patch }))
  const isCustomized = !!value && Object.keys(value).length > 0
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'rounded-sm p-0.5 hover:bg-muted',
            isCustomized ? 'text-primary' : 'text-muted-foreground',
          )}
          aria-label={t('reports.detail.format.edit', 'Format {column}', { column: label })}
        >
          <SlidersHorizontal className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 space-y-3 p-3" align="start">
        <p className="text-sm font-medium text-foreground">
          {t('reports.detail.format.title', 'Format: {column}', { column: label })}
        </p>
        {kind === 'numeric' ? (
          <>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.format.precision', 'Decimal places')}</span>
              <select
                value={typeof current.precision === 'number' ? String(current.precision) : ''}
                onChange={(e) => update({ precision: e.target.value === '' ? undefined : Number(e.target.value) })}
                className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
              >
                <option value="">{t('reports.detail.format.default', 'Default')}</option>
                {PRECISION_OPTIONS.map((p) => (
                  <option key={p} value={String(p)}>{p}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={Boolean(current.percent)}
                onChange={(e) => update({ percent: e.target.checked || undefined })}
              />
              {t('reports.detail.format.percent', 'Show as percent')}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={Boolean(current.compact)}
                onChange={(e) => update({ compact: e.target.checked || undefined })}
              />
              {t('reports.detail.format.compact', 'Compact (1.2K, 3.4M)')}
            </label>
          </>
        ) : (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.detail.format.dateStyle', 'Date style')}</span>
            <select
              value={current.dateStyle ?? ''}
              onChange={(e) => {
                const next = DATE_STYLES.find((style) => style === e.target.value)
                update({ dateStyle: next })
              }}
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm"
            >
              <option value="">{t('reports.detail.format.default', 'Default')}</option>
              {DATE_STYLES.map((style) => (
                <option key={style} value={style}>{t(`reports.detail.format.dateStyles.${style}`, style)}</option>
              ))}
            </select>
          </label>
        )}
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="outline" disabled={!isCustomized} onClick={() => onChange(undefined)}>
            {t('reports.detail.format.reset', 'Reset')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export type ResultTableProps = {
  rows: Array<Record<string, unknown>>
  columnKeys: string[]
  columns?: ReportColumnDescriptor[]
  mixedCurrencyColumns?: string[]
  definition: BuilderDefinition
  fieldByKey: ReadonlyMap<string, ResultField>
  canEditFormats: boolean
  onColumnFormatChange?: (key: string, format: FieldFormat | undefined) => void
  /** Flat `id → label` map from `meta.fkLabels`; FK values render as names. */
  fkLabels?: Readonly<Record<string, string>>
  /** Conditional formats (tones) applied to cells. */
  conditionalFormats?: readonly ConditionalFormat[]
  /** Column menu: edit the conditional format rules of a column. */
  onConditionalFormatChange?: (key: string, rules: ConditionalFormatRule[]) => void
  /** Grouped results: group keys (enables subtotal styling and collapsing). */
  groupKeys?: readonly string[]
  /** Grouped results run with details: each group's Details rows, shown indented under it. */
  details?: ResultDetails | null
  /** The dataset record page (`{id}` placeholder): flat rows and Details rows with an id link to it. */
  recordHref?: string | null
  t: TranslateFn
}

/** `details` of a grouped run / preview response: rows carry `_group` (index of their group row) and `id`. */
export type ResultDetails = {
  rows: Record<string, unknown>[]
  fields: string[]
  columns?: ReportColumnDescriptor[]
  truncated?: boolean
  cap?: number
  hiddenFields?: string[]
}

/** The `details` block of a run / preview response, when it has the expected shape. */
export function readResultDetails(raw: unknown): ResultDetails | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (!Array.isArray(record.rows) || !Array.isArray(record.fields)) return null
  return {
    rows: record.rows.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object'),
    fields: record.fields.filter((field): field is string => typeof field === 'string'),
    columns: Array.isArray(record.columns) ? (record.columns as ReportColumnDescriptor[]) : undefined,
    truncated: record.truncated === true,
    cap: typeof record.cap === 'number' ? record.cap : undefined,
    hiddenFields: Array.isArray(record.hiddenFields) ? record.hiddenFields.filter((field): field is string => typeof field === 'string') : undefined,
  }
}

const INTERNAL_COLUMNS = new Set(['_level'])
const NO_GROUP_KEYS: readonly string[] = []
const DETAIL_COLUMN_PREFIX = 'detail:'
const NO_DETAIL_ROWS: readonly Record<string, unknown>[] = []

type ResultHeader = {
  key: string
  label: string
  column: ReportColumnDescriptor | undefined
  /** Details column: the field it shows on Details rows (empty on group rows). */
  detailField?: string
}

export function ResultTable({
  rows,
  columnKeys,
  columns,
  mixedCurrencyColumns,
  definition,
  fieldByKey,
  canEditFormats,
  onColumnFormatChange,
  fkLabels,
  conditionalFormats,
  onConditionalFormatChange,
  groupKeys,
  details,
  recordHref,
  t,
}: ResultTableProps) {
  const locale = useOptionalLocale() ?? 'en'
  const format = useReportValueFormatter(columns, definition, t, fkLabels)
  const mixed = React.useMemo(() => new Set(mixedCurrencyColumns ?? []), [mixedCurrencyColumns])
  const formatByColumn = React.useMemo(() => conditionalFormatMap(conditionalFormats), [conditionalFormats])
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set())
  const keys = groupKeys ?? NO_GROUP_KEYS
  const hasRollup = keys.length > 0 && rows.some((row) => typeof row._level === 'number')
  const toggleGroup = (id: string) => setCollapsed((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const visibleRows = React.useMemo(() => {
    const indexed = rows.map((row, index) => ({ row, index }))
    return hasRollup ? indexed.filter(({ row }) => !isRowCollapsed(row, keys, collapsed)) : indexed
  }, [collapsed, hasRollup, keys, rows])
  // Flat rows (no group keys) link to their record from the label column.
  const recordPlan = React.useMemo(
    () => planRecordColumns(columnKeys.filter((key) => !INTERNAL_COLUMNS.has(key)), {
      recordHref: keys.length === 0 ? recordHref : null,
      hideId: false,
      kindOf: (key) => findColumn(columns, key)?.kind ?? fieldByKey.get(key)?.kind,
    }),
    [columnKeys, columns, fieldByKey, keys.length, recordHref],
  )
  const detailFields = keys.length > 0 && details && details.fields.length ? details.fields : null
  const detailColumns = detailFields ? details?.columns : undefined
  const formatDetail = useReportValueFormatter(detailColumns, definition, t, fkLabels)
  // Details rows link to their record from the first text Details column.
  const detailLinkField = detailFields
    ? detailFields.find((key) => key !== 'id' && LINK_KINDS.has(findColumn(detailColumns, key)?.kind ?? fieldByKey.get(key)?.kind ?? '')) ?? detailFields[0]
    : null
  const detailRowsByGroup = React.useMemo(() => {
    const out = new Map<number, Record<string, unknown>[]>()
    if (!detailFields || !details) return out
    for (const row of details.rows) {
      const group = Number(row._group)
      if (!Number.isInteger(group)) continue
      const list = out.get(group)
      if (list) list.push(row)
      else out.set(group, [row])
    }
    return out
  }, [detailFields, details])
  const headers = React.useMemo<ResultHeader[]>(() => {
    const base: ResultHeader[] = recordPlan.keys.map((key) => ({
      key,
      label: columnHeaderLabel(key, definition, fieldByKey, locale, t, fkLabels, columns),
      column: findColumn(columns, key),
    }))
    if (!detailFields) return base
    // Layout: group keys | Details fields | measures.
    const detailHeaders: ResultHeader[] = detailFields.map((field) => ({
      key: `${DETAIL_COLUMN_PREFIX}${field}`,
      label: columnHeaderLabel(field, definition, fieldByKey, locale, t, fkLabels, detailColumns),
      column: findColumn(detailColumns, field),
      detailField: field,
    }))
    return [
      ...base.filter((header) => keys.includes(header.key)),
      ...detailHeaders,
      ...base.filter((header) => !keys.includes(header.key)),
    ]
  }, [columns, definition, detailColumns, detailFields, fieldByKey, fkLabels, keys, locale, recordPlan.keys, t])
  const firstDetailIndex = headers.findIndex((header) => header.detailField !== undefined)
  const renderDetailCell = (row: Record<string, unknown>, field: string): React.ReactNode => {
    const text = formatDetail(row[field], field, row)
    const href = field === detailLinkField ? recordHrefFor(recordHref, row) : null
    if (!href) return text
    return (
      <Link href={href} className="text-primary hover:underline" data-testid="reports-result-detail-link">
        {text}
      </Link>
    )
  }
  const renderCell = (row: Record<string, unknown>, key: string): React.ReactNode => {
    const text = format(row[key], key, row)
    const href = key === recordPlan.linkKey ? recordHrefFor(recordHref, row) : null
    if (!href) return text
    return (
      <Link href={href} className="text-primary hover:underline" data-testid="reports-result-record-link">
        {text}
      </Link>
    )
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border">
            {headers.map(({ key, label, column }) => {
              const editorKind = formatEditorKind(column)
              const numeric = column ? NUMERIC_FORMAT_KINDS.has(column.kind) : false
              return (
                <th
                  key={key}
                  className={cn(
                    'px-3 py-2 text-xs font-medium uppercase tracking-wider text-muted-foreground',
                    numeric ? 'text-right' : 'text-left',
                  )}
                  title={key}
                >
                  <span className={cn('inline-flex items-center gap-1', numeric ? 'flex-row-reverse' : '')}>
                    <span>{label}</span>
                    {canEditFormats && editorKind && onColumnFormatChange ? (
                      <ColumnFormatEditor
                        label={label}
                        kind={editorKind}
                        value={definition.columnFormats?.[key]}
                        onChange={(next) => onColumnFormatChange(key, next)}
                        t={t}
                      />
                    ) : null}
                    {canEditFormats && onConditionalFormatChange ? (
                      <ConditionalFormatEditor
                        label={label}
                        format={formatByColumn.get(key)}
                        onChange={(rules) => onConditionalFormatChange(key, rules)}
                        t={t}
                      />
                    ) : null}
                  </span>
                  {mixed.has(key) ? (
                    <span className="mt-0.5 block text-xs font-normal normal-case tracking-normal text-status-warning-text">
                      {t('reports.format.mixedCurrency', 'Mixed currencies: totals add amounts in different currencies')}
                    </span>
                  ) : null}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map(({ row, index: idx }) => {
            const info = hasRollup ? rollupRowInfo(row) : { kind: 'detail' as const }
            const groupId = info.kind === 'subtotal' ? subtotalGroupId(row, keys, info.level) : null
            const isCollapsed = groupId ? collapsed.has(groupId) : false
            const rowLabel = info.kind === 'total'
              ? t('reports.authoring.result.grandTotal', 'Grand total')
              : info.kind === 'subtotal'
                ? t('reports.authoring.result.subtotal', 'Subtotal')
                : null
            const detailRows = detailRowsByGroup.get(idx) ?? NO_DETAIL_ROWS
            return (
              <React.Fragment key={idx}>
              <tr
                className={cn(
                  'border-b border-border/60 last:border-b-0',
                  info.kind === 'subtotal' ? 'bg-muted/50 font-medium' : '',
                  info.kind === 'total' ? 'border-t-2 border-t-border bg-muted font-semibold' : '',
                )}
                data-row-kind={info.kind}
                data-testid="reports-result-row"
              >
                {headers.map(({ key, column, detailField }, columnIndex) => {
                  if (detailField !== undefined) return <td key={key} className="px-3 py-2" />
                  const numeric = column ? NUMERIC_FORMAT_KINDS.has(column.kind) : false
                  const tone = cellTone(formatByColumn.get(key), row[key])
                  const lead = columnIndex === 0 && rowLabel
                  return (
                    <td
                      key={key}
                      className={cn('px-3 py-2 align-top', numeric ? 'text-right tabular-nums' : '', tone ? TONE_CELL_CLASSES[tone] : '')}
                      data-tone={tone ?? undefined}
                    >
                      {lead ? (
                        <span className="inline-flex items-center gap-1">
                          {groupId ? (
                            <button
                              type="button"
                              className="rounded-sm p-0.5 hover:bg-muted"
                              onClick={() => toggleGroup(groupId)}
                              aria-expanded={!isCollapsed}
                              aria-label={isCollapsed
                                ? t('reports.authoring.result.expandGroup', 'Expand group')
                                : t('reports.authoring.result.collapseGroup', 'Collapse group')}
                              data-testid="reports-result-group-toggle"
                            >
                              {isCollapsed ? <ChevronRight className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
                            </button>
                          ) : null}
                          <span className="text-xs uppercase text-muted-foreground">{rowLabel}</span>
                          {info.kind === 'subtotal' ? <span>{format(row[key], key, row)}</span> : null}
                        </span>
                      ) : (
                        renderCell(row, key)
                      )}
                    </td>
                  )
                })}
              </tr>
              {detailRows.map((detail, detailIdx) => (
                <tr
                  key={`${idx}-d${detailIdx}`}
                  className="border-b border-border/40 text-muted-foreground last:border-b-0"
                  data-row-kind="record"
                  data-testid="reports-result-detail-row"
                >
                  {headers.map(({ key, column, detailField }, columnIndex) => {
                    if (detailField === undefined) return <td key={key} className="px-3 py-1.5" />
                    const numeric = column ? NUMERIC_FORMAT_KINDS.has(column.kind) : false
                    return (
                      <td
                        key={key}
                        className={cn('px-3 py-1.5 align-top', numeric ? 'text-right tabular-nums' : '', columnIndex === firstDetailIndex ? 'pl-8' : '')}
                      >
                        {renderDetailCell(detail, detailField)}
                      </td>
                    )
                  })}
                </tr>
              ))}
              </React.Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
