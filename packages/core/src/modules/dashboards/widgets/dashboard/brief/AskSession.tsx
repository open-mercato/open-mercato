"use client"

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import * as React from 'react'
import { ArrowLeft, BookmarkPlus, ListOrdered, Undo2 } from 'lucide-react'
import { createSpecStreamCompiler } from '@json-render/core'
import type { DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import { readJsonSafe } from '@open-mercato/ui/backend/utils/serverErrors'
import { useDashboardCatalog } from '@open-mercato/ui/backend/dashboard/catalogContext'
import { requestDashboardSaveGeneratedView } from '@open-mercato/ui/backend/dashboard/events'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { MetricDelta, TileHeader, relativeChange } from '@open-mercato/ui/backend/charts'
import { AiBuiltMark } from '@open-mercato/ui/backend/dashboard/v2/AiBuiltMark'
import { PromptComposer } from '@open-mercato/ui/backend/dashboard/v2/PromptComposer'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { asksForOrders, classifyRevenue, investigationOrder, investigationQuery, type BriefInvestigation } from '../../../lib/briefInvestigation'
import { buildRecordsHref } from '../../../lib/recordsLink'
import type { AnalyticsRecordsLink } from '@open-mercato/shared/modules/analytics'
import { heuristicViewName } from '../../../lib/compose'
import { formatCurrency, formatCurrencyWithDecimals } from '../../../lib/formatters'
import { MetricIcon } from '../../../lib/metricIcon'
import { EMPTY_GENERATIVE_SPEC, type GenerativeSpec } from '../../../lib/generative/catalog'
import { sanitizeGenerativeSpec, type GenerativeRepairNote } from '../../../lib/generative/validate'
import { useCustomMetricCatalog } from '../custom-metric/lib'
import { GenerativeCanvas } from '../generated-view/registry'
import { PeriodSummary } from './PeriodSummary'
import { ASK_STARTER_ICONS, ASK_STARTER_KEYS } from './useRotatingPlaceholder'

const logger = createLogger('dashboards').child({ component: 'ask-session' })

const GENERATE_SOURCE_HEADER = 'x-om-generate-source'

type Source = 'model' | 'heuristic'

type Turn = {
  goal: string
  /** What the header shows for this step: the question as the user asked it. */
  label: string
  spec: GenerativeSpec
  source: Source
  notes: GenerativeRepairNote[]
}

type Status = 'idle' | 'streaming'

function cloneSpec(spec: GenerativeSpec): GenerativeSpec {
  return JSON.parse(JSON.stringify(spec)) as GenerativeSpec
}

const FACT_COLUMNS: Record<number, string> = {
  2: 'sm:grid-cols-2',
  3: 'sm:grid-cols-3',
  4: 'sm:grid-cols-2 xl:grid-cols-4',
}

/** Money facts carry their currency (whole units for totals, cents for averages); counts are plain numbers. */
function formatFact(key: BriefInvestigation['focus'], value: number, currency: string | null | undefined, locale?: string): string {
  if (!currency) return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)
  return key === 'aov' ? formatCurrencyWithDecimals(value, { currency, locale }) : formatCurrency(value, { currency, locale })
}

export type AskSessionProps = {
  /** The request that opens the session; it runs once the analytics catalog is loaded. */
  investigation?: BriefInvestigation
  /** The list behind the investigated metric, as its module declares it. */
  investigationRecords?: AnalyticsRecordsLink | null
  initialGoal: string
  /** Short form of the opening request (a starter question); the header shows it instead of the full request. */
  initialTitle?: string
  context: DashboardWidgetRenderContext
  refreshToken: number
  onRefreshStateChange?: (refreshing: boolean) => void
  /** Leaves the session and returns the host to its resting state. */
  onExit: () => void
}

/**
 * A generative canvas conversation hosted inside the brief: the first request streams a canvas,
 * further sentences revise it, every turn is a history step, and the result can be saved as a view.
 */
