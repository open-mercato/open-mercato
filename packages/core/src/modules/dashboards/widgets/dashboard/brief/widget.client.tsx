"use client"

import * as React from 'react'
import { useWeekStartsOn } from '@open-mercato/ui/primitives/date-locale-settings'
import Link from 'next/link'
import { format } from 'date-fns/format'
import { AlertTriangle, ArrowRight, ArrowUpRight, CircleAlert, CircleDollarSign, Info, Maximize2, Receipt, Search, ShoppingCart, UserPlus, type LucideIcon } from 'lucide-react'
import type { DashboardWidgetComponentProps } from '@open-mercato/shared/modules/dashboard/widgets'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { cn } from '@open-mercato/shared/lib/utils'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useWidgetData } from '@open-mercato/ui/backend/dashboard/widgetData'
import { ErrorMessage } from '@open-mercato/ui/backend/detail'
import { resolveDateRange } from '@open-mercato/ui/backend/date-range'
import { MetricDelta, SignalBadge, Sparkline, type KpiSignal, type SignalKind } from '@open-mercato/ui/backend/charts'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import type { InsightFinding, InsightMetric, InsightMetricSignal, InsightsResult } from '../../../lib/insights'
import type { AttentionResult } from '../../../lib/attention'
import { formatShortDate, formatCurrency, formatCurrencyWithDecimals } from '../../../lib/formatters'
import { buildKpiSeriesRequest, type KpiKey } from '../../../lib/kpiRequests'
import { resolveKpiSignal } from '../../../lib/kpiSignal'
import type { WidgetDataRequest, WidgetDataResponse } from '../../../services/widgetDataService'
import { FindingLine, describeFinding } from '../ai-insights/InsightFindings'
import { MetricExplorerDialog } from './MetricExplorerDialog'
import { AiOrb } from '@open-mercato/ui/backend/dashboard/v2/AiOrb'
import { PromptComposer } from '@open-mercato/ui/backend/dashboard/v2/PromptComposer'
import { ASK_STARTER_ICONS, ASK_STARTER_KEYS, useRotatingPlaceholder } from './useRotatingPlaceholder'
import { asksAboutDrop, captureInvestigation, type BriefInvestigation } from '../../../lib/briefInvestigation'
import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { isOrderWatchGoal } from '../../../lib/orderWatch'
import { extensionPoints } from '../../../extension-points'
import { AskSession } from './AskSession'

const logger = createLogger('dashboards').child({ component: 'brief-widget' })

type BriefData = {
  insights: InsightsResult | null
  attention: AttentionResult | null
}

type BriefRange = { from: string; to: string; compare: 'previous_period' | 'previous_year' | 'none' }

type SeriesEntry = { request: WidgetDataRequest; response: WidgetDataResponse }

type ResolvedSeries = { values: number[]; signal?: KpiSignal; request: WidgetDataRequest }

type BriefSignalBadge = { variant: StatusBadgeVariant; label: string; kind: SignalKind }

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

const COMPARE_LABEL_KEY: Record<BriefRange['compare'], string> = {
  previous_period: 'dashboards.analytics.comparison.vsPreviousPeriod',
  previous_year: 'dashboards.analytics.comparison.vsLastYear',
  none: 'dashboards.analytics.comparison.noComparison',
}

/** Where another module can show a watch: an always-on section of the brief, or the answer to an ask it recognises. */
const BRIEF_WATCH_SPOT = extensionPoints.hosts.briefWatch.spotId
const TILE_BUTTON_CLASS = 'block h-auto w-full whitespace-normal rounded-2xl border border-border bg-card p-5 text-left font-normal shadow-xs transition-shadow hover:bg-card hover:shadow-md dark:hover:bg-card'

function resolveRange(context: DashboardWidgetComponentProps<Record<string, never>>['context']): BriefRange {
  if (context.dateRange) {
    return { from: context.dateRange.from, to: context.dateRange.to, compare: context.dateRange.compare }
  }
  const range = resolveDateRange('last_30_days')
  return { from: format(range.start, 'yyyy-MM-dd'), to: format(range.end, 'yyyy-MM-dd'), compare: 'previous_period' }
}

