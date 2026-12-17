"use client"

import * as React from 'react'
import Link from 'next/link'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { ChevronDown, ChevronRight, Pencil, RotateCw, Settings2 } from 'lucide-react'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ChartSpec } from '../../../lib/chart-spec'
import {
  findMissingEmbedBindings,
  readHostRecordField,
  resolveEmbedParams,
  withHostRecordId,
  type EmbedBinding,
  type EmbedBindings,
  type EmbedHostSpot,
  type EmbedSize,
  type ReportEmbedPlacement,
} from '../../../lib/embed-spots'
import { evaluateEmbedCondition } from '../../../lib/embed-visibility'
import { buildDrillHref } from '../../../lib/drill'
import { toEmbedDashboardView, type EmbedRenderDashboard, type EmbedRenderItem } from '../../../lib/embed-render'
import { GaugeTileView, MetricTileView, type GaugeView, type MetricView } from '../../../backend/reports/dashboards/[id]/TileKinds'
import { ReportResultView, readRunMeta } from './ReportResultView'
import { EmbeddedDashboard } from './EmbeddedDashboard'
import { CompactReportChart } from './CompactReportChart'
import { EmbedConfiguratorDialog } from './EmbedConfiguratorDialog'
import {
  executionResultUrl,
  executionStatusUrl,
  formatEstimate,
  completedExecutionResult,
  pollExecution,
  readExecutionResultPage,
  readRunError,
  readRunTierMeta,
  runErrorMessage,
  type ExecutionResultPage,
  type ExecutionStatusBody,
} from '../../run-result'
import { browserTimeZone } from '../../../lib/report-timezone'

/**
 * Record-page embed hosts (spec F17 + record-page embeds spec).
 *
 * One host widget renders the "Analytics" section in the host's bottom-of-page
 * spot. It makes ONE batched call to `GET /api/reports/embeds/render`,
 * evaluates every embed's visibility condition on the record the page already
 * loaded, and renders lazy cards: a card runs (interactive tier)
 * only once it scrolls into view, and a collapsed card only once expanded.
 * `InjectionSpot` does not pass its spot id to widgets, so the host is found
 * from the page's `context.resourceKind` (e.g. `customers.company`).
 *
 * Field-ACL is enforced server-side by the run routes; folder ACL and the
 * embed's `requiredFeatures` are applied by the render endpoint (hidden
 * embeds never reach the page).
 */

type EmbedRow = {
  id: string
  hostSpotId: string
  hostEntityId: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: Record<string, EmbedBinding>
  displayTitle: string | null
  position: number
  enabled: boolean
}

type ReportRunResponse = {
  mode?: string
  executionId?: string
  rows?: Array<Record<string, unknown>>
  total?: number
  meta?: unknown
  error?: { code?: string; message?: string }
}

type DashboardTileResult = {
  tileId: string
  kind?: string
  status?: 'ok' | 'too_heavy' | 'forbidden' | 'error'
  rows?: Record<string, unknown>[]
  meta?: unknown
  metric?: unknown
  gauge?: unknown
  text?: { markdown: string } | null
  error?: { code?: string; message?: string } | null
}

type DashboardRunResponse = {
  mode?: string
  tiles?: DashboardTileResult[]
  error?: { code?: string; message?: string }
}

type HostContext = {
  spotId?: string
  resourceKind?: string
  resourceId?: string
  recordId?: string
  pageContext?: { recordId?: string; entityId?: string }
}

type HostData = Record<string, unknown> | null | undefined

export type EmbedRenderResponse = {
  host: EmbedHostSpot | null
  canManage: boolean
  embeds: EmbedRenderItem[]
}

/** Resource kind of the host page (the render endpoint maps it to a declared host). */
export function resolveHostEntity(context: HostContext | undefined): string | null {
  return context?.resourceKind ?? context?.pageContext?.entityId ?? null
}