export function AskSession({ initialGoal, initialTitle, investigation, investigationRecords, context, refreshToken, onRefreshStateChange, onExit }: AskSessionProps) {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const { catalog: entities, loading: catalogLoading } = useCustomMetricCatalog()
  const dashboardCatalog = useDashboardCatalog()
  const allowedWidgetIds = dashboardCatalog?.allowedWidgetIds ?? null

  const [goal, setGoal] = React.useState('')
  const [status, setStatus] = React.useState<Status>('idle')
  const [error, setError] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState<GenerativeSpec | null>(null)
  const [turns, setTurns] = React.useState<Turn[]>([])
  const [turnIndex, setTurnIndex] = React.useState(-1)
  const abortRef = React.useRef<AbortController | null>(null)
  const compilerRef = React.useRef(createSpecStreamCompiler<GenerativeSpec>({ ...EMPTY_GENERATIVE_SPEC, elements: {} }))

  React.useEffect(() => () => abortRef.current?.abort(), [])

  const ordersHref = investigation && investigation.focus !== 'new_customers' ? buildRecordsHref(investigationRecords, investigation) : null
  const current = turnIndex >= 0 ? turns[turnIndex] ?? null : null
  const shownSpec = status === 'streaming' ? draft : current?.spec ?? null

  const run = React.useCallback(async (request: string, label?: string) => {
    const trimmed = request.trim()
    if (trimmed.length < 3 || status === 'streaming') return
    if (ordersHref && asksForOrders(trimmed)) {
      router.push(ordersHref)
      return
    }
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const base = current?.spec ?? null
    compilerRef.current.reset(base ? cloneSpec(base) : { ...EMPTY_GENERATIVE_SPEC, elements: {} })
    setStatus('streaming')
    setError(null)
    setDraft(base)
    onRefreshStateChange?.(true)
    try {
      const response = await apiFetch('/api/dashboards/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ goal: trimmed, spec: base, investigation }),
        signal: controller.signal,
      })
      const limited = response.status === 429 ? await readJsonSafe<{ error?: string }>(response) : null
      if (limited?.error) {
        setError(limited.error)
        return
      }
      if (!response.ok || !response.body) throw new Error(`[internal] generate failed (${response.status})`)
      const source: Source = response.headers.get(GENERATE_SOURCE_HEADER) === 'model' ? 'model' : 'heuristic'
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const { result, newPatches } = compilerRef.current.push(decoder.decode(value, { stream: true }))
        if (newPatches.length > 0) {
          setDraft(sanitizeGenerativeSpec(result, { entities, allowedWidgetIds, partial: true }).spec)
        }
      }
      compilerRef.current.push(decoder.decode())
      const { spec, notes } = sanitizeGenerativeSpec(compilerRef.current.getResult(), { entities, allowedWidgetIds })
      if (!spec.root) {
        setError(t('dashboards.widgets.ask.empty'))
        setDraft(null)
        return
      }
      // A model revises the open view, so the question stays; without one the request builds a new view and names it.
      const turn: Turn = { goal: trimmed, label: label ?? (source === 'model' && current ? current.label : trimmed), spec, source, notes }
      setTurns((prev) => [...prev.slice(0, turnIndex + 1), turn])
      setTurnIndex(turnIndex + 1)
      setGoal('')
    } catch (err) {
      if (controller.signal.aborted) return
      logger.error('Canvas generation failed', { err })
      setError(t('dashboards.widgets.ask.error'))
    } finally {
      if (abortRef.current === controller) {
        setStatus('idle')
        setDraft(null)
        onRefreshStateChange?.(false)
      }
    }
  }, [router, ordersHref, investigation, allowedWidgetIds, current, entities, onRefreshStateChange, status, t, turnIndex])

  const runRef = React.useRef(run)
  runRef.current = run
  const startedRef = React.useRef(false)
  React.useEffect(() => {
    if (startedRef.current || catalogLoading) return
    startedRef.current = true
    runRef.current(initialGoal, initialTitle).catch(() => {})
  }, [catalogLoading, initialGoal, initialTitle])

  const canSubmit = status !== 'streaming' && goal.trim().length >= 3
  const metricLabel = (key: BriefInvestigation['focus']) => t(`dashboards.widgets.aiInsights.metrics.${key === 'new_customers' ? 'newCustomers' : key}`)
  const handleBack = () => { if (turnIndex > 0) setTurnIndex(turnIndex - 1) }
  const handleSave = () => {
    if (!current) return
    requestDashboardSaveGeneratedView({ name: heuristicViewName(current.label), goal: current.goal, spec: current.spec })
  }

  const verdict = investigation?.focus === 'revenue' ? classifyRevenue(investigation) : null
  const title = investigation
    ? verdict ? t(`dashboards.investigation.${verdict}`) : t('dashboards.investigation.title', { metric: metricLabel(investigation.focus) })
    : current?.label ?? initialTitle ?? initialGoal
  const range = investigation ?? (context.dateRange ? { from: context.dateRange.from, to: context.dateRange.to, compare: context.dateRange.compare } : null)
  const facts = investigation
    ? investigationOrder(investigation)
      .map((key) => investigation.facts.find((fact) => fact.key === key))
      .concat(investigation.facts)
      .filter((fact, index, all): fact is BriefInvestigation['facts'][number] => fact !== undefined && all.indexOf(fact) === index)
    : []
  const preset = range && context.dateRange && context.dateRange.from === range.from && context.dateRange.to === range.to ? context.dateRange.preset : null
  const starters = investigation ? [] : ASK_STARTER_KEYS
    .map((key) => ({ key, Icon: ASK_STARTER_ICONS[key], title: t(`dashboards.widgets.ask.prompts.${key}.title`), prompt: t(`dashboards.widgets.ask.prompts.${key}.prompt`) }))
    .filter((starter) => starter.title !== title)

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5" data-slot="ask-session">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" className="-ml-3 text-muted-foreground" onClick={onExit}>
          <ArrowLeft className="size-4" aria-hidden="true" />
          {t('dashboards.widgets.ask.backToBrief')}
        </Button>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {turnIndex > 0 ? (
            <Button type="button" variant="outline" disabled={status === 'streaming'} onClick={handleBack}>
              <Undo2 className="size-4" aria-hidden="true" />
              {t('dashboards.widgets.ask.undoChange')}
            </Button>
          ) : null}
          {ordersHref ? (
            <Button asChild variant="outline">
              <Link href={ordersHref}>
                <ListOrdered className="size-4" aria-hidden="true" />
                {t('dashboards.investigation.openOrders')}
              </Link>
            </Button>
          ) : null}
          <Button type="button" disabled={!current || status === 'streaming'} onClick={handleSave}>
            <BookmarkPlus className="size-4" aria-hidden="true" />
            {t('dashboards.widgets.ask.saveAsView')}
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <h2 className="line-clamp-2 text-balance text-3xl leading-tight tracking-tight text-foreground" title={title}>{title}</h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {range ? <PeriodSummary from={range.from} to={range.to} compare={range.compare} preset={preset} locale={locale} /> : null}
          {current?.source === 'model' ? <AiBuiltMark label={t('dashboards.widgets.ask.sourceModel')} /> : null}
          {status === 'streaming' ? <span className="flex items-center gap-2"><Spinner className="size-3.5" />{t('dashboards.widgets.ask.streaming')}</span> : null}
        </div>
      </div>

      {facts.length === 1 ? (
        <div aria-label={t('dashboards.investigation.context')} className="flex flex-wrap items-baseline gap-x-4 gap-y-1" data-slot="ask-headline">
          <p className="text-5xl tabular-nums tracking-tight text-foreground">{formatFact(facts[0].key, facts[0].value, facts[0].currency, locale)}</p>
          <MetricDelta
            deltaPct={relativeChange(facts[0].value, facts[0].previousValue)}
            label={facts[0].previousValue !== null ? t('dashboards.investigation.previous', { value: formatFact(facts[0].key, facts[0].previousValue, facts[0].currency, locale) }) : null}
            locale={locale}
          />
        </div>
      ) : facts.length > 1 ? (
        <section aria-label={t('dashboards.investigation.context')} className={cn('grid grid-cols-1 gap-4', FACT_COLUMNS[facts.length])}>
          {facts.map((fact) => {
            const query = investigationQuery(fact.key)
            return (
              <div key={fact.key} className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-xs">
                <TileHeader title={metricLabel(fact.key)} icon={<MetricIcon entityType={query.entityType} metricField={query.metricField} aggregate={query.aggregate} />} />
                <div className="space-y-2">
                  <p className="text-3xl tabular-nums tracking-tight text-foreground">{formatFact(fact.key, fact.value, fact.currency, locale)}</p>
                  <MetricDelta
                    deltaPct={relativeChange(fact.value, fact.previousValue)}
                    label={fact.previousValue !== null ? t('dashboards.investigation.previous', { value: formatFact(fact.key, fact.previousValue, fact.currency, locale) }) : null}
                    locale={locale}
                  />
                </div>
              </div>
            )
          })}
        </section>
      ) : null}

      {error ? <Alert status="error" style="lighter"><AlertTitle>{error}</AlertTitle></Alert> : null}

      {shownSpec ? <GenerativeCanvas hideRootHeading spec={shownSpec} context={context} refreshToken={refreshToken} /> : null}

      <PromptComposer
        value={goal}
        onValueChange={setGoal}
        onSubmit={() => { run(goal).catch(() => {}) }}
        placeholder={t(current?.source === 'model' || investigation ? 'dashboards.widgets.ask.followUpPlaceholder' : 'dashboards.widgets.ask.nextPlaceholder')}
        ariaLabel={t('dashboards.widgets.ask.inputLabel')}
        submitLabel={t('dashboards.widgets.ask.submit')}
        canSubmit={canSubmit}
        busy={status === 'streaming'}
        enterHint={t('dashboards.widgets.ask.enter')}
      />

      {starters.length > 0 ? (
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('dashboards.widgets.ask.nextPlaceholder')}>
          {starters.map(({ key, Icon, title: starterTitle, prompt }) => (
            <Button
              key={key}
              type="button"
              variant="outline"
              size="sm"
              disabled={status === 'streaming'}
              onClick={() => { run(prompt, starterTitle).catch(() => {}) }}
              title={prompt}
              className="rounded-full bg-card font-normal text-foreground shadow-xs"
            >
              <Icon className="size-4 text-brand-violet" aria-hidden="true" />
              {starterTitle}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
