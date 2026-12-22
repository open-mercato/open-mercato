"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import type { EmbedRenderDashboard, EmbedRenderDashboardTile } from '../../../lib/embed-render'
import { BREAKPOINT_COLS, resolveBreakpointLayout, type DashboardBreakpoint, type LayoutRect } from '../../../lib/dashboard-layout'
import { useDashboardTiles, type TileState } from '../../../backend/reports/dashboards/[id]/useDashboardTiles'
import { GaugeTileView, MarkdownView, MetricTileView, TileBody, type GaugeView, type MetricView, type TileFit } from '../../../backend/reports/dashboards/[id]/TileKinds'
import { embeddedBreakpointForWidth, valueTextClassForHeight } from '../../../backend/reports/dashboards/[id]/grid'
import { useElementSize } from '../../../backend/reports/dashboards/[id]/useElementSize'
import { ReportResultView, readRunMeta } from './ReportResultView'

/** Record-page grids are narrow: rows are a fixed fraction of the dashboard row height. */
export const EMBED_ROW_HEIGHT = 36

export type EmbeddedDashboardLayout = {
  breakpoint: DashboardBreakpoint
  cols: number
  tiles: Array<EmbedRenderDashboardTile & LayoutRect>
}

/**
 * Layout of an embedded dashboard for the width it has (reports review
 * feedback round 2, #14): the dashboard's own breakpoint layouts (stored or
 * reflowed `lg` / `md` / `sm`), picked by the measured container width with
 * the embedded thresholds, so tiles sit side by side as on the dashboard page.
 */
export function embeddedDashboardLayout(dashboard: Pick<EmbedRenderDashboard, 'grid' | 'tiles' | 'breakpoints'>, width: number): EmbeddedDashboardLayout {
  const breakpoint = embeddedBreakpointForWidth(width)
  const cols = breakpoint === 'lg' ? Math.max(1, dashboard.grid.cols) : BREAKPOINT_COLS[breakpoint]
  const rects = resolveBreakpointLayout(dashboard.tiles, breakpoint, dashboard.breakpoints)
  const byId = new Map(dashboard.tiles.map((tile) => [tile.id, tile]))
  const tiles: EmbeddedDashboardLayout['tiles'] = []
  for (const rect of rects) {
    const tile = byId.get(rect.id)
    if (!tile) continue
    const w = Math.max(1, Math.min(rect.w, cols))
    tiles.push({ ...tile, x: Math.min(Math.max(0, rect.x), cols - w), y: Math.max(0, rect.y), w, h: Math.max(1, rect.h) })
  }
  tiles.sort((left, right) => left.y - right.y || left.x - right.x)
  return { breakpoint, cols, tiles }
}

function embeddedTileFit(tile: EmbedRenderDashboardTile, dashboard: EmbedRenderDashboard): TileFit {
  if (tile.kind === 'metric' || tile.kind === 'gauge') return 'scale'
  if (tile.kind !== 'report') return 'scroll'
  const definition = tile.reportId ? dashboard.reports[tile.reportId]?.definition : null
  return definition?.type === 'chart' && tile.mode !== 'summary' ? 'chart' : 'scroll'
}

/**
 * Read-only dashboard grid inside a record-page card or a home-screen widget:
 * the dashboard's own grid layout for the measured width, tile titles and
 * content fitted to each tile, each tile fetched through the per-tile endpoint
 * (visible tiles first, three in flight) with the bound parameters and
 * `embedId`, in the `interactive` tier.
 */
