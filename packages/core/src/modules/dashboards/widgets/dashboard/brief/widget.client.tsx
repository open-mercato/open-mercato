"use client"

import * as React from 'react'
import Link from 'next/link'
import { format } from 'date-fns/format'
import { AlertTriangle, ArrowDown, ArrowDownRight, ArrowRight, ArrowUp, ArrowUpRight, CircleAlert, CircleDollarSign, Info, Receipt, ShoppingCart, TrendingDown, TrendingUp, UserPlus, type LucideIcon } from 'lucide-react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { cn } from '@open-mercato/shared/lib/utils'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useWidgetData } from '@open-mercato/ui/backend/dashboard/widgetData'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { resolveDateRange } from '@open-mercato/ui/backend/date-range'
import { Sparkline, type KpiSignal } from '@open-mercato/ui/backend/charts'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import type { InsightFinding, InsightMetric, InsightMetricSignal, InsightsResult } from '../../../lib/insights'
import type { AttentionResult } from '../../../lib/attention'
import { formatShortDate, formatCurrency, formatCurrencyWithDecimals } from '../../../lib/formatters'
import { buildKpiSeriesRequest, type KpiKey } from '../../../lib/kpiRequests'
import { resolveKpiSignal } from '../../../lib/kpiSignal'
import type { WidgetDataRequest, WidgetDataResponse } from '../../../services/widgetDataService'
import { FINDING_RECORDS_HREF, describeFinding } from '../ai-insights/InsightFindings'
import { MetricDetailDialog, describeSeriesPeriod, type MetricDetail } from './MetricDetailDialog'
import { AiOrb } from '@open-mercato/ui/backend/dashboard/v2/AiOrb'
import { AI_PROMPT_FOCUS_CLASS } from '@open-mercato/ui/backend/dashboard/v2/EmptyViewCreator'
import { ASK_STARTER_ICONS, ASK_STARTER_KEYS, useRotatingPlaceholder } from './useRotatingPlaceholder'
import { AskSession, ASK_SUBMIT_BUTTON_CLASS } from './AskSession'

const logger = createLogger('dashboards').child({ component: 'brief-widget' })

type BriefData = {
  insights: InsightsResult | null
  attention: AttentionResult | null
  generatedAt: Date
}

type BriefRange = { from: string; to: string; compare: 'previous_period' | 'previous_year' | 'none' }

type SeriesEntry = { request: WidgetDataRequest; response: WidgetDataResponse }

type ResolvedSeries = { values: number[]; signal?: KpiSignal; request: WidgetDataRequest }

type SignalBadge = { variant: StatusBadgeVariant; label: string; Icon: LucideIcon }

const METRIC_FALLBACKS: Record<KpiKey, string> = {
  revenue: 'Revenue',
  orders: 'Orders',
  aov: 'Average order value',
  new_customers: 'New customers',
}

const METRIC_ICON: Record<KpiKey, LucideIcon> = {
  revenue: CircleDollarSign,
  orders: ShoppingCart,
  aov: Receipt,
  new_customers: UserPlus,
}

const SEVERITY_ICON: Record<'high' | 'medium' | 'low', { Icon: LucideIcon; className: string }> = {
  high: { Icon: AlertTriangle, className: 'text-status-error-icon' },
  medium: { Icon: CircleAlert, className: 'text-status-warning-icon' },
  low: { Icon: Info, className: 'text-status-info-icon' },
}

const TILE_BUTTON_CLASS = 'block h-auto w-full whitespace-normal rounded-2xl bg-card p-5 text-left font-normal shadow-xs hover:bg-card hover:shadow-sm'

function resolveRange(context: DashboardWidgetComponentProps<Record<string, never>>['context']): BriefRange {
  if (context.dateRange) {
    return { from: context.dateRange.from, to: context.dateRange.to, compare: context.dateRange.compare }
  }
  const range = resolveDateRange('last_30_days')
  return { from: format(range.start, 'yyyy-MM-dd'), to: format(range.end, 'yyyy-MM-dd'), compare: 'previous_period' }
}