function inferRecordId(data: HostData, context: HostContext | undefined): string | null {
  for (const fromContext of [context?.pageContext?.recordId, context?.resourceId, context?.recordId]) {
    if (typeof fromContext === 'string' && fromContext.length > 0) return fromContext
  }
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  const direct = obj.id ?? obj.recordId
  if (typeof direct === 'string' && direct.length > 0) return direct
  for (const key of ['person', 'company', 'deal', 'record']) {
    const innerId = readHostRecordField(obj, `${key}.id`)
    if (typeof innerId === 'string' && innerId.length > 0) return innerId
  }
  return null
}

/** Embeds whose visibility condition matches the loaded record. */
export function filterEmbedsForRecord(embeds: readonly EmbedRenderItem[], hostData: unknown): EmbedRenderItem[] {
  return embeds.filter((embed) => evaluateEmbedCondition(embed.condition, hostData))
}

const EMBEDS_CHANGED_EVENT = 'om:reports:embeds-changed'
type EmbedsChangedDetail = { entity: string; recordId: string }

/** Every embed host of the record re-renders after the configurator saves. */
export function notifyEmbedsChanged(entity: string, recordId: string): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<EmbedsChangedDetail>(EMBEDS_CHANGED_EVENT, { detail: { entity, recordId } }))
}

/** One batched render request per host spot. */
export function useEmbedRender(entity: string | null, placement: ReportEmbedPlacement, recordId: string | null) {
  const [state, setState] = React.useState<{ loading: boolean; error: boolean; data: EmbedRenderResponse | null }>({
    loading: Boolean(entity && recordId),
    error: false,
    data: null,
  })
  const [reloadToken, setReloadToken] = React.useState(0)
  React.useEffect(() => {
    if (!entity || !recordId) {
      setState({ loading: false, error: false, data: null })
      return
    }
    let cancelled = false
    setState((prev) => ({ ...prev, loading: true, error: false }))
    const params = new URLSearchParams({ entity, placement, recordId })
    apiCall<EmbedRenderResponse>(`/api/reports/embeds/render?${params.toString()}`, undefined, {
      fallback: { host: null, canManage: false, embeds: [] },
    })
      .then((call) => {
        if (cancelled) return
        if (!call.ok || !call.result) {
          setState({ loading: false, error: true, data: null })
          return
        }
        setState({ loading: false, error: false, data: call.result })
      })
      .catch(() => {
        if (!cancelled) setState({ loading: false, error: true, data: null })
      })
    return () => { cancelled = true }
  }, [entity, placement, recordId, reloadToken])
  const reload = React.useCallback(() => setReloadToken((value) => value + 1), [])
  React.useEffect(() => {
    if (!entity || !recordId) return
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<EmbedsChangedDetail>).detail
      if (detail?.entity === entity && detail.recordId === recordId) reload()
    }
    window.addEventListener(EMBEDS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(EMBEDS_CHANGED_EVENT, onChanged)
  }, [entity, recordId, reload])
  return { ...state, reload }
}

export type RecordEmbedHostProps = {
  spotId?: string
  context?: HostContext
  data?: HostData
}

type ConfiguratorState = { open: false } | { open: true; embed: EmbedRenderItem | null }

/** Report embeds sit two per row from `xl`; dashboards and tall reports take the full width. */
export function embedSpansFullWidth(embed: Pick<EmbedRenderItem, 'artifactType' | 'size'>): boolean {
  return embed.artifactType === 'dashboard' || embed.size === 'tall'
}

/**
 * The record page's "Analytics" section, rendered in the host's bottom-of-page
 * spot (reports review feedback round 2, D-8). Managers (`reports.embed.manage`)
 * get "Customise analytics" in the section header, or a one-line empty state
 * when the page has no embeds yet; other users see nothing without embeds.
 */
