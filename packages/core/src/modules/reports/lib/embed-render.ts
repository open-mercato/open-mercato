import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { dashboardLayoutSchema } from '../data/validators'
import { readParameterDefs, type EmbedBindings, type EmbedHostSpot, type EmbedSize, type ReportEmbedPlacement } from './embed-spots'
import { passesEmbedFeatureRule, readEmbedVisibility, type EmbedCondition } from './embed-visibility'
import type { LayoutRect } from './dashboard-layout'

/**
 * Batched render payload of one embed host spot (record-page embeds spec §4).
 *
 * `GET /api/reports/embeds/render` returns, in one call, every embed of a spot
 * the viewer may see, with what a card needs to render without further
 * requests: title, placement, size, collapsed default, the artifact's name,
 * the report definition (chart config, columns) or the dashboard's tile layout
 * with its reports' definitions, the bindings and the visibility condition.
 * The card itself runs lazily (`interactive` tier) when it becomes visible.
 *
 * Embeds hidden by `visibility.requiredFeatures` or whose artifact the viewer
 * cannot open (folder ACL) are dropped — never rendered as error cards.
 */

export type EmbedRenderSource = {
  id: string
  hostSpotId: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindingsJson: unknown
  displayTitle?: string | null
  position: number
  placement?: string | null
  size?: string | null
  collapsed?: boolean | null
  visibilityJson?: unknown
  enabled: boolean
  updatedAt?: Date | null
}

export type EmbedRenderReport = {
  id: string
  name: string
  definition: ReportDefinition | null
  parameters: ParameterDef[]
  datasetId: string | null
}

export type EmbedRenderDashboardTile = {
  id: string
  kind: string
  reportId: string | null
  title: string | null
  mode: string
  x: number
  y: number
  w: number
  h: number
  text: { markdown: string } | null
}

export type EmbedRenderDashboard = {
  id: string
  name: string
  parameters: ParameterDef[]
  grid: { cols: number; rowHeight: number; gap: number }
  tiles: EmbedRenderDashboardTile[]
  /** Tablet / phone layouts the editor stored; derived by reflow when absent. */
  breakpoints?: { md?: LayoutRect[]; sm?: LayoutRect[] }
  /** Definitions of the tile reports the viewer can open, keyed by report id. */
  reports: Record<string, { name: string; definition: ReportDefinition | null }>
}

export type EmbedRenderItem = {
  id: string
  title: string
  displayTitle: string | null
  placement: ReportEmbedPlacement
  size: EmbedSize
  collapsed: boolean
  position: number
  artifactType: 'report' | 'dashboard'
  artifactId: string
  artifactName: string
  paramBindings: EmbedBindings
  condition: EmbedCondition | null
  report: EmbedRenderReport | null
  dashboard: EmbedRenderDashboard | null
  /** Optimistic-lock version for edits from the record page. */
  updatedAt: string | null
}

export type EmbedRenderArtifactLoader = {
  loadReport(id: string): Promise<{ report: EmbedRenderReport; canView: boolean } | null>
  loadDashboard(id: string): Promise<{
    dashboard: { id: string; name: string; parametersJson: unknown; layoutJson: unknown }
    canView: boolean
  } | null>
}

const PLACEMENTS: readonly ReportEmbedPlacement[] = ['bottom']
const SIZES: readonly EmbedSize[] = ['compact', 'normal', 'tall']

export function readEmbedPlacement(raw: unknown): ReportEmbedPlacement {
  return PLACEMENTS.includes(raw as ReportEmbedPlacement) ? (raw as ReportEmbedPlacement) : 'bottom'
}

export function readEmbedSize(raw: unknown): EmbedSize {
  return SIZES.includes(raw as EmbedSize) ? (raw as EmbedSize) : 'normal'
}

/** Does the stored embed belong to this host (canonical id or an alias)? */
export function embedBelongsToHost(embed: Pick<EmbedRenderSource, 'hostSpotId'>, host: EmbedHostSpot): boolean {
  return embed.hostSpotId === host.spotId || host.aliases.includes(embed.hostSpotId)
}

