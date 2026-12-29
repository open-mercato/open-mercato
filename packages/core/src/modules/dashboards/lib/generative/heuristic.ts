import { CUSTOM_METRIC_WIDGET_ID, SECTION_HEADER_WIDGET_ID, composeHeuristically, heuristicViewName, type ComposerWidget } from '../compose'
import type { GenerativeSpec } from './catalog'

const INSIGHTS_WIDGET_ID = 'dashboards.analytics.aiInsights'

const EXCLUDED_WIDGETS: ReadonlySet<string> = new Set([CUSTOM_METRIC_WIDGET_ID, SECTION_HEADER_WIDGET_ID, 'dashboards.brief', 'dashboards.generated'])

/**
 * Deterministic canvas for tenants without an AI provider: the keyword composer picks the
 * widgets, the KPI tiles go into a wide grid first and the remaining widgets follow in a
 * two-column grid, all under one section named after the goal.
 */
export function buildHeuristicSpec(goal: string, widgets: ComposerWidget[]): GenerativeSpec {
  const eligible = widgets.filter((widget) => !EXCLUDED_WIDGETS.has(widget.id))
  const proposal = composeHeuristically(goal, eligible)
  const byId = new Map(eligible.map((widget) => [widget.id, widget]))
  const picked = proposal.items.map((item) => byId.get(item.widgetId)).filter((widget): widget is ComposerWidget => !!widget)
  if (picked.length === 0) return { root: '', elements: {} }

  const tiles = picked.filter((widget) => widget.visualization === 'kpi')
  // The insights widget opens with the same four numbers, so next to two or more KPI tiles it only repeats them.
  const rest = picked.filter((widget) => widget.visualization !== 'kpi' && !(tiles.length >= 2 && widget.id === INSIGHTS_WIDGET_ID))
  const elements: GenerativeSpec['elements'] = {}
  const sectionChildren: string[] = []

  const addWidgets = (list: ComposerWidget[], gridKey: string, columns: number) => {
    if (list.length === 0) return
    const keys = list.map((widget, index) => {
      const key = `${gridKey}-${index + 1}`
      elements[key] = { type: 'Widget', props: { widgetId: widget.id }, children: [] }
      return key
    })
    elements[gridKey] = { type: 'Grid', props: { columns }, children: keys }
    sectionChildren.push(gridKey)
  }

  addWidgets(tiles, 'tiles', Math.min(4, Math.max(2, tiles.length)))
  addWidgets(rest, 'blocks', 2)

  const title = goal.trim().slice(0, 120) || heuristicViewName(goal)
  elements.root = { type: 'Section', props: { title }, children: sectionChildren }
  return { root: 'root', elements }
}

/** Serializes a complete spec as the JSONL patch stream the client already knows how to consume. */
export function specToPatchLines(spec: GenerativeSpec): string {
  const lines = [JSON.stringify({ op: 'add', path: '/root', value: spec.root })]
  for (const [key, element] of Object.entries(spec.elements)) {
    lines.push(JSON.stringify({ op: 'add', path: `/elements/${key}`, value: element }))
  }
  return `${lines.join('\n')}\n`
}
