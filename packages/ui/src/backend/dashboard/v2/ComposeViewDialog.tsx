"use client"

import * as React from 'react'
import { Clock, Sparkles, TrendingUp, Users, type LucideIcon } from 'lucide-react'
import type { DashboardLayoutItem } from '@open-mercato/shared/modules/dashboard/widgets'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { cn } from '@open-mercato/shared/lib/utils'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { FancyButton } from '@open-mercato/ui/primitives/fancy-button'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { AiBuiltMark } from './AiBuiltMark'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { VisualizationIllustration, type WidgetIllustrationKind } from '@open-mercato/ui/backend/charts'
import type { DashboardWidgetCatalogItem } from './WidgetCardV2'

const logger = createLogger('ui').child({ component: 'ComposeViewDialog' })

export type ComposedViewItem = { layout: DashboardLayoutItem; rationale: string | null }

export type ComposedView = { name: string; summary: string; items: ComposedViewItem[] }

export type ComposeRepairNote = {
  kind: 'unknown_widget' | 'not_allowed' | 'duplicate' | 'alternative_conflict' | 'kpi_limit' | 'item_limit' | 'invalid_settings' | 'orphan_section_header'
  widgetId?: string
  keptWidgetId?: string
}

type ComposeResponse = {
  view: ComposedView | null
  repairs: ComposeRepairNote[]
  source: 'model' | 'heuristic'
  aiAvailable: boolean
}

export type ComposeResult = ComposedView & { source: 'model' | 'heuristic' }

type ComposeViewDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  catalog: DashboardWidgetCatalogItem[]
  titleFor: (meta: DashboardWidgetCatalogItem) => string
  illustrationFor?: (meta: DashboardWidgetCatalogItem) => WidgetIllustrationKind | null
  onApply: (result: ComposeResult) => void
  /** Goal typed elsewhere (the empty view creator); composing starts as soon as the dialog opens. */
  initialGoal?: string | null
}

const EXAMPLES: ReadonlyArray<{ key: 'sales' | 'operations' | 'crm'; Icon: LucideIcon }> = [
  { key: 'sales', Icon: TrendingUp },
  { key: 'operations', Icon: Clock },
  { key: 'crm', Icon: Users },
]

const SKELETON_ROWS = [0, 1, 2]

