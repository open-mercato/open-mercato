"use client"

import * as React from 'react'
import { Banknote, Receipt, ShoppingCart, Sparkles, Users } from 'lucide-react'
import { format } from 'date-fns/format'
import type { DashboardDateRangeCompare, DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { DeltaBadge } from '@open-mercato/ui/backend/charts'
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

// One brand accent for every metric badge; the icon shape carries identity.
const METRIC_ACCENT = 'var(--chart-1)'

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

function formatMetricValue(metric: InsightMetric, value: number): string {
  if (metric.key === 'revenue') return formatCurrency(value)
  if (metric.key === 'aov') return formatCurrencyWithDecimals(value)
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value)
}

// The hero strip trades precision for fit; the exact value lives in the title.
function formatMetricValueCompact(metric: InsightMetric, value: number): string {
  if (metric.key === 'revenue' || metric.key === 'aov') return formatCurrencyCompact(value)
  return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

function deltaDirection(deltaPct: number): 'up' | 'down' | 'unchanged' {
  if (deltaPct > 0) return 'up'
  if (deltaPct < 0) return 'down'
  return 'unchanged'
}

function formatGeneratedAt(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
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
      <EmptyState variant="subtle" size="sm" icon={<Sparkles className="size-5" aria-hidden="true" />} title={t('dashboards.widgets.aiInsights.empty', 'No insights are available for this range.')} />
    )
  }

  return (
    <div className="space-y-4">
      <div className="relative overflow-hidden rounded-xl">
        <div className="absolute inset-0 bg-gradient-to-br from-brand-lime/50 via-brand-lime/15 to-brand-violet/50" aria-hidden="true" />
        <div className="relative p-3">
          <span className="absolute right-3 top-1/2 -translate-y-1/2" title={t('dashboards.widgets.aiInsights.aiLabel', 'AI-generated')}>
            <Sparkles className="size-5 text-brand-violet" aria-hidden="true" />
            <span className="sr-only">{t('dashboards.widgets.aiInsights.aiLabel', 'AI-generated')}</span>
          </span>
          <div className="grid grid-cols-2 gap-3 pr-9 sm:grid-cols-4">
            {data.metrics.map((metric) => {
              const MetricIcon = METRIC_ICONS[metric.key] ?? Sparkles
              const exactValue = formatMetricValue(metric, metric.value)
              const valueTitle = metric.previousValue !== null
                ? `${exactValue}, ${t('dashboards.widgets.aiInsights.previousValue', 'Previous: {value}', {
                    value: formatMetricValue(metric, metric.previousValue),
                  })}`
                : exactValue
              return (
                <div key={metric.key} className="flex min-w-0 flex-col rounded-lg bg-card p-4 shadow-sm">
                  <span
                    className="flex size-9 items-center justify-center rounded-full"
                    style={{ backgroundColor: `color-mix(in oklab, ${METRIC_ACCENT} 18%, transparent)`, color: METRIC_ACCENT }}
                    aria-hidden="true"
                  >
                    <MetricIcon className="size-4" />
                  </span>
                  <p className="mt-3 text-sm font-medium leading-snug text-foreground" title={t(metric.label, METRIC_FALLBACKS[metric.key])}>
                    {t(metric.label, METRIC_FALLBACKS[metric.key])}
                  </p>
                  <div className="mt-auto flex items-end justify-between gap-2 pt-6">
                    <p className="min-w-0 truncate text-3xl font-semibold tracking-tight tabular-nums text-foreground" title={valueTitle}>
                      {formatMetricValueCompact(metric, metric.value)}
                    </p>
                    {metric.deltaPct !== null ? (
                      <DeltaBadge
                        direction={deltaDirection(metric.deltaPct)}
                        value={metric.deltaPct * 100}
                        title={t('dashboards.widgets.aiInsights.deltaTitle', 'Compared with the selected window')}
                      />
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {data.digest ? (
        <div className="space-y-2">
          <div>
            <p className="text-overline font-semibold uppercase tracking-widest text-muted-foreground">
              {t('dashboards.widgets.aiInsights.aiLabel', 'AI-generated')}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('dashboards.widgets.aiInsights.generatedAt', 'Generated {date}', {
                date: formatGeneratedAt(data.digest.generatedAt),
              })}
            </p>
          </div>
          <ul className="space-y-1 text-sm text-foreground">
            {data.digest.bullets.map((bullet, idx) => (
              <li key={`${idx}-${bullet}`} className="flex gap-2">
                <span className="mt-2 h-1.5 w-1.5 flex-none rounded-full bg-brand-violet" aria-hidden="true" />
                <span>{bullet}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!data.aiAvailable && context.editing ? (
        <p className="text-xs text-muted-foreground">
          {t('dashboards.widgets.aiInsights.noProvider', 'Connect an AI provider to show a generated digest.')}
        </p>
      ) : null}
    </div>
  )
}

export default AiInsightsWidgetClient
