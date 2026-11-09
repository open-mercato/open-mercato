"use client"

import * as React from 'react'
import { ArrowDown, ArrowUp, Banknote, Receipt, ShoppingCart, Sparkles, Users } from 'lucide-react'
import { format } from 'date-fns/format'
import type { DashboardDateRangeCompare, DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { cn } from '@open-mercato/shared/lib/utils'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  DateRangeSelect,
  resolveDateRange,
  type DateRangePreset,
} from '@open-mercato/ui/backend/date-range'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { DEFAULT_SETTINGS, hydrateSettings, type AiInsightsSettings } from './config'
import { formatCurrency, formatCurrencyCompact, formatCurrencyWithDecimals } from '../../../lib/formatters'
import type { InsightMetric, InsightsResult } from '../../../lib/insights'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { InsightFindings } from './InsightFindings'

const logger = createLogger('dashboards').child({ component: 'ai-insights-widget' })

type ActiveRange = {
  from: string
  to: string
  compare: DashboardDateRangeCompare
}

const FALLBACK_PRESET: DateRangePreset = 'last_30_days'

const METRIC_FALLBACKS: Record<InsightMetric['key'], string> = {
  revenue: 'Revenue',
  orders: 'Orders',
  aov: 'Average order value',
  new_customers: 'New customers',
}


const METRIC_ICONS: Record<InsightMetric['key'], typeof Banknote> = {
  revenue: Banknote,
  orders: ShoppingCart,
  aov: Receipt,
  new_customers: Users,
}

function toIsoDate(date: Date): string {
  return format(date, 'yyyy-MM-dd')
}

function resolvePresetRange(preset: DateRangePreset): ActiveRange {
  const range = resolveDateRange(preset)
  return {
    from: toIsoDate(range.start),
    to: toIsoDate(range.end),
    compare: 'previous_period',
  }
}

function resolveActiveRange(
  settings: AiInsightsSettings,
  context: DashboardWidgetComponentProps<AiInsightsSettings>['context'],
): ActiveRange {
  if (settings.dateRangeMode === 'global' && context.dateRange) {
    return {
      from: context.dateRange.from,
      to: context.dateRange.to,
      compare: context.dateRange.compare,
    }
  }
  return resolvePresetRange((settings.dateRangePreset as DateRangePreset | null) ?? FALLBACK_PRESET)
}

function formatMetricValue(metric: InsightMetric, value: number, locale?: string): string {
  if (metric.key === 'revenue') return formatCurrency(value, { locale, currency: metric.currency })
  if (metric.key === 'aov') return formatCurrencyWithDecimals(value, { locale, currency: metric.currency })
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
}

// The hero strip trades precision for fit; the exact value lives in the title.
function formatMetricValueCompact(metric: InsightMetric, value: number, locale?: string): string {
  if (metric.key === 'revenue' || metric.key === 'aov') return formatCurrencyCompact(value, { locale, currency: metric.currency })
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

function formatRangeLabel(range: ActiveRange, locale?: string): string {
  const formatter = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  const from = new Date(`${range.from}T00:00:00.000Z`)
  const to = new Date(`${range.to}T00:00:00.000Z`)
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) return `${range.from} - ${range.to}`
  return formatter.formatRange(from, to)
}

async function fetchInsights(range: ActiveRange): Promise<InsightsResult> {
  const params = new URLSearchParams({
    from: range.from,
    to: range.to,
    compare: range.compare,
  })
  const call = await apiCall<InsightsResult>(`/api/dashboards/insights?${params.toString()}`, {
    method: 'GET',
  })
  if (!call.ok || !call.result) {
    throw new Error(`Failed to load insights (${call.status})`)
  }
  return call.result
}

function LoadingSkeleton({ label }: { label: string }) {
  return (
    <div className="space-y-3" role="status" aria-label={label}>
      {[0, 1, 2].map((idx) => (
        <div key={idx} className="rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="h-3 w-24 animate-pulse rounded bg-muted" />
          <div className="mt-2 h-5 w-32 animate-pulse rounded bg-muted" />
        </div>
      ))}
    </div>
  )
}