export function RecordEmbedAnalyticsSection({ context, data }: RecordEmbedHostProps) {
  const t = useT()
  const entity = resolveHostEntity(context)
  const recordId = inferRecordId(data, context)
  const hostData = React.useMemo(() => withHostRecordId(data, recordId), [data, recordId])
  const render = useEmbedRender(entity, 'bottom', recordId)
  const [configurator, setConfigurator] = React.useState<ConfiguratorState>({ open: false })
  const headingId = React.useId()

  const host = render.data?.host ?? null
  const canManage = render.data?.canManage === true && host !== null
  const visible = React.useMemo(
    () => filterEmbedsForRecord(render.data?.embeds ?? [], hostData),
    [render.data?.embeds, hostData],
  )

  if (render.loading) return null
  if (render.error) {
    return (
      <div className="rounded-md border border-status-error-border bg-status-error-bg px-4 py-3 text-sm text-status-error-text">
        {t('reports.embed.error.load', 'Failed to load embeds.')}
      </div>
    )
  }
  if (!host) return null
  if (visible.length === 0 && !canManage) return null

  const customiseButton = canManage ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => setConfigurator({ open: true, embed: null })}
      data-testid="reports-embed-customise"
    >
      <Settings2 className="size-4" aria-hidden />
      <span>{t('reports.embed.customise', 'Customise analytics')}</span>
    </Button>
  ) : null

  const dialog = configurator.open ? (
    <EmbedConfiguratorDialog
      open
      host={host}
      hostData={hostData}
      embed={configurator.embed}
      onClose={() => setConfigurator({ open: false })}
      onSaved={() => {
        setConfigurator({ open: false })
        if (entity && recordId) notifyEmbedsChanged(entity, recordId)
        else render.reload()
      }}
    />
  ) : null

  if (visible.length === 0) {
    return (
      <section aria-labelledby={headingId} data-testid="reports-embed-analytics-empty">
        <h2 id={headingId} className="sr-only">{t('reports.embed.analytics', 'Analytics')}</h2>
        <EmptyState
          size="sm"
          variant="outlined"
          className="flex-row justify-between gap-3 py-3 text-left"
          title={t('reports.embed.analyticsEmpty', 'No analytics on this page yet.')}
          actions={customiseButton}
        />
        {dialog}
      </section>
    )
  }

  return (
    <section className="space-y-3" aria-labelledby={headingId} data-testid="reports-embed-analytics">
      <header className="flex items-center justify-between gap-3">
        <h2 id={headingId} className="text-base font-semibold text-foreground">{t('reports.embed.analytics', 'Analytics')}</h2>
        {customiseButton}
      </header>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {visible.map((embed) => (
          <div key={embed.id} className={embedSpansFullWidth(embed) ? 'min-w-0 xl:col-span-2' : 'min-w-0'}>
            <EmbedCard
              embedId={embed.id}
              artifactType={embed.artifactType}
              artifactId={embed.artifactId}
              paramBindings={embed.paramBindings}
              displayTitle={embed.displayTitle}
              hostData={hostData}
              preloaded={{ name: embed.artifactName, definition: embed.report?.definition ?? null }}
              dashboard={embed.dashboard}
              size={embed.size}
              defaultCollapsed={embed.collapsed}
              lazy
              onEdit={canManage ? () => setConfigurator({ open: true, embed }) : undefined}
            />
          </div>
        ))}
      </div>
      {dialog}
    </section>
  )
}

export default function RecordEmbedHostWidget(props: RecordEmbedHostProps) {
  return <RecordEmbedAnalyticsSection {...props} />
}

export type EmbedCardProps = {
  /** Saved embed row id; sent with the run so the server validates the record-field bindings. */
  embedId?: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: EmbedBindings
  displayTitle: string | null
  hostData: unknown
  /** Render without the card frame, for hosts that already frame it (dashboard tiles). */
  bare?: boolean
  /** Re-runs the artifact whenever it changes. */
  refreshToken?: number
  onRunningChange?: (running: boolean) => void
  /** Artifact name + definition the render endpoint already returned (skips the artifact lookup). */
  preloaded?: { name: string; definition: ReportDefinition | null }
  /** Dashboard tile layout from the render endpoint: renders the read-only grid with per-tile runs. */
  dashboard?: EmbedRenderDashboard | null
  size?: EmbedSize
  /** Collapsed cards do not run until expanded. */
  defaultCollapsed?: boolean
  /** Run only once the card scrolls into view. */
  lazy?: boolean
  onEdit?: () => void
  /** Row height of the dashboard grid (home widget: taller rows than record pages). */
  dashboardRowHeight?: number
}