export function ComposeViewDialog({ open, onOpenChange, catalog, titleFor, illustrationFor, onApply, initialGoal = null }: ComposeViewDialogProps) {
  const t = useT()
  const [goal, setGoal] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<ComposeResponse | null>(null)
  const metaById = React.useMemo(() => new Map(catalog.map((meta) => [meta.id, meta])), [catalog])


  const generate = React.useCallback(async (request?: string) => {
    const trimmed = (request ?? goal).trim()
    if (trimmed.length < 3 || loading) return
    if (request) setGoal(request)
    setLoading(true)
    setError(null)
    setResult(null)
    try {
      const call = await apiCall<ComposeResponse & { error?: string }>('/api/dashboards/compose', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ goal: trimmed }),
      })
      if (call.status === 429 && call.result?.error) {
        setError(call.result.error)
        return
      }
      if (!call.ok || !call.result) throw new Error(`[internal] compose failed (${call.status})`)
      setResult(call.result)
      if (!call.result.view) setError(t('dashboard.v2.compose.empty'))
    } catch (err) {
      logger.error('Failed to compose a dashboard view', { err })
      setError(t('dashboard.v2.compose.error'))
    } finally {
      setLoading(false)
    }
  }, [goal, loading, t])

  const generateRef = React.useRef(generate)
  generateRef.current = generate
  React.useEffect(() => {
    if (!open) return
    setGoal('')
    setResult(null)
    setError(null)
    setLoading(false)
    const request = initialGoal?.trim() ?? ''
    if (request.length >= 3) generateRef.current(request).catch(() => {})
  }, [initialGoal, open])

  const view = result?.view ?? null
  const repairLabels = (result?.repairs ?? []).map((note) => describeRepair(note, metaById, titleFor, t))
  const canGenerate = !loading && goal.trim().length >= 3

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      if (view) onApply({ ...view, source: result?.source ?? 'heuristic' })
      else generate().catch(() => {})
    }
  }

  const handleTextareaKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      generate().catch(() => {})
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>{t('dashboard.v2.compose.title')}</DialogTitle>
          <DialogDescription className="sr-only">{t('dashboard.v2.compose.description')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          <div className={cn('rounded-xl border border-input bg-background shadow-xs transition-shadow focus-within:border-chart-violet focus-within:ring-4 focus-within:ring-brand-violet/25', loading && 'opacity-70')}>
            <Textarea
              value={goal}
              rows={3}
              autoResize
              autoFocus
              placeholder={t('dashboard.v2.compose.placeholder')}
              aria-label={t('dashboard.v2.compose.title')}
              disabled={loading}
              onChange={(event) => { setGoal(event.target.value); if (result) setResult(null) }}
              onKeyDown={handleTextareaKeyDown}
              className="min-h-24 resize-none border-0 bg-transparent px-4 pt-4 pb-2 text-base leading-6 shadow-none focus-visible:ring-0 focus-visible:shadow-none"
            />
            <div className="flex items-center justify-between gap-3 px-3 pb-3">
              <span className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex">
                <Kbd>Enter</Kbd>
                {t('dashboard.v2.compose.enterHint')}
              </span>
              <FancyButton intent="ai" size="sm" aria-disabled={!canGenerate} onClick={() => { if (canGenerate) generate().catch(() => {}) }} className={cn('ml-auto min-w-32', !canGenerate && 'cursor-default opacity-50 hover:shadow-none')}>
                {loading ? <Spinner className="size-4" /> : <Sparkles className="size-4" aria-hidden="true" />}
                {loading ? t('dashboard.v2.compose.generating') : t('dashboard.v2.compose.generate')}
              </FancyButton>
            </div>
          </div>

          {!view && !loading ? (
            <div>
              <ul className="divide-y divide-border rounded-xl border border-border">
                {EXAMPLES.map(({ key, Icon }) => (
                  <li key={key}>
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-auto w-full justify-start gap-3 whitespace-normal rounded-none px-4 py-3 text-left font-normal first:rounded-t-xl last:rounded-b-xl"
                      onClick={() => { generate(t(`dashboard.v2.compose.examples.${key}`)).catch(() => {}) }}
                    >
                      <Icon className="size-4 text-brand-violet" aria-hidden="true" />
                      <span className="text-sm text-foreground">{t(`dashboard.v2.compose.examples.${key}`)}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {loading ? (
            <ul className="space-y-2" aria-hidden="true">
              {SKELETON_ROWS.map((row) => (
                <li key={row} className="flex items-center gap-3 rounded-xl border border-border p-3">
                  <span className="aspect-video w-16 shrink-0 animate-pulse rounded-md bg-muted" />
                  <span className="flex-1 space-y-2">
                    <span className="block h-3.5 w-1/3 animate-pulse rounded bg-muted" />
                    <span className="block h-3 w-2/3 animate-pulse rounded bg-muted" />
                  </span>
                </li>
              ))}
            </ul>
          ) : null}

          {error ? <p className="text-sm text-status-error-text">{error}</p> : null}

          {view ? (
            <div className="space-y-3" data-slot="compose-preview">
              <div className="flex flex-wrap items-start justify-between gap-2 px-1">
                <div className="min-w-0">
                  <p className="text-base text-foreground">{view.name}</p>
                  {view.summary ? <p className="mt-0.5 text-sm text-muted-foreground">{view.summary}</p> : null}
                </div>
                {result?.source === 'model' ? <AiBuiltMark label={t('dashboard.v2.compose.sourceModel')} /> : null}
              </div>
              <ul className="divide-y divide-border rounded-xl border border-border">
                {view.items.map((item) => {
                  const meta = metaById.get(item.layout.widgetId)
                  const kind = meta ? illustrationFor?.(meta) ?? null : null
                  return (
                    <li key={item.layout.id} className="flex items-start gap-3 px-3 py-2.5">
                      <span className="flex aspect-video w-16 shrink-0 overflow-hidden rounded-md bg-muted/40">
                        {kind ? <VisualizationIllustration kind={kind} seed={item.layout.widgetId} /> : null}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm text-foreground">{meta ? titleFor(meta) : item.layout.widgetId}</span>
                        {item.rationale ? <span className="block text-sm text-muted-foreground">{item.rationale}</span> : null}
                      </span>
                    </li>
                  )
                })}
              </ul>
              {repairLabels.length > 0 ? (
                <div className="space-y-1 px-1">
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">{t('dashboard.v2.compose.repairsTitle')}</p>
                  <ul className="space-y-0.5 text-sm text-muted-foreground">
                    {repairLabels.map((label, index) => <li key={index}>{label}</li>)}
                  </ul>
                </div>
              ) : null}
              {result && !result.aiAvailable ? (
                <p className="px-1 text-sm text-muted-foreground">{t('dashboard.v2.compose.noProvider')}</p>
              ) : null}
            </div>
          ) : null}
        </div>
        {view ? (
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('dashboard.v2.compose.cancel')}</Button>
            <Button type="button" variant="outline" disabled={loading} onClick={() => generate().catch(() => {})}>
              {t('dashboard.v2.compose.regenerate')}
            </Button>
            <Button type="button" onClick={() => onApply({ ...view, source: result?.source ?? 'heuristic' })}>
              {t('dashboard.v2.compose.apply')}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function describeRepair(
  note: ComposeRepairNote,
  metaById: Map<string, DashboardWidgetCatalogItem>,
  titleFor: (meta: DashboardWidgetCatalogItem) => string,
  t: ReturnType<typeof useT>,
): string {
  const name = (id: string | undefined) => {
    const meta = id ? metaById.get(id) : undefined
    return meta ? titleFor(meta) : id ?? ''
  }
  switch (note.kind) {
    case 'alternative_conflict':
      return t('dashboard.v2.compose.repairs.alternative', { widget: name(note.widgetId), kept: name(note.keptWidgetId) })
    case 'duplicate':
      return t('dashboard.v2.compose.repairs.duplicate', { widget: name(note.widgetId) })
    case 'kpi_limit':
      return t('dashboard.v2.compose.repairs.kpiLimit', { widget: name(note.widgetId) })
    case 'item_limit':
      return t('dashboard.v2.compose.repairs.itemLimit', { widget: name(note.widgetId) })
    case 'invalid_settings':
      return t('dashboard.v2.compose.repairs.invalidSettings', { widget: name(note.widgetId) })
    case 'orphan_section_header':
      return t('dashboard.v2.compose.repairs.orphanHeader')
    case 'not_allowed':
    case 'unknown_widget':
    default:
      return t('dashboard.v2.compose.repairs.unavailable', { widget: name(note.widgetId) })
  }
}