/** Tile layout of a stored dashboard as embeds render it (`null` when the stored layout is invalid). */
export function toEmbedDashboardView(
  dashboard: { id: string; name: string; parametersJson: unknown; layoutJson: unknown },
): Omit<EmbedRenderDashboard, 'reports'> | null {
  const parsed = dashboardLayoutSchema.safeParse(dashboard.layoutJson ?? { tiles: [] })
  if (!parsed.success) return null
  return {
    id: dashboard.id,
    name: dashboard.name,
    parameters: readParameterDefs(dashboard.parametersJson),
    grid: { cols: parsed.data.grid.cols, rowHeight: parsed.data.grid.rowHeight, gap: parsed.data.grid.gap },
    ...(parsed.data.breakpoints ? { breakpoints: parsed.data.breakpoints } : {}),
    tiles: parsed.data.tiles.map((tile) => ({
      id: tile.id,
      kind: tile.kind,
      reportId: tile.reportId ?? null,
      title: tile.title ?? null,
      mode: tile.mode,
      x: tile.x,
      y: tile.y,
      w: tile.w,
      h: tile.h,
      text: tile.kind === 'text' && tile.text ? { markdown: tile.text.markdown } : null,
    })),
  }
}

/**
 * Filter and shape the embeds of one host spot for the viewer. Artifact
 * loads are memoized per id, so N embeds of the same report cost one lookup.
 */
export async function buildEmbedRenderItems(input: {
  embeds: readonly EmbedRenderSource[]
  host: EmbedHostSpot
  placement?: ReportEmbedPlacement | null
  hasFeature: (feature: string) => boolean
  loader: EmbedRenderArtifactLoader
}): Promise<EmbedRenderItem[]> {
  const reportCache = new Map<string, ReturnType<EmbedRenderArtifactLoader['loadReport']>>()
  const loadReport = (id: string) => {
    let cached = reportCache.get(id)
    if (!cached) {
      cached = input.loader.loadReport(id)
      reportCache.set(id, cached)
    }
    return cached
  }

  const candidates = input.embeds
    .filter((embed) => embed.enabled && embedBelongsToHost(embed, input.host))
    .filter((embed) => !input.placement || readEmbedPlacement(embed.placement) === input.placement)
    .filter((embed) => input.host.placements[readEmbedPlacement(embed.placement)] !== undefined)
    .sort((left, right) => left.position - right.position)

  const items: EmbedRenderItem[] = []
  for (const embed of candidates) {
    const visibility = readEmbedVisibility(embed.visibilityJson)
    if (!passesEmbedFeatureRule(visibility, input.hasFeature)) continue
    const base = {
      id: embed.id,
      displayTitle: embed.displayTitle ?? null,
      placement: readEmbedPlacement(embed.placement),
      size: readEmbedSize(embed.size),
      collapsed: embed.collapsed === true,
      position: embed.position,
      artifactType: embed.artifactType,
      artifactId: embed.artifactId,
      paramBindings: (embed.paramBindingsJson as EmbedBindings | null) ?? {},
      condition: visibility.condition ?? null,
      updatedAt: embed.updatedAt ? embed.updatedAt.toISOString() : null,
    }
    if (embed.artifactType === 'report') {
      const loaded = await loadReport(embed.artifactId)
      if (!loaded?.canView) continue
      items.push({
        ...base,
        title: embed.displayTitle || loaded.report.name,
        artifactName: loaded.report.name,
        report: loaded.report,
        dashboard: null,
      })
      continue
    }
    const loaded = await input.loader.loadDashboard(embed.artifactId)
    if (!loaded?.canView) continue
    const view = toEmbedDashboardView(loaded.dashboard)
    if (!view) continue
    const reports: EmbedRenderDashboard['reports'] = {}
    for (const reportId of new Set(view.tiles.map((tile) => tile.reportId).filter((id): id is string => !!id))) {
      const tileReport = await loadReport(reportId)
      if (tileReport?.canView) reports[reportId] = { name: tileReport.report.name, definition: tileReport.report.definition }
    }
    items.push({
      ...base,
      title: embed.displayTitle || loaded.dashboard.name,
      artifactName: loaded.dashboard.name,
      report: null,
      dashboard: { ...view, reports },
    })
  }
  return items
}