type DashboardListItem = { id?: string; name?: string; layout?: unknown; parameters?: unknown }
type ReportListItem = { name?: string; definition?: ReportDefinition | null }

/**
 * Tile layout of a dashboard rendered outside the embed render endpoint (home
 * widgets, configurator preview): the dashboard row plus the name and
 * definition of each tile report the viewer can open. `dashboard` stays null
 * when the layout cannot be read, so the caller falls back to a plain run.
 */
function useDashboardLayout(dashboardId: string | null): { loading: boolean; dashboard: EmbedRenderDashboard | null } {
  const [state, setState] = React.useState<{ id: string | null; dashboard: EmbedRenderDashboard | null }>({ id: null, dashboard: null })
  React.useEffect(() => {
    if (!dashboardId) return
    let cancelled = false
    async function load(id: string) {
      const call = await apiCall<{ items?: DashboardListItem[] }>(
        `/api/reports/dashboards?id=${encodeURIComponent(id)}&pageSize=1`,
        undefined,
        { fallback: { items: [] } },
      )
      const item = call.ok && Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
      const view = item && item.layout && typeof item.layout === 'object'
        ? toEmbedDashboardView({ id, name: item.name ?? '', parametersJson: item.parameters, layoutJson: item.layout })
        : null
      if (!view || view.tiles.length === 0) {
        if (!cancelled) setState({ id, dashboard: null })
        return
      }
      const reportIds = Array.from(new Set(view.tiles.map((tile) => tile.reportId).filter((reportId): reportId is string => Boolean(reportId))))
      const loaded = await Promise.all(reportIds.map(async (reportId) => {
        const reportCall = await apiCall<{ items?: ReportListItem[] }>(
          `/api/reports/reports?id=${encodeURIComponent(reportId)}&pageSize=1`,
          undefined,
          { fallback: { items: [] } },
        )
        const report = reportCall.ok && Array.isArray(reportCall.result?.items) ? reportCall.result!.items![0] : undefined
        return report ? [reportId, { name: report.name ?? '', definition: report.definition ?? null }] as const : null
      }))
      const reports: EmbedRenderDashboard['reports'] = {}
      for (const entry of loaded) if (entry) reports[entry[0]] = entry[1]
      if (!cancelled) setState({ id, dashboard: { ...view, reports } })
    }
    load(dashboardId).catch(() => {
      if (!cancelled) setState({ id: dashboardId, dashboard: null })
    })
    return () => { cancelled = true }
  }, [dashboardId])
  if (!dashboardId) return { loading: false, dashboard: null }
  return { loading: state.id !== dashboardId, dashboard: state.id === dashboardId ? state.dashboard : null }
}

/** True once the element has intersected the viewport (always true without `IntersectionObserver`). */
function useSeenOnce<T extends Element>(enabled: boolean): [React.RefCallback<T>, boolean] {
  const [seen, setSeen] = React.useState(!enabled)
  const observerRef = React.useRef<IntersectionObserver | null>(null)
  const ref = React.useCallback((node: T | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!node || seen) return
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true)
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setSeen(true)
        observer.disconnect()
      }
    }, { rootMargin: '200px' })
    observer.observe(node)
    observerRef.current = observer
  }, [seen])
  React.useEffect(() => () => observerRef.current?.disconnect(), [])
  return [ref, seen]
}

const SIZE_MAX_ROWS: Record<EmbedSize, number> = { compact: 5, normal: 25, tall: 50 }

/**
 * One embed rendered against a host record. Also used by the configurator
 * preview and the home-dashboard "Report" widget.
 */