const AiInsightsWidgetClient: React.FC<DashboardWidgetComponentProps<AiInsightsSettings>> = ({
  mode,
  settings = DEFAULT_SETTINGS,
  context,
  onSettingsChange,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const locale = useLocale()
  const hydrated = React.useMemo(() => hydrateSettings(settings), [settings])
  const activeRange = React.useMemo(() => resolveActiveRange(hydrated, context), [hydrated, context])
  const [data, setData] = React.useState<InsightsResult | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const showPresetControl = hydrated.dateRangeMode === 'custom' || !context.dateRange
  const selectedPreset = (hydrated.dateRangePreset as DateRangePreset | null) ?? FALLBACK_PRESET

  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      setData(await fetchInsights(activeRange))
    } catch (err) {
      logger.error('Failed to load AI insights', { err })
      setError(t('dashboards.widgets.aiInsights.error.load', 'Failed to load insights'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [activeRange, onRefreshStateChange, t])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  if (mode === 'settings') {
    return (
      <div className="space-y-4 text-sm">
        <div className="space-y-1.5">
          <label htmlFor="ai-insights-date-range-mode" className="text-xs font-semibold uppercase text-muted-foreground">
            {t('dashboards.widgets.aiInsights.settings.dateRangeMode', 'Date range source')}
          </label>
          <Select
            value={hydrated.dateRangeMode}
            onValueChange={(dateRangeMode) => onSettingsChange({
              ...hydrated,
              dateRangeMode: dateRangeMode as 'global' | 'custom',
            })}
          >
            <SelectTrigger id="ai-insights-date-range-mode" size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="global">{t('dashboards.widgets.aiInsights.settings.global', 'Dashboard range')}</SelectItem>
              <SelectItem value="custom">{t('dashboards.widgets.aiInsights.settings.custom', 'Custom range')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {showPresetControl ? (
          <DateRangeSelect
            id="ai-insights-date-range"
            label={t('dashboards.widgets.aiInsights.settings.dateRangePreset', 'Date range')}
            value={selectedPreset}
            onChange={(dateRangePreset) => onSettingsChange({ ...hydrated, dateRangePreset })}
          />
        ) : null}
      </div>
    )
  }

  if (loading) {
    return <LoadingSkeleton label={t('dashboards.widgets.aiInsights.loading', 'Loading insights')} />
  }

  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={(
          <Button type="button" size="sm" variant="outline" onClick={() => refresh().catch(() => {})}>
            {t('dashboards.widgets.aiInsights.retry', 'Retry')}
          </Button>
        )}
      />
    )
  }

  if (!data || data.metrics.length === 0) {
    return (
      <EmptyState variant="subtle" size="sm" illustration={<EmptyStateIllustration kind="mercato-search" className="size-24" />} title={t('dashboards.widgets.aiInsights.empty', 'No insights are available for this range.')} />
    )
  }

  const findings = data.findings ?? []
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' })
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {data.metrics.map((metric) => {
          const MetricIcon = METRIC_ICONS[metric.key] ?? Sparkles
          const label = t(metric.label, METRIC_FALLBACKS[metric.key])
          const exactValue = formatMetricValue(metric, metric.value, locale)
          const valueTitle = metric.previousValue !== null
            ? `${exactValue}, ${t('dashboards.widgets.aiInsights.previousValue', 'Previous: {value}', {
                value: formatMetricValue(metric, metric.previousValue, locale),
              })}`
            : exactValue
          const direction = metric.deltaPct === null ? null : metric.deltaPct > 0 ? 'up' : metric.deltaPct < 0 ? 'down' : 'flat'
          return (
            <div key={metric.key} className="flex min-w-0 flex-col gap-4 rounded-xl bg-muted/40 p-4">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-card text-muted-foreground" aria-hidden="true">
                  <MetricIcon className="size-4" />
                </span>
                <p className="min-w-0 truncate text-base leading-tight text-muted-foreground" title={label}>{label}</p>
              </div>
              <div className="space-y-2">
                <p className="truncate text-3xl tabular-nums tracking-tight text-foreground" title={valueTitle}>
                  {formatMetricValueCompact(metric, metric.value, locale)}
                </p>
                <p className="flex min-h-5 flex-wrap items-center gap-x-1 text-sm text-muted-foreground">
                  {direction ? (
                    <>
                      <span className={cn('inline-flex items-center gap-0.5 tabular-nums', direction === 'up' ? 'text-status-success-text' : direction === 'down' ? 'text-status-error-text' : 'text-foreground')}>
                        {direction === 'up' ? <ArrowUp className="size-3.5" aria-hidden="true" /> : direction === 'down' ? <ArrowDown className="size-3.5" aria-hidden="true" /> : null}
                        {percent.format(metric.deltaPct ?? 0)}
                      </span>
                      {t('dashboards.analytics.comparison.vsPreviousPeriod', 'vs previous period')}
                    </>
                  ) : null}
                </p>
              </div>
            </div>
          )
        })}
      </div>

      {findings.length > 0 ? (
        <div className="space-y-3">
          <h3 className="text-base text-foreground">{t('dashboards.widgets.aiInsights.findings.title', 'What changed')}</h3>
          <InsightFindings
            findings={findings}
            metricLabel={(key) => {
              const metric = data.metrics.find((entry) => entry.key === key)
              return metric ? t(metric.label, METRIC_FALLBACKS[key]) : METRIC_FALLBACKS[key]
            }}
            rangeLabel={formatRangeLabel(activeRange, locale)}
          />
        </div>
      ) : null}

      {data.digest ? (
        <div className="space-y-3 rounded-xl bg-brand-violet-soft p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="size-4 text-chart-violet" aria-hidden="true" />
            <h3 className="text-base text-foreground">{t('dashboards.widgets.aiInsights.aiLabel', 'AI-generated')}</h3>
            <Tag variant="brand">{t('dashboards.widgets.aiInsights.findings.provenance.generated', 'Numbers checked against data')}</Tag>
          </div>
          <ul className="space-y-1.5 text-sm text-foreground">
            {data.digest.bullets.map((bullet, idx) => (
              <li key={`${idx}-${bullet}`}>{bullet}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {!data.aiAvailable && context.editing ? (
        <p className="text-sm text-muted-foreground">
          {t('dashboards.widgets.aiInsights.noProvider', 'Connect an AI provider to show a generated digest.')}
        </p>
      ) : null}
    </div>
  )
}

export default AiInsightsWidgetClient