export function EmbeddedDashboard({
  dashboard,
  embedId,
  params,
  refreshToken = 0,
  rowHeight = EMBED_ROW_HEIGHT,
}: {
  dashboard: EmbedRenderDashboard
  embedId?: string
  params: Record<string, unknown>
  refreshToken?: number
  /** Grid row height in px (record pages use compact rows; the home widget taller ones). */
  rowHeight?: number
}) {
  const t = useT()
  const [containerRef, size] = useElementSize<HTMLDivElement>()
  const runTiles = React.useMemo(() => dashboard.tiles.filter((tile) => tile.kind !== 'text'), [dashboard.tiles])
  const tileIds = React.useMemo(() => runTiles.map((tile) => tile.id), [runTiles])
  const run = React.useMemo(() => ({ params, filters: {}, viewAsUserId: null, embedId: embedId ?? null }), [params, embedId])
  const tiles = useDashboardTiles({ dashboardId: dashboard.id, tileIds, run, refreshIntervalMinutes: null })
  const lastRefresh = React.useRef(refreshToken)
  React.useEffect(() => {
    if (refreshToken === lastRefresh.current) return
    lastRefresh.current = refreshToken
    tiles.refresh()
  }, [refreshToken, tiles])

  const layout = React.useMemo(() => embeddedDashboardLayout(dashboard, size.width), [dashboard, size.width])
  if (layout.tiles.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }
  return (
    <div
      ref={containerRef}
      className="grid gap-2"
      style={{ gridTemplateColumns: `repeat(${layout.cols}, minmax(0, 1fr))`, gridAutoRows: `${rowHeight}px` }}
      data-testid="reports-embed-dashboard"
      data-breakpoint={layout.breakpoint}
    >
      {layout.tiles.map((tile) => (
        <section
          key={tile.id}
          ref={tile.kind === 'text' ? undefined : tiles.registerTile(tile.id)}
          className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-border bg-background"
          style={{ gridColumn: `${tile.x + 1} / span ${tile.w}`, gridRow: `${tile.y + 1} / span ${tile.h}` }}
          data-testid="reports-embed-dashboard-tile"
          data-tile-id={tile.id}
        >
          {tile.title || (tile.reportId && dashboard.reports[tile.reportId]) ? (
            <h4 className="truncate border-b border-border px-2 py-1 text-xs font-medium text-foreground">
              {tile.title || dashboard.reports[tile.reportId ?? '']?.name}
            </h4>
          ) : null}
          <TileBody fit={embeddedTileFit(tile, dashboard)} className="px-2 py-1">
            {(body) => <EmbeddedTileBody tile={tile} state={tiles.states.get(tile.id)} dashboard={dashboard} bodyHeight={body.height} />}
          </TileBody>
        </section>
      ))}
    </div>
  )
}

function EmbeddedTileBody({
  tile,
  state,
  dashboard,
  bodyHeight,
}: {
  tile: EmbedRenderDashboardTile
  state: TileState | undefined
  dashboard: EmbedRenderDashboard
  bodyHeight: number
}) {
  const t = useT()
  if (tile.kind === 'text') {
    return tile.text?.markdown ? <MarkdownView source={tile.text.markdown} /> : null
  }
  const result = state?.result ?? null
  if (!result) {
    return (
      <div className="flex h-full flex-col gap-2 py-1" aria-busy="true">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-full min-h-8 w-full" />
      </div>
    )
  }
  if (result.status === 'forbidden') {
    return <p className="text-xs text-muted-foreground">{t('reports.run.errors.forbidden', 'You do not have access to this report.')}</p>
  }
  if (result.status === 'too_heavy') {
    return <p className="text-xs text-muted-foreground">{t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')}</p>
  }
  if (result.status === 'error') {
    return <p className="text-xs text-status-error-text">{result.error?.message ?? t('reports.dashboards.detail.tiles.error', 'Failed to render tile.')}</p>
  }
  if (tile.kind === 'metric' && result.metric) return <MetricTileView metric={result.metric as MetricView} valueClassName={valueTextClassForHeight(bodyHeight)} />
  if (tile.kind === 'gauge' && result.gauge) return <GaugeTileView gauge={result.gauge as GaugeView} valueClassName={valueTextClassForHeight(bodyHeight, 'text-2xl')} />
  const definition = tile.reportId ? dashboard.reports[tile.reportId]?.definition ?? null : null
  const summaryMode = tile.mode === 'summary' || tile.kind === 'record_list'
  return (
    <ReportResultView
      rows={result.rows ?? []}
      meta={readRunMeta(result.meta)}
      definition={summaryMode && definition?.type === 'chart' ? null : definition}
      preferTable={summaryMode}
      maxRows={10}
      compact
      chartHeight={bodyHeight > 0 ? bodyHeight : undefined}
      valueClassName={valueTextClassForHeight(bodyHeight, 'text-2xl')}
    />
  )
}

export default EmbeddedDashboard