export function EmbedCard({
  embedId,
  artifactType,
  artifactId,
  paramBindings,
  displayTitle,
  hostData,
  bare = false,
  refreshToken = 0,
  onRunningChange,
  preloaded,
  dashboard,
  size = 'normal',
  defaultCollapsed = false,
  lazy = false,
  onEdit,
  dashboardRowHeight,
}: EmbedCardProps) {
  const t = useT()
  const tRef = React.useRef(t)
  React.useEffect(() => { tRef.current = t }, [t])
  const onRunningChangeRef = React.useRef(onRunningChange)
  React.useEffect(() => { onRunningChangeRef.current = onRunningChange }, [onRunningChange])

  const params = React.useMemo(() => resolveEmbedParams(paramBindings, hostData), [paramBindings, hostData])
  const paramsKey = JSON.stringify(params)
  const missingBindings = React.useMemo(() => findMissingEmbedBindings(paramBindings, hostData), [paramBindings, hostData])
  const missingKey = missingBindings.join(',')
  const [collapsed, setCollapsed] = React.useState(defaultCollapsed)
  const [observeRef, seen] = useSeenOnce<HTMLElement>(lazy)
  const [localRefresh, setLocalRefresh] = React.useState(0)
  const [result, setResult] = React.useState<ReportRunResponse | DashboardRunResponse | null>(null)
  const [definition, setDefinition] = React.useState<ReportDefinition | null>(preloaded?.definition ?? null)
  const [artifactName, setArtifactName] = React.useState<string | null>(preloaded?.name ?? null)
  const [isRunning, setIsRunning] = React.useState(true)
  const [runError, setRunError] = React.useState<string | null>(null)
  const [tooHeavy, setTooHeavy] = React.useState<{ estimateRows: number | null } | null>(null)
  const [backgroundToken, setBackgroundToken] = React.useState(0)
  const [asOf, setAsOf] = React.useState<string | null>(null)

  const active = seen && !collapsed
  const loadedDashboard = useDashboardLayout(artifactType === 'dashboard' && !dashboard ? artifactId : null)
  const gridDashboard = dashboard ?? loadedDashboard.dashboard
  const usesTileGrid = artifactType === 'dashboard' && (Boolean(gridDashboard) || loadedDashboard.loading)
  const hasPreloaded = Boolean(preloaded)

  React.useEffect(() => {
    if (hasPreloaded) return
    let cancelled = false
    async function loadArtifact() {
      const listUrl = artifactType === 'dashboard' ? '/api/reports/dashboards' : '/api/reports/reports'
      const call = await apiCall<{ items?: Array<{ name?: string; definition?: ReportDefinition | null }> }>(
        `${listUrl}?id=${encodeURIComponent(artifactId)}&pageSize=1`,
        undefined,
        { fallback: { items: [] } },
      )
      if (cancelled || !call.ok) return
      const item = Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
      setArtifactName(item?.name ?? null)
      setDefinition(item?.definition ?? null)
    }
    loadArtifact().catch(() => undefined)
    return () => { cancelled = true }
  }, [artifactId, artifactType, hasPreloaded])

  React.useEffect(() => {
    if (!preloaded) return
    setArtifactName(preloaded.name)
    setDefinition(preloaded.definition)
  }, [preloaded?.name, preloaded?.definition])

  React.useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const runInBackground = backgroundToken > 0
    if (missingKey || !active || usesTileGrid) {
      setIsRunning(false)
      onRunningChangeRef.current?.(false)
      if (missingKey) {
        setResult(null)
        setRunError(null)
      }
      return
    }
    async function run() {
      setIsRunning(true)
      onRunningChangeRef.current?.(true)
      setRunError(null)
      setTooHeavy(null)
      const url = artifactType === 'dashboard'
        ? `/api/reports/dashboards/${encodeURIComponent(artifactId)}/run`
        : `/api/reports/reports/${encodeURIComponent(artifactId)}/run`
      try {
        const call = await apiCall<ReportRunResponse | DashboardRunResponse>(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            params: JSON.parse(paramsKey) as Record<string, unknown>,
            mode: runInBackground && artifactType === 'report' ? 'async' : 'sync',
            tier: 'interactive',
            timeZone: browserTimeZone(),
            ...(embedId ? { embedId } : {}),
          }),
          signal: controller.signal,
        })
        if (cancelled) return
        if (!call.ok) {
          const code = (call.result as { error?: { code?: string } } | null)?.error?.code
          const known = runErrorMessage(readRunError(call.result), tRef.current)
          setRunError(code === 'REPORT_FIELD_ACL_DENIED'
            ? tRef.current('reports.embed.error.fieldAcl', 'Insufficient access to render this embed.')
            : known ?? tRef.current('reports.embed.error.run', 'Failed to render embed.'))
          return
        }
        const body = call.result as ReportRunResponse | null
        const tierMeta = readRunTierMeta(body)
        if (tierMeta.status === 'too_heavy') {
          setTooHeavy({ estimateRows: tierMeta.estimateRows })
          return
        }
        setAsOf(tierMeta.asOf)
        if (body?.mode === 'async' && typeof body.executionId === 'string') {
          const settled = await pollExecution(body.executionId, {
            fetchStatus: async (id) => {
              const status = await apiCall<ExecutionStatusBody>(executionStatusUrl(id), { signal: controller.signal })
              return { ok: status.ok, body: status.result ?? null }
            },
            fetchResult: async (id) => {
              const page = await apiCall<ExecutionResultPage>(executionResultUrl(id), { signal: controller.signal })
              return page.ok ? readExecutionResultPage(page.result) : null
            },
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            isCancelled: () => cancelled,
          })
          if (cancelled || settled.status === 'aborted') return
          if (settled.status !== 'completed') {
            setRunError(tRef.current('reports.embed.error.run', 'Failed to render embed.'))
            return
          }
          setResult(completedExecutionResult(settled) as ReportRunResponse)
          return
        }
        setResult(call.result ?? null)
      } catch (err) {
        if (cancelled || controller.signal.aborted) return
        setRunError(err instanceof Error ? err.message : tRef.current('reports.embed.error.run', 'Failed to render embed.'))
      } finally {
        if (!cancelled) {
          setIsRunning(false)
          onRunningChangeRef.current?.(false)
        }
      }
    }
    run()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [active, artifactId, artifactType, embedId, missingKey, paramsKey, refreshToken, localRefresh, backgroundToken, usesTileGrid])

  const title = displayTitle || artifactName || t('reports.embed.fallbackTitle', 'Embedded report')
  const openHref = artifactType === 'dashboard'
    ? `/backend/reports/dashboards/${encodeURIComponent(artifactId)}`
    : buildDrillHref(artifactId, [], params)
  const formattedAsOf = asOf ? new Date(asOf).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : null
  const reportRows = result && 'rows' in result && Array.isArray(result.rows) ? result.rows : null

  const body = () => {
    if (missingBindings.length > 0) {
      return (
        <div className="space-y-1" data-testid="reports-embed-binding-missing">
          <p className="text-sm text-muted-foreground">{t('reports.embed.noDataForRecord', 'No data for this record.')}</p>
          <p className="text-xs text-muted-foreground">
            {t('reports.embed.bindingMissing', 'This record has no value for: {parameters}.', { parameters: missingBindings.join(', ') })}
          </p>
        </div>
      )
    }
    if (collapsed) return null
    if (usesTileGrid) {
      return seen && gridDashboard ? (
        <EmbeddedDashboard
          dashboard={gridDashboard}
          embedId={embedId}
          params={params}
          refreshToken={refreshToken + localRefresh}
          {...(dashboardRowHeight ? { rowHeight: dashboardRowHeight } : {})}
        />
      ) : (
        <Skeleton className="h-24 w-full" />
      )
    }
    if (!seen || (isRunning && !result)) {
      return (
        <div className="flex flex-col gap-2 py-2" aria-busy="true">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className={size === 'compact' ? 'h-16 w-full' : 'h-32 w-full'} />
        </div>
      )
    }
    if (isRunning) {
      return (
        <div className="flex items-center justify-center py-6">
          <Spinner className="size-5" />
        </div>
      )
    }
    if (tooHeavy) {
      return (
        <Alert status="warning" size="sm" data-testid="reports-embed-too-heavy">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {tooHeavy.estimateRows
                ? t('reports.tiers.tooHeavyEstimate', 'This report is too heavy to show here (~{rows} records).', { rows: formatEstimate(tooHeavy.estimateRows) ?? '' })
                : t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')}
            </span>
            {artifactType === 'report' ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setBackgroundToken((value) => value + 1)}>
                {t('reports.tiers.runInBackground', 'Run in background')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      )
    }
    if (runError) {
      return (
        <div className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
          {runError}
        </div>
      )
    }
    if (size === 'compact' && artifactType === 'report' && reportRows) {
      return (
        <CompactReportChart
          rows={reportRows}
          total={result && 'total' in result && typeof result.total === 'number' ? result.total : reportRows.length}
          meta={readRunMeta((result as ReportRunResponse).meta)}
          definition={definition}
          viewHref={openHref}
        />
      )
    }
    return <EmbedBody result={result} definition={definition} maxRows={SIZE_MAX_ROWS[size]} />
  }

  const toggleLabel = collapsed ? t('reports.embed.expand', 'Expand') : t('reports.embed.collapse', 'Collapse')

  return (
    <article
      ref={observeRef}
      className={bare ? undefined : 'rounded-md border border-border bg-card p-4'}
      data-testid="reports-embed-card"
      data-embed-id={embedId}
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <header className={collapsed && missingBindings.length === 0 ? 'flex items-center justify-between gap-3' : 'mb-3 flex items-center justify-between gap-3'}>
        <div className="flex min-w-0 items-center gap-1">
          {lazy ? (
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              aria-label={toggleLabel}
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((value) => !value)}
              data-testid="reports-embed-toggle"
            >
              {collapsed ? <ChevronRight className="size-4" aria-hidden /> : <ChevronDown className="size-4" aria-hidden />}
            </IconButton>
          ) : null}
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-foreground">{title}</h3>
            {formattedAsOf && !collapsed ? (
              <p className="text-xs text-muted-foreground">{t('reports.embed.asOf', 'As of {time}', { time: formattedAsOf })}</p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {lazy && !collapsed && missingBindings.length === 0 ? (
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('reports.embed.refresh', 'Refresh')}
              onClick={() => setLocalRefresh((value) => value + 1)}
              disabled={isRunning}
            >
              <RotateCw className="size-4" aria-hidden />
            </IconButton>
          ) : null}
          {onEdit ? (
            <IconButton type="button" variant="ghost" size="sm" aria-label={t('reports.embed.edit', 'Edit embed')} onClick={onEdit}>
              <Pencil className="size-4" aria-hidden />
            </IconButton>
          ) : null}
          <Link href={openHref} className="text-xs text-muted-foreground hover:text-foreground hover:underline">
            {artifactType === 'dashboard'
              ? t('reports.embed.openDashboard', 'Open dashboard')
              : t('reports.embed.openReport', 'Open report')}
          </Link>
        </div>
      </header>
      {body()}
    </article>
  )
}

function EmbedBody({ result, definition, maxRows }: { result: ReportRunResponse | DashboardRunResponse | null; definition: ReportDefinition | null; maxRows?: number }) {
  const t = useT()
  if (!result) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }
  if ('rows' in result && Array.isArray(result.rows)) {
    return <ReportResultView rows={result.rows} meta={readRunMeta(result.meta)} definition={definition} maxRows={maxRows} />
  }
  const tiles = 'tiles' in result && Array.isArray(result.tiles) ? result.tiles : []
  if (tiles.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }
  return (
    <div className="space-y-3">
      {tiles.map((tile) => {
        const status = tile.status ?? (tile.error ? (tile.error.code === 'forbidden' ? 'forbidden' : 'error') : 'ok')
        if (status !== 'ok') {
          return (
            <div key={tile.tileId} className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
              {status === 'forbidden'
                ? t('reports.run.errors.forbidden', 'You do not have access to this report.')
                : status === 'too_heavy'
                  ? t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')
                  : tile.error?.message ?? t('reports.embed.error.run', 'Failed to render embed.')}
            </div>
          )
        }
        if (tile.kind === 'text') return null
        if (tile.kind === 'metric' && tile.metric) return <MetricTileView key={tile.tileId} metric={tile.metric as MetricView} />
        if (tile.kind === 'gauge' && tile.gauge) return <GaugeTileView key={tile.tileId} gauge={tile.gauge as GaugeView} />
        return <ReportResultView key={tile.tileId} rows={tile.rows ?? []} meta={readRunMeta(tile.meta)} />
      })}
    </div>
  )
}

export type { EmbedRow }
export { inferRecordId }
export type { ChartSpec }