function formatRange(range: BriefRange, locale?: string): string {
  const formatter = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
  const from = new Date(`${range.from}T00:00:00.000Z`)
  const to = new Date(`${range.to}T00:00:00.000Z`)
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) return `${range.from} - ${range.to}`
  return formatter.formatRange(from, to)
}

function formatMetricValue(key: KpiKey, value: number, locale?: string, currency?: string | null): string {
  if (key === 'revenue') return formatCurrency(value, { locale, currency })
  if (key === 'aov') return formatCurrencyWithDecimals(value, { locale, currency })
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
}

function firstName(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return trimmed.split(/\s+/)[0] ?? null
}

/** Renders a translated sentence with its `{accent}` placeholder replaced by an emphasised span. */
function AccentSentence({ template, accent }: { template: string; accent: string }) {
  const [before, after] = template.split('{accent}')
  if (after === undefined) return <>{template}</>
  return <>{before}<span className="text-chart-violet">{accent}</span>{after}</>
}

/** Attention labels end with ": {count}"; the brief shows the count as its own number, so the sentence drops it. */
function stripTrailingCount(label: string): string {
  return label.replace(/\s*[:—–-]\s*[\d\s., ]+$/, '')
}

function greetingKey(now: Date): 'morning' | 'afternoon' | 'evening' {
  const hour = now.getHours()
  if (hour < 12) return 'morning'
  if (hour < 18) return 'afternoon'
  return 'evening'
}

/** Signal badge with an icon instead of a dot: trend arrows for shifts, diagonal arrows for spikes, a dash for routine. */
function signalBadge(signal: InsightMetricSignal | null | undefined, t: ReturnType<typeof useT>): SignalBadge | null {
  if (!signal || signal.status === 'routine') return null
  const up = signal.direction === 'up'
  if (signal.status === 'shift') {
    return up
      ? { variant: 'success', label: t('dashboards.analytics.signal.shiftUp', 'Sustained rise'), Icon: TrendingUp }
      : { variant: 'warning', label: t('dashboards.analytics.signal.shiftDown', 'Sustained drop'), Icon: TrendingDown }
  }
  return up
    ? { variant: 'success', label: t('dashboards.analytics.signal.spikeUp', 'Unusual high'), Icon: ArrowUpRight }
    : { variant: 'error', label: t('dashboards.analytics.signal.spikeDown', 'Unusual low'), Icon: ArrowDownRight }
}

async function loadBrief(range: BriefRange): Promise<BriefData> {
  const params = new URLSearchParams({ from: range.from, to: range.to, compare: range.compare })
  const [insightsCall, attentionCall] = await Promise.all([
    apiCall<InsightsResult>(`/api/dashboards/insights?${params.toString()}`),
    apiCall<AttentionResult>('/api/dashboards/attention'),
  ])
  if (!insightsCall.ok && !attentionCall.ok) {
    throw new Error(`[internal] Failed to load brief (${insightsCall.status}/${attentionCall.status})`)
  }
  return {
    insights: insightsCall.ok ? insightsCall.result ?? null : null,
    attention: attentionCall.ok ? attentionCall.result ?? null : null,
    generatedAt: new Date(),
  }
}

function Surface({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn('rounded-2xl bg-card p-5 shadow-xs', className)}>{children}</div>
}

function SurfaceHeader({ id, title, count, aside }: { id: string; title: string; count?: number; aside?: React.ReactNode }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <h3 id={id} className="text-base text-foreground">{title}</h3>
      {typeof count === 'number' ? (
        <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs tabular-nums text-foreground">{count}</span>
      ) : aside ?? null}
    </div>
  )
}

