"use client"

import * as React from 'react'
import type { DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { useWidgetData } from '@open-mercato/ui/backend/dashboard/widgetData'
import { BarChart3, CheckCircle2, CircleDot, Clock, Filter, HelpCircle, Minus, Target, TrendingDown, TrendingUp, Trophy, XCircle, type LucideIcon } from 'lucide-react'
import { TileHeader } from '@open-mercato/ui/backend/charts'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { CustomMetricSettings } from '../custom-metric/config'
import { buildRequest, findField, normalizeSettings, useCustomMetricCatalog } from '../custom-metric/lib'
import type { WidgetDataResponse } from '../../../services/widgetDataService'
import type { DateGranularity } from '../../../lib/aggregations'
import { formatGroupValueLabel } from '../../../lib/groupValueLabel'
import { formatCurrency, formatCurrencyWithDecimals } from '../../../lib/formatters'

type GroupRow = { key: string; label: string; value: number }

type BlockState = {
  rows: GroupRow[]
  value: number | null
  loading: boolean
  error: string | null
  ready: boolean
  /** Formats a measured value: money aggregates carry the response currency, counts stay plain numbers. */
  format: (value: number) => string
}

function formatNumber(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)
}

function formatPercent(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: value < 0.1 ? 1 : 0 }).format(value)
}

function formatDateGroup(value: unknown, granularity: DateGranularity | null, locale?: string): string {
  const date = typeof value === 'string' || value instanceof Date ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return String(value ?? '')
  const options: Intl.DateTimeFormatOptions = granularity === 'year'
    ? { year: 'numeric' }
    : granularity === 'month' || granularity === 'quarter'
      ? { month: 'short', year: 'numeric' }
      : { day: 'numeric', month: 'short' }
  return new Intl.DateTimeFormat(locale, options).format(date)
}

/** Raw status keys (snake_case, no resolved label) read as words; resolved labels pass through untouched. */
function resolveGroupLabel(groupLabel: unknown, groupKey: unknown, t: (key: string, fallback: string) => string, fallback: string): string {
  if (typeof groupLabel === 'string' && groupLabel.trim() && groupLabel !== groupKey) return groupLabel
  return formatGroupValueLabel(groupKey, t, fallback)
}

type StatusTone = 'success' | 'info' | 'warning' | 'error' | 'neutral'

const STATUS_TONE_RULES: ReadonlyArray<[RegExp, StatusTone]> = [
  [/cancel|refund|fail|reject|lost|overdue|unpaid|error|block/, 'error'],
  [/pending|await|wait|hold|partial|draft|open|new|backorder/, 'warning'],
  [/progress|process|fulfil|ship|transit|confirm|active|qualif|negot|propos/, 'info'],
  [/deliver|complet|done|paid|won|closed|success|fulfilled$/, 'success'],
]

/** Maps a raw status key onto a semantic tone so statuses read consistently across entities without a per-dictionary mapping. */
function statusTone(key: string): StatusTone {
  const normalized = key.toLowerCase()
  if (!normalized) return 'neutral'
  if (/^(delivered|completed|done|paid|won|closed_won|fulfilled|success)$/.test(normalized)) return 'success'
  for (const [pattern, tone] of STATUS_TONE_RULES) if (pattern.test(normalized)) return tone
  return 'neutral'
}

const TONE_DOT: Record<StatusTone, string> = {
  success: 'bg-status-success-icon',
  info: 'bg-status-info-icon',
  warning: 'bg-status-warning-icon',
  error: 'bg-status-error-icon',
  neutral: 'bg-muted-foreground/40',
}

const TONE_BADGE: Record<StatusTone, string> = {
  success: 'bg-status-success-bg text-status-success-icon',
  info: 'bg-status-info-bg text-status-info-icon',
  warning: 'bg-status-warning-bg text-status-warning-icon',
  error: 'bg-status-error-bg text-status-error-icon',
  neutral: 'bg-muted text-muted-foreground',
}

const TONE_ICON: Record<StatusTone, LucideIcon> = {
  success: CheckCircle2,
  info: CircleDot,
  warning: Clock,
  error: XCircle,
  neutral: HelpCircle,
}

