"use client"

import * as React from 'react'
import { ArrowUp, RotateCcw, Undo2 } from 'lucide-react'
import { createSpecStreamCompiler } from '@json-render/core'
import type { DashboardWidgetRenderContext } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { cn } from '@open-mercato/shared/lib/utils'
import { apiFetch } from '@open-mercato/ui/backend/utils/api'
import { useDashboardCatalog } from '@open-mercato/ui/backend/dashboard/catalogContext'
import { requestDashboardSaveGeneratedView } from '@open-mercato/ui/backend/dashboard/events'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { heuristicViewName } from '../../../lib/compose'
import { EMPTY_GENERATIVE_SPEC, type GenerativeSpec } from '../../../lib/generative/catalog'
import { sanitizeGenerativeSpec, type GenerativeRepairNote } from '../../../lib/generative/validate'
import { useCustomMetricCatalog } from '../custom-metric/lib'
import { GenerativeCanvas } from '../generated-view/registry'
import { AI_PROMPT_FOCUS_CLASS } from '@open-mercato/ui/backend/dashboard/v2/EmptyViewCreator'

const logger = createLogger('dashboards').child({ component: 'ask-session' })

const GENERATE_SOURCE_HEADER = 'x-om-generate-source'

type Source = 'model' | 'heuristic'

type Turn = {
  goal: string
  spec: GenerativeSpec
  source: Source
  notes: GenerativeRepairNote[]
}

type Status = 'idle' | 'streaming'

function cloneSpec(spec: GenerativeSpec): GenerativeSpec {
  return JSON.parse(JSON.stringify(spec)) as GenerativeSpec
}

export const ASK_SUBMIT_BUTTON_CLASS = {
  ready: 'bg-brand-violet text-brand-violet-foreground hover:bg-brand-violet/90 hover:text-brand-violet-foreground',
  idle: 'bg-brand-violet-soft text-chart-violet disabled:bg-brand-violet-soft disabled:text-chart-violet disabled:opacity-100',
} as const

export type AskSessionProps = {
  /** The request that opens the session; it runs once the analytics catalog is loaded. */
  initialGoal: string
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
export function AskSession({ initialGoal, context, refreshToken, onRefreshStateChange, onExit }: AskSessionProps) {
  const t = useT()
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

  const current = turnIndex >= 0 ? turns[turnIndex] ?? null : null
  const shownSpec = status === 'streaming' ? draft : current?.spec ?? null

  const run = React.useCallback(async (request: string) => {
    const trimmed = request.trim()
    if (trimmed.length < 3 || status === 'streaming') return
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
        body: JSON.stringify({ goal: trimmed, spec: base }),
        signal: controller.signal,
      })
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
      const turn: Turn = { goal: trimmed, spec, source, notes }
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
  }, [allowedWidgetIds, current?.spec, entities, onRefreshStateChange, status, t, turnIndex])

  const runRef = React.useRef(run)
  runRef.current = run
  const startedRef = React.useRef(false)
  React.useEffect(() => {
    if (startedRef.current || catalogLoading) return
    startedRef.current = true
    runRef.current(initialGoal).catch(() => {})
  }, [catalogLoading, initialGoal])

  const canSubmit = status !== 'streaming' && goal.trim().length >= 3
  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    run(goal).catch(() => {})
  }
  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      run(goal).catch(() => {})
    }
  }
  const handleBack = () => { if (turnIndex > 0) setTurnIndex(turnIndex - 1) }
  const handleSave = () => {
    if (!current) return
    requestDashboardSaveGeneratedView({ name: heuristicViewName(turns[0]?.goal ?? current.goal), goal: current.goal, spec: current.spec })
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6" data-slot="ask-session">
      <form onSubmit={handleSubmit} className="relative mx-auto w-full max-w-3xl">
        <Textarea
          value={goal}
          rows={1}
          autoResize
          autoFocus
          placeholder={t('dashboards.widgets.ask.followUpPlaceholder')}
          aria-label={t('dashboards.widgets.ask.inputLabel')}
          disabled={status === 'streaming'}
          onChange={(event) => setGoal(event.target.value)}
          onKeyDown={handleKeyDown}
          className={cn('min-h-16 max-h-40 rounded-2xl py-5 pl-5 pr-28 text-base leading-6 shadow-xs', AI_PROMPT_FOCUS_CLASS)}
        />
        <div className="absolute inset-y-0 right-3 flex items-center gap-2">
          {canSubmit ? <Kbd className="hidden sm:inline-flex">{t('dashboards.widgets.ask.enter')}</Kbd> : null}
          <IconButton
            type="submit"
            size="lg"
            variant="ghost"
            disabled={!canSubmit}
            aria-label={t('dashboards.widgets.ask.submit')}
            title={t('dashboards.widgets.ask.submit')}
            className={cn('size-11 rounded-xl transition-colors', canSubmit ? ASK_SUBMIT_BUTTON_CLASS.ready : ASK_SUBMIT_BUTTON_CLASS.idle)}
          >
            {status === 'streaming' ? <Spinner className="size-5" /> : <ArrowUp className="size-5" />}
          </IconButton>
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {current ? (
          <Tag variant={current.source === 'model' ? 'brand' : 'neutral'}>
            {current.source === 'model' ? t('dashboards.widgets.ask.sourceModel') : t('dashboards.widgets.ask.sourceHeuristic')}
          </Tag>
        ) : null}
        {current && current.notes.length > 0 ? (
          <span className="text-sm text-muted-foreground">{t('dashboards.widgets.ask.adjusted', { count: current.notes.length })}</span>
        ) : null}
        {status === 'streaming' ? (
          <span className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-3.5" />{t('dashboards.widgets.ask.streaming')}</span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={turnIndex <= 0} onClick={handleBack}><Undo2 className="size-4" />{t('dashboards.widgets.ask.back')}</Button>
          <Button type="button" variant="ghost" size="sm" onClick={onExit}><RotateCcw className="size-4" />{t('dashboards.widgets.ask.reset')}</Button>
          <Button type="button" size="sm" disabled={!current || status === 'streaming'} onClick={handleSave}>{t('dashboards.widgets.ask.saveAsView')}</Button>
        </div>
      </div>

      {error ? <p className="text-sm text-status-error-text">{error}</p> : null}

      {shownSpec ? <GenerativeCanvas hideRootHeading spec={shownSpec} context={context} refreshToken={refreshToken} /> : null}
    </div>
  )
}