const BriefWidgetClient: React.FC<DashboardWidgetComponentProps<Record<string, never>>> = ({
  context,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const locale = useLocale()
  const fetchWidgetData = useWidgetData()
  const range = React.useMemo(() => resolveRange(context), [context])
  const [data, setData] = React.useState<BriefData | null>(null)
  const [series, setSeries] = React.useState<Partial<Record<KpiKey, SeriesEntry>>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [detailKey, setDetailKey] = React.useState<KpiKey | null>(null)
  const [askGoal, setAskGoal] = React.useState('')
  const [session, setSession] = React.useState<string | null>(null)
  const rotatingPlaceholder = useRotatingPlaceholder(askGoal.trim().length === 0)

  const refresh = React.useCallback(async () => {
    onRefreshStateChange?.(true)
    setLoading(true)
    setError(null)
    try {
      const [brief, seriesEntries] = await Promise.all([
        loadBrief(range),
        Promise.all((['revenue', 'orders', 'aov', 'new_customers'] as KpiKey[]).map(async (key) => {
          const request = buildKpiSeriesRequest(key, range)
          try {
            const response = await fetchWidgetData<WidgetDataResponse>(request)
            return [key, { request, response }] as const
          } catch (err) {
            logger.warn('Brief series unavailable', { err, key })
            return [key, null] as const
          }
        })),
      ])
      setData(brief)
      setSeries(Object.fromEntries(seriesEntries.filter((entry): entry is readonly [KpiKey, SeriesEntry] => entry[1] !== null)))
    } catch (err) {
      logger.error('Failed to load brief', { err })
      setError(t('dashboards.widgets.brief.error', 'Failed to prepare the brief'))
    } finally {
      setLoading(false)
      onRefreshStateChange?.(false)
    }
  }, [fetchWidgetData, onRefreshStateChange, range, t])

  React.useEffect(() => {
    refresh().catch(() => {})
  }, [refresh, refreshToken])

  const resolvedSeries = React.useMemo<Partial<Record<KpiKey, ResolvedSeries>>>(() => {
    const out: Partial<Record<KpiKey, ResolvedSeries>> = {}
    for (const [key, entry] of Object.entries(series) as Array<[KpiKey, SeriesEntry | undefined]>) {
      if (!entry) continue
      const resolved = resolveKpiSignal(entry.response, entry.request, {
        fillMissing: key !== 'aov',
        t,
        formatValue: (value) => formatMetricValue(key, value, locale, entry.response.metadata?.currency ?? null),
      })
      if (resolved) out[key] = { ...resolved, request: entry.request }
    }
    return out
  }, [locale, series, t])

  if (loading && !data) {
    return (
      <div className="flex h-48 items-center justify-center" role="status" aria-label={t('dashboards.widgets.brief.loading', 'Preparing the brief')}>
        <Spinner className="h-6 w-6 text-muted-foreground" />
      </div>
    )
  }

  if (error || !data) {
    return (
      <ErrorMessage
        label={error ?? t('dashboards.widgets.brief.error', 'Failed to prepare the brief')}
        action={(
          <Button type="button" size="sm" variant="outline" onClick={() => refresh().catch(() => {})}>
            {t('dashboards.widgets.brief.retry', 'Retry')}
          </Button>
        )}
      />
    )
  }

  const attentionItems = data.attention?.items ?? []
  const findings = data.insights?.findings ?? []
  const metrics = data.insights?.metrics ?? []
  const digest = data.insights?.digest ?? null
  const rangeLabel = formatRange(range, locale)
  const metricLabel = (key: KpiKey) => {
    const metric = metrics.find((entry) => entry.key === key)
    return metric ? t(metric.label, METRIC_FALLBACKS[key]) : METRIC_FALLBACKS[key]
  }
  const percent = (value: number) => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(value)
  const periodCaption = (resolved: ResolvedSeries | undefined) => (resolved ? describeSeriesPeriod(resolved.request, rangeLabel, t) : rangeLabel)
  const hasDecisions = attentionItems.length > 0
  const heroTemplate = hasDecisions ? t('dashboards.widgets.brief.hero.decisions') : t('dashboards.widgets.brief.hero.calm')
  const heroAccent = hasDecisions ? t('dashboards.widgets.brief.hero.decisionsAccent') : t('dashboards.widgets.brief.hero.calmAccent')
  const greetingBase = t(`dashboards.widgets.ask.greeting.${greetingKey(data.generatedAt)}`)
  const name = firstName(context.userName)
  const greeting = name ? t('dashboards.widgets.ask.greeting.named', { greeting: greetingBase, name }) : greetingBase
  const canAsk = askGoal.trim().length >= 3
  const startSession = (request: string) => { setSession(request.trim()); setAskGoal('') }
  const submitAsk = () => { if (canAsk) startSession(askGoal) }
  const severityLabel = (severity: 'high' | 'medium' | 'low') => severity === 'high'
    ? t('dashboards.widgets.attention.severity.high', 'High')
    : severity === 'medium'
      ? t('dashboards.widgets.attention.severity.medium', 'Medium')
      : t('dashboards.widgets.attention.severity.low', 'Low')

  const detail: MetricDetail | null = (() => {
    if (!detailKey) return null
    const metric = metrics.find((entry) => entry.key === detailKey)
    const resolved = resolvedSeries[detailKey]
    if (!metric || !resolved) return null
    const badge = signalBadge(metric.signal, t)
    return {
      title: metricLabel(detailKey),
      periodLabel: periodCaption(resolved),
      valueLabel: formatMetricValue(detailKey, metric.value, locale, metric.currency),
      deltaLabel: metric.deltaPct !== null ? t('dashboards.widgets.brief.delta', '{delta} versus the previous period', { delta: percent(metric.deltaPct) }) : null,
      badge: badge ? { variant: badge.variant, label: badge.label } : null,
      values: resolved.values,
      signal: resolved.signal,
      request: resolved.request,
      reportHref: FINDING_RECORDS_HREF[detailKey],
    }
  })()

  return (
    <article className="mx-auto max-w-6xl space-y-6 py-2" data-slot="dashboard-brief">
      <header className="mx-auto flex w-full max-w-3xl flex-col items-center gap-5 pb-2 pt-4 text-center">
        <AiOrb className="size-20" />
        <h2 className="text-3xl leading-tight tracking-tight text-foreground md:whitespace-nowrap md:text-4xl">
          {greeting}. <AccentSentence template={heroTemplate} accent={heroAccent} />
        </h2>
        {session ? null : (
          <div className="w-full space-y-3">
            <form className="relative w-full" onSubmit={(event) => { event.preventDefault(); submitAsk() }}>
              <Textarea
                value={askGoal}
                rows={1}
                autoResize
                placeholder={rotatingPlaceholder}
                aria-label={t('dashboards.widgets.brief.hero.askPlaceholder')}
                onChange={(event) => setAskGoal(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Tab' && !event.shiftKey && askGoal.trim().length === 0 && rotatingPlaceholder) {
                    event.preventDefault()
                    setAskGoal(rotatingPlaceholder)
                    return
                  }
                  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submitAsk() }
                }}
                className={cn('min-h-16 max-h-40 rounded-2xl py-5 pl-5 pr-32 text-base leading-6 shadow-xs md:text-lg md:leading-7', AI_PROMPT_FOCUS_CLASS)}
              />
              <div className="absolute inset-y-0 right-3 flex items-center gap-2">
                {askGoal.trim().length === 0 ? <Kbd className="hidden sm:inline-flex">Tab</Kbd> : null}
                <IconButton
                  type="submit"
                  size="lg"
                  variant="ghost"
                  disabled={!canAsk}
                  aria-label={t('dashboards.widgets.ask.submit')}
                  title={t('dashboards.widgets.ask.submit')}
                  className={cn('size-11 rounded-xl transition-colors', canAsk ? ASK_SUBMIT_BUTTON_CLASS.ready : ASK_SUBMIT_BUTTON_CLASS.idle)}
                >
                  <ArrowUp className="size-5" aria-hidden="true" />
                </IconButton>
              </div>
            </form>
            <div className="flex flex-wrap justify-center gap-2">
              {ASK_STARTER_KEYS.map((key) => {
                const Icon = ASK_STARTER_ICONS[key]
                return (
                  <Button
                    key={key}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => startSession(t(`dashboards.widgets.ask.prompts.${key}.prompt`))}
                    title={t(`dashboards.widgets.ask.prompts.${key}.prompt`)}
                    className="rounded-full bg-card font-normal text-foreground shadow-xs"
                  >
                    <Icon className="size-4 text-brand-violet" aria-hidden="true" />
                    {t(`dashboards.widgets.ask.prompts.${key}.title`)}
                  </Button>
                )
              })}
            </div>
          </div>
        )}
      </header>

      {session ? (
        <AskSession initialGoal={session} context={context} refreshToken={refreshToken} onRefreshStateChange={onRefreshStateChange} onExit={() => setSession(null)} />
      ) : (
        <>
      {metrics.length > 0 ? (
        <section aria-label={t('dashboards.widgets.brief.sections.numbers', 'The numbers')}>
          <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
          {metrics.map((metric: InsightMetric) => {
            const Icon = METRIC_ICON[metric.key]
            const resolved = resolvedSeries[metric.key]
            const badge = signalBadge(metric.signal, t)
            const label = metricLabel(metric.key)
            return (
              <Button
                key={metric.key}
                type="button"
                variant="ghost"
                className={TILE_BUTTON_CLASS}
                disabled={!resolved}
                onClick={() => setDetailKey(metric.key)}
                aria-label={t('dashboards.widgets.brief.detail.enlarge')}
                title={t('dashboards.widgets.brief.detail.enlarge')}
              >
                <span className="flex h-full min-w-0 flex-col gap-4">
                  <span className="flex items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"><Icon className="size-4" aria-hidden="true" /></span>
                    <span className="min-w-0 text-base leading-tight text-muted-foreground">{label}</span>
                  </span>
                  <span className="block space-y-2">
                    <span className="block text-3xl tabular-nums tracking-tight text-foreground">{formatMetricValue(metric.key, metric.value, locale, metric.currency)}</span>
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {badge ? (
                        <StatusBadge variant={badge.variant}>
                          <span className="inline-flex items-center gap-1"><badge.Icon className="size-3" aria-hidden="true" />{badge.label}</span>
                        </StatusBadge>
                      ) : null}
                      {metric.deltaPct !== null ? (
                        <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
                          <span className={cn('inline-flex items-center gap-0.5 tabular-nums', metric.deltaPct > 0 ? 'text-status-success-text' : metric.deltaPct < 0 ? 'text-status-error-text' : 'text-foreground')}>
                            {metric.deltaPct > 0 ? <ArrowUp className="size-3.5" aria-hidden="true" /> : metric.deltaPct < 0 ? <ArrowDown className="size-3.5" aria-hidden="true" /> : null}
                            {percent(metric.deltaPct)}
                          </span>
                          {t('dashboards.analytics.comparison.vsPreviousPeriod', 'vs previous period')}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {resolved && resolved.values.length > 1 ? (
                    <span className="mt-auto block space-y-1.5">
                      <span className="block h-11 w-full text-chart-1">
                        <Sparkline
                          values={resolved.values}
                          band={resolved.signal?.band}
                          completeCount={resolved.signal?.completeCount}
                          highlightIndexes={resolved.signal?.highlightIndexes}
                          width={240}
                          height={44}
                          className="size-full"
                          ariaLabel={label}
                        />
                      </span>
                      <span className="flex justify-between text-xs tabular-nums text-muted-foreground" aria-hidden="true"><span>{formatShortDate(range.from, locale)}</span><span>{formatShortDate(range.to, locale)}</span></span>
                    </span>
                  ) : null}
                </span>
              </Button>
            )
          })}
          </div>
        </section>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-5">
        <Surface className="lg:col-span-3">
          <SurfaceHeader id="brief-attention" title={t('dashboards.widgets.brief.sections.attention', 'Waiting for a decision')} count={attentionItems.length} />
          {attentionItems.length === 0 ? (
            <p className="rounded-xl bg-muted/50 px-4 py-6 text-center text-sm text-muted-foreground">{t('dashboards.widgets.brief.attentionNone', 'Nothing waits for a decision.')}</p>
          ) : (
            <ul className="space-y-2" aria-labelledby="brief-attention">
              {attentionItems.map((item) => (
                <li key={item.id} className="flex items-center gap-4 rounded-xl bg-muted/50 px-4 py-3">
                  {React.createElement(SEVERITY_ICON[item.severity].Icon, { className: cn('size-4 shrink-0', SEVERITY_ICON[item.severity].className), 'aria-hidden': true })}
                  <span className="sr-only">{severityLabel(item.severity)}</span>
                  <p className="min-w-0 flex-1 text-base text-foreground">{stripTrailingCount(t(item.labelKey, item.labelFallback, { count: item.count }))}</p>
                  <span className="text-xl tabular-nums tracking-tight text-foreground">{new Intl.NumberFormat(locale).format(item.count)}</span>
                  <Button asChild size="sm" variant="ghost">
                    <Link href={item.href}>
                      {t('dashboards.widgets.attention.actions.review', 'Review')}
                      <ArrowRight className="size-4" aria-hidden="true" />
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Surface>

        <Surface className="lg:col-span-2">
          <SurfaceHeader id="brief-changes" title={t('dashboards.widgets.aiInsights.findings.title', 'What changed')} count={findings.length} />
          {findings.length === 0 ? (
            <p className="rounded-xl bg-muted/50 px-4 py-6 text-center text-sm text-muted-foreground">
              {t('dashboards.widgets.aiInsights.findings.none', 'No meaningful changes in this range. Every metric stays within its typical range.')}
            </p>
          ) : (
            <ul className="space-y-2" aria-labelledby="brief-changes">
              {findings.map((finding: InsightFinding) => {
                const label = metricLabel(finding.metricKey)
                const sentence = describeFinding(finding, label, t, locale)
                const resolved = resolvedSeries[finding.metricKey]
                const DirectionIcon = finding.direction === 'up' ? TrendingUp : TrendingDown
                const directionClass = finding.direction === 'up' ? 'text-status-success-icon' : 'text-status-warning-icon'
                return (
                  <li key={finding.id} data-finding-id={finding.id}>
                    <Button
                      type="button"
                      variant="ghost"
                      className="block h-auto w-full whitespace-normal rounded-xl bg-muted/50 p-4 text-left font-normal shadow-none hover:bg-muted/80"
                      disabled={!resolved}
                      onClick={() => setDetailKey(finding.metricKey)}
                      aria-label={t('dashboards.widgets.brief.detail.enlarge')}
                      title={t('dashboards.widgets.brief.detail.enlarge')}
                    >
                      <span className="block space-y-3">
                        <span className="flex items-start gap-3">
                          <DirectionIcon className={cn('mt-0.5 size-4 shrink-0', directionClass)} aria-hidden="true" />
                          <span className="text-base leading-snug text-foreground">{sentence}</span>
                        </span>
                        {resolved && resolved.values.length > 1 ? (
                          <span className="block space-y-1.5">
                            <span className="block h-9 w-full text-chart-1">
                              <Sparkline
                                values={resolved.values}
                                band={resolved.signal?.band}
                                completeCount={resolved.signal?.completeCount}
                                highlightIndexes={resolved.signal?.highlightIndexes}
                                width={240}
                                height={36}
                                className="size-full"
                                ariaLabel={label}
                              />
                            </span>
                            <span className="flex justify-between text-xs tabular-nums text-muted-foreground" aria-hidden="true"><span>{formatShortDate(range.from, locale)}</span><span>{formatShortDate(range.to, locale)}</span></span>
                          </span>
                        ) : null}
                      </span>
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </Surface>
      </div>

      {digest ? (
        <Surface className="bg-brand-violet-soft">
          <SurfaceHeader
            id="brief-commentary"
            title={t('dashboards.widgets.brief.sections.commentary', 'Commentary')}
            aside={<Tag variant="info">{t('dashboards.widgets.aiInsights.findings.provenance.generated', 'Numbers checked against data')}</Tag>}
          />
          <ul className="grid gap-2 md:grid-cols-2" aria-labelledby="brief-commentary">
            {digest.bullets.map((bullet, index) => (
              <li key={`${index}-${bullet}`} className="rounded-xl bg-background/70 p-4 text-sm leading-relaxed text-foreground">{bullet}</li>
            ))}
          </ul>
        </Surface>
      ) : null}


        </>
      )}

      <MetricDetailDialog detail={detail} onOpenChange={(open) => { if (!open) setDetailKey(null) }} />
    </article>
  )
}

export default BriefWidgetClient