/** Loads a block's data through the custom metric request builder, so scope, features and the dashboard date range apply as for that widget. */
export function useQueryBlockData(settings: CustomMetricSettings, context: DashboardWidgetRenderContext, refreshToken: number): BlockState {
  const t = useT()
  const locale = useLocale()
  const { catalog, loading: catalogLoading, error: catalogError } = useCustomMetricCatalog()
  const fetchWidgetData = useWidgetData()
  const normalized = React.useMemo(() => normalizeSettings(settings, catalog), [catalog, settings])
  const entity = React.useMemo(() => catalog.find((item) => item.entityType === normalized.entityType) ?? null, [catalog, normalized.entityType])
  const request = React.useMemo(() => buildRequest(normalized, entity, context), [context, entity, normalized])
  const groupField = findField(entity, normalized.groupByField)
  const [data, setData] = React.useState<WidgetDataResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const loadError = t('dashboards.widgets.customMetric.errors.loadCatalog')

  React.useEffect(() => {
    if (!request) return
    let cancelled = false
    setLoading(true)
    setError(null)
    fetchWidgetData<WidgetDataResponse>(request)
      .then((response) => { if (!cancelled) setData(response) })
      .catch(() => { if (!cancelled) setError(loadError) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [fetchWidgetData, loadError, refreshToken, request])

  const unknownLabel = t('dashboards.analytics.labels.unknown')
  const rows = React.useMemo<GroupRow[]>(() => (data?.data ?? []).map((item) => ({
    key: String(item.groupKey ?? ''),
    label: groupField?.kind === 'timestamp'
      ? formatDateGroup(item.groupKey, normalized.granularity, locale)
      : resolveGroupLabel(item.groupLabel, item.groupKey, t, unknownLabel),
    value: item.value ?? 0,
  })), [data, groupField?.kind, locale, normalized.granularity, t, unknownLabel])

  const currency = normalized.aggregate !== 'count' ? data?.metadata?.currency ?? null : null
  const format = React.useCallback((value: number) => {
    if (!currency) return formatNumber(value, locale)
    return normalized.aggregate === 'avg'
      ? formatCurrencyWithDecimals(value, { currency, locale })
      : formatCurrency(value, { currency, locale })
  }, [currency, locale, normalized.aggregate])

  return {
    format,
    rows,
    value: data?.value ?? null,
    loading: loading || catalogLoading,
    error: catalogError ? loadError : error,
    ready: !!request,
  }
}

type BlockFrameProps = {
  title: string
  icon: React.ReactNode
  state: BlockState
  children: React.ReactNode
  /** Blocks whose content labels itself (status tiles) keep the title for assistive tech only. */
  hideTitle?: boolean
}

function BlockFrame({ title, icon, state, children, hideTitle = false }: BlockFrameProps) {
  const t = useT()
  return (
    <div className="space-y-4">
      {hideTitle ? <h3 className="sr-only">{title}</h3> : <TileHeader title={title} icon={icon} />}
      {state.error ? (
        <p className="text-sm text-status-error-text">{state.error}</p>
      ) : state.loading && state.rows.length === 0 && state.value === null ? (
        <div className="flex min-h-16 items-center"><Spinner className="size-4" /></div>
      ) : !state.ready || (state.rows.length === 0 && state.value === null) ? (
        <p className="text-base text-muted-foreground">{t('dashboards.widgets.blocks.noData')}</p>
      ) : children}
    </div>
  )
}

type QueryBlockProps = {
  title: string
  settings: CustomMetricSettings
  context: DashboardWidgetRenderContext
  refreshToken: number
}

export function FunnelBlock({ title, settings, context, refreshToken }: QueryBlockProps) {
  const t = useT()
  const locale = useLocale()
  const state = useQueryBlockData(settings, context, refreshToken)
  const stages = React.useMemo(() => [...state.rows].sort((left, right) => right.value - left.value), [state.rows])
  const first = stages[0]?.value ?? 0
  const last = stages[stages.length - 1]?.value ?? 0
  return (
    <BlockFrame title={title} icon={<Filter />} state={state}>
      <div className="flex items-end gap-2">
        {stages.map((stage, index) => {
          const previous = index > 0 ? stages[index - 1].value : null
          const conversion = previous && previous > 0 ? stage.value / previous : null
          const height = first > 0 ? Math.max(8, Math.round((stage.value / first) * 100)) : 8
          return (
            <div key={stage.key || index} className="flex min-w-0 flex-1 flex-col gap-1">
              {conversion !== null ? (
                <span className="text-xs tabular-nums text-muted-foreground">{formatPercent(conversion, locale)}</span>
              ) : <span className="text-xs" aria-hidden="true">{' '}</span>}
              <div className="flex h-24 items-end">
                <div className={cn('w-full rounded-md', index === 0 ? 'bg-chart-1' : 'bg-chart-1/60')} style={{ height: `${height}%` }} />
              </div>
              <span className="truncate text-xs text-foreground" title={stage.label}>{stage.label}</span>
              <span className="text-sm tabular-nums text-foreground">{state.format(stage.value)}</span>
            </div>
          )
        })}
      </div>
      {stages.length > 1 && first > 0 ? (
        <p className="text-sm text-muted-foreground">{t('dashboards.widgets.blocks.funnel.endToEnd', { rate: formatPercent(last / first, locale) })}</p>
      ) : null}
    </BlockFrame>
  )
}

type Pace = 'ahead' | 'onTrack' | 'behind' | 'reached' | 'missed'

const PACE_VARIANT: Record<Pace, StatusBadgeVariant> = {
  ahead: 'success',
  onTrack: 'info',
  behind: 'warning',
  reached: 'success',
  missed: 'error',
}

const PACE_ICON: Record<Pace, LucideIcon> = {
  ahead: TrendingUp,
  onTrack: Minus,
  behind: TrendingDown,
  reached: CheckCircle2,
  missed: XCircle,
}

function resolvePace(value: number, target: number, range: DashboardWidgetRenderContext['dateRange'], now: Date): Pace {
  if (!range) return value >= target ? 'reached' : 'behind'
  const start = new Date(range.from).getTime()
  const DAY_MS = 86_400_000
  const rawEnd = new Date(range.to).getTime()
  const end = /^\d{4}-\d{2}-\d{2}$/.test(range.to) ? rawEnd + DAY_MS : rawEnd
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return value >= target ? 'reached' : 'behind'
  if (now.getTime() >= end) return value >= target ? 'reached' : 'missed'
  const elapsed = Math.min(1, Math.max(0, (now.getTime() - start) / (end - start)))
  if (elapsed <= 0) return 'onTrack'
  const expected = target * elapsed
  const ratio = expected > 0 ? value / expected : 1
  if (ratio >= 1.05) return 'ahead'
  if (ratio >= 0.95) return 'onTrack'
  return 'behind'
}

export function TargetBlock({ title, settings, context, refreshToken, target }: QueryBlockProps & { target: number }) {
  const t = useT()
  const locale = useLocale()
  const state = useQueryBlockData(settings, context, refreshToken)
  const value = state.value ?? 0
  const ratio = target > 0 ? value / target : 0
  const pace = resolvePace(value, target, context.dateRange, new Date())
  return (
    <BlockFrame title={title} icon={<Target />} state={state}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-3xl tabular-nums tracking-tight text-foreground">{state.format(value)}</span>
        <span className="text-base tabular-nums text-muted-foreground">{t('dashboards.widgets.blocks.target.ofTarget', { target: state.format(target) })}</span>
      </div>
      <Progress value={Math.min(100, Math.round(ratio * 100))} size="sm" tone={pace === 'behind' ? 'warning' : pace === 'missed' ? 'destructive' : pace === 'onTrack' ? 'accent' : 'success'} />
      <div className="flex items-center justify-between gap-3">
        <StatusBadge variant={PACE_VARIANT[pace]}>
          <span className="inline-flex items-center gap-1">
            {React.createElement(PACE_ICON[pace], { className: 'size-3', 'aria-hidden': true })}
            {t(`dashboards.widgets.blocks.target.pace.${pace}`)}
          </span>
        </StatusBadge>
        <span className="text-2xl tabular-nums tracking-tight text-foreground">{formatPercent(ratio, locale)}</span>
      </div>
    </BlockFrame>
  )
}

const LEADER_SEGMENTS = 5

function isKnownRow(row: GroupRow, unknownLabel: string): boolean {
  return row.key !== '' && row.label !== unknownLabel
}

export function LeaderBlock({ title, settings, context, refreshToken }: QueryBlockProps) {
  const t = useT()
  const locale = useLocale()
  const state = useQueryBlockData(settings, context, refreshToken)
  const unknownLabel = t('dashboards.analytics.labels.unknown')
  const sorted = React.useMemo(
    () => [...state.rows].filter((row) => isKnownRow(row, unknownLabel)).sort((left, right) => right.value - left.value),
    [state.rows, unknownLabel],
  )
  const total = state.rows.reduce((sum, row) => sum + row.value, 0)
  const leader = sorted[0]
  const segments = sorted.slice(0, LEADER_SEGMENTS)
  const restValue = Math.max(0, total - segments.reduce((sum, row) => sum + row.value, 0))
  return (
    <BlockFrame title={title} icon={<Trophy />} state={state}>
      {leader ? (
        <div className="flex flex-col gap-5">
          <div className="space-y-1">
            <p className="truncate text-3xl tracking-tight text-foreground" title={leader.label}>{leader.label}</p>
            <p className="text-base text-muted-foreground">
              {total > 0 ? t('dashboards.widgets.blocks.leader.share', { share: formatPercent(leader.value / total, locale), value: state.format(leader.value) }) : state.format(leader.value)}
            </p>
          </div>
          {total > 0 ? (
            <div className="space-y-3">
              <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                {segments.map((row, index) => (
                  <span key={row.key || index} className={cn('h-full', index === 0 ? 'bg-chart-1' : 'bg-chart-1/40')} style={{ width: `${(row.value / total) * 100}%` }} />
                ))}
                {restValue > 0 ? <span className="h-full bg-muted-foreground/20" style={{ width: `${(restValue / total) * 100}%` }} /> : null}
              </div>
              <ul className="space-y-1.5">
                {segments.slice(0, 3).map((row, index) => (
                  <li key={row.key || index} className="flex items-center gap-3 text-sm">
                    <span className={cn('w-4 shrink-0 text-xs tabular-nums', index === 0 ? 'text-chart-1' : 'text-muted-foreground')} aria-hidden="true">{index + 1}</span>
                    <span className="min-w-0 flex-1 truncate text-foreground" title={row.label}>{row.label}</span>
                    <span className="tabular-nums text-muted-foreground">{formatPercent(row.value / total, locale)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </BlockFrame>
  )
}

export function BreakdownBlock({ title, settings, context, refreshToken }: QueryBlockProps) {
  const locale = useLocale()
  const state = useQueryBlockData(settings, context, refreshToken)
  const sorted = React.useMemo(() => [...state.rows].sort((left, right) => right.value - left.value), [state.rows])
  const total = sorted.reduce((sum, row) => sum + row.value, 0)
  const max = sorted[0]?.value ?? 0
  return (
    <BlockFrame title={title} icon={<BarChart3 />} state={state}>
      <ul className="space-y-2">
        {sorted.map((row, index) => (
          <li key={row.key || index} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
            <span className="truncate text-base text-foreground" title={row.label}>{row.label}</span>
            <span className="text-base tabular-nums text-foreground">
              {state.format(row.value)}
              {total > 0 ? <span className="ml-2 text-xs text-muted-foreground">{formatPercent(row.value / total, locale)}</span> : null}
            </span>
            <div className="col-span-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-chart-1" style={{ width: `${max > 0 ? Math.max(2, Math.round((row.value / max) * 100)) : 0}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </BlockFrame>
  )
}

export function StatusStripBlock({ title, settings, context, refreshToken }: QueryBlockProps) {
  const locale = useLocale()
  const state = useQueryBlockData(settings, context, refreshToken)
  const rows = React.useMemo(() => [...state.rows].sort((left, right) => right.value - left.value), [state.rows])
  const total = rows.reduce((sum, row) => sum + row.value, 0)
  return (
    <BlockFrame title={title} icon={<CircleDot />} state={state} hideTitle>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        {rows.map((row, index) => {
          const tone = statusTone(row.key)
          const Icon = TONE_ICON[tone]
          return (
            <li key={row.key || index} className="flex min-w-0 items-start gap-3 rounded-xl bg-muted/40 p-4">
              <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', TONE_BADGE[tone])}>
                <Icon className="size-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 space-y-0.5">
                <span className="block truncate text-sm text-muted-foreground" title={row.label}>{row.label}</span>
                <span className="flex items-baseline gap-2">
                  <span className="text-2xl tabular-nums tracking-tight text-foreground">{state.format(row.value)}</span>
                  {total > 0 ? <span className="text-sm tabular-nums text-muted-foreground">{formatPercent(row.value / total, locale)}</span> : null}
                </span>
              </span>
            </li>
          )
        })}
      </ul>
    </BlockFrame>
  )
}