function formatMetricValue(key: KpiKey, value: number, locale?: string, currency?: string | null): string {
  if (key === 'revenue') return formatCurrency(value, { locale, currency })
  if (key === 'aov') return formatCurrencyWithDecimals(value, { locale, currency })
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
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

/** Label, colour and kind of a metric signal; routine variation shows no badge. */
function signalBadge(signal: InsightMetricSignal | null | undefined, t: ReturnType<typeof useT>): BriefSignalBadge | null {
  if (!signal || signal.status === 'routine') return null
  const up = signal.direction === 'up'
  if (signal.status === 'shift') {
    return up
      ? { variant: 'success', label: t('dashboards.analytics.signal.shiftUp', 'Sustained rise'), kind: 'shift-up' }
      : { variant: 'warning', label: t('dashboards.analytics.signal.shiftDown', 'Sustained drop'), kind: 'shift-down' }
  }
  return up
    ? { variant: 'success', label: t('dashboards.analytics.signal.spikeUp', 'Unusual high'), kind: 'spike-up' }
    : { variant: 'error', label: t('dashboards.analytics.signal.spikeDown', 'Unusual low'), kind: 'spike-down' }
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
  }
}

function Surface({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn('rounded-2xl border border-border bg-card p-5 shadow-xs', className)}>{children}</div>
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

const ScopedBrief: React.FC<DashboardWidgetComponentProps<Record<string, never>>> = ({
  context,
  refreshToken,
  onRefreshStateChange,
}) => {
  const t = useT()
  const locale = useLocale()
  const weekStartsOn = useWeekStartsOn()
  const fetchWidgetData = useWidgetData()
  const range = React.useMemo(() => resolveRange(context), [context])
  const [data, setData] = React.useState<BriefData | null>(null)
  const [series, setSeries] = React.useState<Partial<Record<KpiKey, SeriesEntry>>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [detailKey, setDetailKey] = React.useState<KpiKey | null>(null)
  const [askGoal, setAskGoal] = React.useState('')
  const [session, setSession] = React.useState<{ goal: string; title?: string; investigation?: BriefInvestigation } | null>(null)
  const exitSession = React.useCallback(() => setSession(null), [])
  const watchAvailable = useInjectionWidgets(BRIEF_WATCH_SPOT).widgets.length > 0
  const [choices, setChoices] = React.useState<KpiKey[]>([])
  const latestRequest = React.useRef(0)
  const rotatingPlaceholder = useRotatingPlaceholder(askGoal.trim().length === 0)

  const refresh = React.useCallback(async () => {
    const requestId = ++latestRequest.current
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
      if (requestId !== latestRequest.current) return
      setData(brief)
      setSeries(Object.fromEntries(seriesEntries.filter((entry): entry is readonly [KpiKey, SeriesEntry] => entry[1] !== null)))
    } catch (err) {
      if (requestId !== latestRequest.current) return
      logger.error('Failed to load brief', { err })
      setError(t('dashboards.widgets.brief.error', 'Failed to prepare the brief'))
    } finally {
      if (requestId === latestRequest.current) {
        setLoading(false)
        onRefreshStateChange?.(false)
      }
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
        weekStartsOn,
        fillMissing: key !== 'aov',
        t,
        formatValue: (value) => formatMetricValue(key, value, locale, entry.response.metadata?.currency ?? null),
      })
      if (resolved) out[key] = { ...resolved, request: entry.request }
    }
    return out
  }, [locale, series, t, weekStartsOn])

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
  const rangePreset = context.dateRange && context.dateRange.from === range.from && context.dateRange.to === range.to ? context.dateRange.preset : null
  const metricLabel = (key: KpiKey) => {
    const metric = metrics.find((entry) => entry.key === key)
    return metric ? t(metric.label, METRIC_FALLBACKS[key]) : METRIC_FALLBACKS[key]
  }
  const comparisonLabel = t(COMPARE_LABEL_KEY[range.compare])
  const heroTemplate = t('dashboards.widgets.brief.hero.calm')
  const heroAccent = t('dashboards.widgets.brief.hero.calmAccent')
  const canAsk = askGoal.trim().length >= 3
  const startSession = (request: string, selected?: KpiKey, title?: string) => {
    let focus = selected
    if (!focus && asksAboutDrop(request)) {
      const named = metrics.filter(({ key }) => request.toLocaleLowerCase().includes(metricLabel(key).toLocaleLowerCase()))
      const drops = metrics.filter((metric) => metric.signal?.direction === 'down' || (metric.deltaPct ?? 0) < 0)
      const candidates = named.length ? named : drops
      if (candidates.length > 1) {
        setAskGoal(request)
        setChoices(candidates.map(({ key }) => key))
        return
      }
      focus = candidates[0]?.key
    }
    setChoices([])
    setSession({ goal: request.trim(), title, investigation: focus ? captureInvestigation(focus, range, metrics) : undefined })
    setDetailKey(null)
    setAskGoal('')
  }
  const submitAsk = () => { if (canAsk) startSession(askGoal) }
  const severityLabel = (severity: 'high' | 'medium' | 'low') => severity === 'high'
    ? t('dashboards.widgets.attention.severity.high', 'High')
    : severity === 'medium'
      ? t('dashboards.widgets.attention.severity.medium', 'Medium')
      : t('dashboards.widgets.attention.severity.low', 'Low')

  return (
    <article className="mx-auto max-w-6xl space-y-6 py-2" data-slot="dashboard-brief">
      {session ? null : (
      <header className="mx-auto flex w-full max-w-3xl flex-col items-center gap-5 pb-2 pt-4 text-center">
        <AiOrb className="size-20" />
        <h2 className="text-3xl leading-tight tracking-tight text-foreground md:whitespace-nowrap md:text-4xl">
          <AccentSentence template={heroTemplate} accent={heroAccent} />
        </h2>
          <div className="w-full space-y-3">
            <PromptComposer
              size="lg"
              value={askGoal}
              onValueChange={(value) => { setAskGoal(value); setChoices([]) }}
              onSubmit={submitAsk}
              placeholder={rotatingPlaceholder}
              ariaLabel={t('dashboards.widgets.brief.hero.askPlaceholder')}
              submitLabel={t('dashboards.widgets.ask.submit')}
              canSubmit={canAsk}
              suggestion={rotatingPlaceholder}
            />
            {choices.length > 0 ? (
              <div role="group" aria-label={t('dashboards.investigation.clarify')} className="space-y-2">
                <p className="text-sm">{t('dashboards.investigation.clarify')}</p>
                <div className="flex flex-wrap justify-center gap-2">
                  {choices.map((key) => <Button key={key} type="button" variant="outline" size="sm" onClick={() => startSession(askGoal, key)}>{metricLabel(key)}</Button>)}
                </div>
              </div>
            ) : null}
            <div className="flex flex-wrap justify-center gap-2">
              {ASK_STARTER_KEYS.map((key) => {
                const Icon = ASK_STARTER_ICONS[key]
                return (
                  <Button
                    key={key}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => startSession(t(`dashboards.widgets.ask.prompts.${key}.prompt`), undefined, t(`dashboards.widgets.ask.prompts.${key}.title`))}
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
      </header>
      )}

      {session && watchAvailable && isOrderWatchGoal(session.goal) ? (
        <InjectionSpot spotId={BRIEF_WATCH_SPOT} context={{ mode: 'ask', context, goal: session.goal, onExit: exitSession }} />
      ) : session ? (
        <AskSession initialGoal={session.goal} initialTitle={session.title} investigation={session.investigation} investigationRecords={session.investigation ? metrics.find((entry) => entry.key === session.investigation?.focus)?.records ?? null : null} context={context} refreshToken={refreshToken} onRefreshStateChange={onRefreshStateChange} onExit={() => setSession(null)} />
      ) : (
        <>
      <InjectionSpot spotId={BRIEF_WATCH_SPOT} context={{ mode: 'brief', context, refreshToken }} />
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
                title={t('dashboards.explorer.open', { metric: label })}
              >
                <span className="flex h-full min-w-0 flex-col gap-4">
                  <span className="flex items-center gap-2.5">
                    <span className="hidden size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground sm:flex"><Icon className="size-4" aria-hidden="true" /></span>
                    <span className="min-w-0 flex-1 text-base leading-tight text-muted-foreground">{label}</span>
                    <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </span>
                  <span className="block space-y-2">
                    <span className="block text-3xl tabular-nums tracking-tight text-foreground">{formatMetricValue(metric.key, metric.value, locale, metric.currency)}</span>
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {badge ? <SignalBadge variant={badge.variant} label={badge.label} kind={badge.kind} /> : null}
                      <MetricDelta deltaPct={metric.deltaPct} label={metric.deltaPct !== null ? comparisonLabel : null} locale={locale} />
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
                <li key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl bg-muted/50 px-4 py-3">
                  {React.createElement(SEVERITY_ICON[item.severity].Icon, { className: cn('size-4 shrink-0', SEVERITY_ICON[item.severity].className), 'aria-hidden': true })}
                  <span className="sr-only">{severityLabel(item.severity)}</span>
                  <p className="min-w-0 flex-1 basis-3/4 text-base text-foreground sm:basis-0">{stripTrailingCount(t(item.labelKey, item.labelFallback, { count: item.count }))}</p>
                  <span className="ml-8 mr-auto text-xl tabular-nums tracking-tight text-foreground sm:mx-0">{new Intl.NumberFormat(locale).format(item.count)}</span>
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
            <ul className="space-y-3" aria-labelledby="brief-changes">
              {findings.map((finding: InsightFinding) => {
                const label = metricLabel(finding.metricKey)
                const sentence = describeFinding(finding, label, t, locale)
                const resolved = resolvedSeries[finding.metricKey]
                return (
                  <li key={finding.id} data-finding-id={finding.id} className="space-y-4 rounded-xl bg-muted/40 p-5">
                    <FindingLine direction={finding.direction} sentence={sentence} />
                    {resolved && resolved.values.length > 1 ? (
                      <div className="space-y-1.5">
                        <div className="h-24 w-full text-chart-1">
                          <Sparkline
                            values={resolved.values}
                            band={resolved.signal?.band}
                            completeCount={resolved.signal?.completeCount}
                            highlightIndexes={resolved.signal?.highlightIndexes}
                            width={480}
                            height={96}
                            className="size-full"
                            ariaLabel={label}
                          />
                        </div>
                        <div className="flex justify-between text-xs tabular-nums text-muted-foreground" aria-hidden="true"><span>{formatShortDate(range.from, locale)}</span><span>{formatShortDate(range.to, locale)}</span></div>
                      </div>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" size="sm" variant="outline" onClick={() => startSession(t('dashboards.investigation.action'), finding.metricKey)}>
                        <Search className="size-4" aria-hidden="true" />
                        {t('dashboards.investigation.action')}
                      </Button>
                      <Button type="button" size="sm" variant="outline" disabled={!resolved} onClick={() => setDetailKey(finding.metricKey)}>
                        <Maximize2 className="size-4" aria-hidden="true" />
                        {t('dashboards.widgets.brief.detail.enlarge')}
                      </Button>
                    </div>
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

      <MetricExplorerDialog
        metricKey={detailKey}
        title={detailKey ? metricLabel(detailKey) : ''}
        range={{ from: range.from, to: range.to, compare: range.compare, preset: rangePreset }}
        records={detailKey ? metrics.find((entry) => entry.key === detailKey)?.records ?? null : null}
        onInvestigate={() => { if (detailKey) startSession(t('dashboards.investigation.action'), detailKey) }}
        onOpenChange={(open) => { if (!open) setDetailKey(null) }}
      />
    </article>
  )
}

export default function BriefWidgetClient(props: DashboardWidgetComponentProps<Record<string, never>>) {
  const { tenantId, organizationId, userId, dateRange } = props.context
  const scopeVersion = useOrganizationScopeVersion()
  const scopeKey = JSON.stringify([scopeVersion, tenantId, organizationId, userId, dateRange?.from, dateRange?.to, dateRange?.compare])
  return <ScopedBrief key={scopeKey} {...props} />
}
