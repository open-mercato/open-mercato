import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type {
  DashboardLayoutItem,
  DashboardWidgetIntent,
  DashboardWidgetMetadata,
  DashboardWidgetPlacement,
  DashboardWidgetSize,
} from '@open-mercato/shared/modules/dashboard/widgets'
import { dashboardWidgetSizeSchema } from '../data/validators'

export const MAX_COMPOSED_ITEMS = 12
export const MAX_COMPOSED_KPIS = 4
export const CUSTOM_METRIC_WIDGET_ID = 'dashboards.analytics.customMetric'
export const SECTION_HEADER_WIDGET_ID = 'dashboards.layout.sectionHeader'

/** The part of a widget the composer may see: identity, purpose and composition hints. */
/** Demo widgets of the example module are scaffolding for developers; they never belong in a composed view. */
export function isComposableWidgetId(id: string): boolean {
  return !id.startsWith('example.')
}

export type ComposerWidget = {
  id: string
  title: string
  description: string | null
  visualization: DashboardWidgetMetadata['visualization'] | null
  defaultSize: DashboardWidgetSize
  supportsMultipleInstances: boolean
  intent: DashboardWidgetIntent | null
  /** Title and description in the caller's locale, when the module ships them; lets the keyword fallback match non-English goals. */
  localizedTitle?: string | null
  localizedDescription?: string | null
}

type TranslateWithFallback = (key: string, fallback?: string) => string

/** Mirrors the client's widget text lookup (`<module>.widgets.<name>.<field>`, `<id>.<field>`, `dashboard.widgets.<id>.<field>`). */
export function resolveLocalizedWidgetText(widgetId: string, field: 'title' | 'description', translate: TranslateWithFallback): string | null {
  const keys = [`${widgetId}.${field}`, `dashboard.widgets.${widgetId}.${field}`]
  if (widgetId.includes('.')) {
    const parts = widgetId.split('.')
    const last = parts.pop()
    keys.unshift(`${parts.join('.')}.widgets.${last}.${field}`)
  }
  for (const key of keys) {
    const translated = translate(key, key)
    if (translated && translated !== key) return translated
  }
  return null
}

export function toComposerWidget(meta: DashboardWidgetMetadata, translate?: TranslateWithFallback): ComposerWidget {
  return {
    id: meta.id,
    title: meta.title,
    description: meta.description ?? null,
    visualization: meta.visualization ?? null,
    defaultSize: meta.defaultSize ?? 'md',
    supportsMultipleInstances: !!meta.supportsMultipleInstances,
    intent: meta.intent ?? null,
    localizedTitle: translate ? resolveLocalizedWidgetText(meta.id, 'title', translate) : null,
    localizedDescription: translate ? resolveLocalizedWidgetText(meta.id, 'description', translate) : null,
  }
}

export const composedItemSchema = z.object({
  widgetId: z.string().min(1),
  size: dashboardWidgetSizeSchema.optional(),
  /** One sentence, in the user's language, saying why this widget serves the goal. */
  rationale: z.string().max(240).optional(),
  /** Settings for configurable widgets (custom metric, section header title); validated per widget. */
  settings: z.record(z.string(), z.unknown()).optional(),
})

export const composedViewSchema = z.object({
  name: z.string().min(1).max(80),
  summary: z.string().max(400),
  items: z.array(composedItemSchema).min(1).max(MAX_COMPOSED_ITEMS * 2),
})

export type ComposedItemInput = z.infer<typeof composedItemSchema>
export type ComposedViewInput = z.infer<typeof composedViewSchema>

export type ComposedItem = {
  layout: DashboardLayoutItem
  rationale: string | null
}

export type ComposedView = {
  name: string
  summary: string
  items: ComposedItem[]
  /** Human-readable notes about what validation changed, so the result never alters silently. */
  repairs: string[]
}

export type ComposeRepairNote =
  | { kind: 'unknown_widget'; widgetId: string }
  | { kind: 'not_allowed'; widgetId: string }
  | { kind: 'duplicate'; widgetId: string }
  | { kind: 'alternative_conflict'; widgetId: string; keptWidgetId: string }
  | { kind: 'kpi_limit'; widgetId: string }
  | { kind: 'item_limit'; widgetId: string }
  | { kind: 'invalid_settings'; widgetId: string }
  | { kind: 'orphan_section_header' }

export type SettingsSanitizer = (widgetId: string, settings: Record<string, unknown> | undefined) => { ok: true; settings: unknown } | { ok: false }

export type ValidateCompositionOptions = {
  widgets: ComposerWidget[]
  allowedWidgetIds: ReadonlySet<string>
  sanitizeSettings?: SettingsSanitizer
  generateId?: () => string
}

const PLACEMENT_RANK: Record<DashboardWidgetPlacement, number> = { top: 0, middle: 1, bottom: 2 }

function placementOf(widget: ComposerWidget): DashboardWidgetPlacement {
  return widget.intent?.placement ?? 'middle'
}

function isKpi(widget: ComposerWidget): boolean {
  return widget.visualization === 'kpi' && widget.id !== CUSTOM_METRIC_WIDGET_ID
}

/**
 * Guardrail pass between the composer and the screen. Drops what the caller may not place,
 * enforces per-widget limits and alternative pairs, sanitizes settings, orders glanceable
 * widgets first and reports every repair instead of applying it silently.
 */
export function validateComposition(input: ComposedViewInput, options: ValidateCompositionOptions): { view: ComposedView; notes: ComposeRepairNote[] } {
  const byId = new Map(options.widgets.map((widget) => [widget.id, widget]))
  const notes: ComposeRepairNote[] = []
  const counts = new Map<string, number>()
  const kept: Array<{ widget: ComposerWidget; item: ComposedItemInput; settings: unknown }> = []
  let kpiCount = 0

  for (const item of input.items) {
    const widget = byId.get(item.widgetId)
    if (!widget) {
      notes.push({ kind: 'unknown_widget', widgetId: item.widgetId })
      continue
    }
    if (!options.allowedWidgetIds.has(widget.id)) {
      notes.push({ kind: 'not_allowed', widgetId: widget.id })
      continue
    }
    const limit = widget.intent?.maxPerView ?? (widget.supportsMultipleInstances ? Number.POSITIVE_INFINITY : 1)
    if ((counts.get(widget.id) ?? 0) >= limit) {
      notes.push({ kind: 'duplicate', widgetId: widget.id })
      continue
    }
    const conflict = kept.find((entry) =>
      (widget.intent?.alternativeTo ?? []).includes(entry.widget.id)
      || (entry.widget.intent?.alternativeTo ?? []).includes(widget.id))
    if (conflict) {
      notes.push({ kind: 'alternative_conflict', widgetId: widget.id, keptWidgetId: conflict.widget.id })
      continue
    }
    if (isKpi(widget)) {
      if (kpiCount >= MAX_COMPOSED_KPIS) {
        notes.push({ kind: 'kpi_limit', widgetId: widget.id })
        continue
      }
      kpiCount += 1
    }
    if (kept.length >= MAX_COMPOSED_ITEMS) {
      notes.push({ kind: 'item_limit', widgetId: widget.id })
      continue
    }
    let settings: unknown = null
    if (options.sanitizeSettings) {
      const sanitized = options.sanitizeSettings(widget.id, item.settings)
      if (!sanitized.ok) {
        notes.push({ kind: 'invalid_settings', widgetId: widget.id })
        continue
      }
      settings = sanitized.settings
    } else {
      settings = item.settings ?? null
    }
    counts.set(widget.id, (counts.get(widget.id) ?? 0) + 1)
    kept.push({ widget, item, settings })
  }

  // Glanceable widgets first; within a band keep the composer's order. A section header
  // takes the band of the first widget it introduces so it stays in front of its group.
  const bandOf = (index: number): DashboardWidgetPlacement => {
    const entry = kept[index]
    if (entry.widget.id !== SECTION_HEADER_WIDGET_ID) return placementOf(entry.widget)
    const next = kept.slice(index + 1).find((candidate) => candidate.widget.id !== SECTION_HEADER_WIDGET_ID)
    return next ? placementOf(next.widget) : 'bottom'
  }
  const ordered = kept
    .map((entry, index) => ({ entry, index, band: bandOf(index) }))
    .sort((left, right) => {
      const bandDelta = PLACEMENT_RANK[left.band] - PLACEMENT_RANK[right.band]
      return bandDelta !== 0 ? bandDelta : left.index - right.index
    })
    .map(({ entry }) => entry)

  // A section header needs at least two widgets after it before the next header or the end.
  const withoutOrphans = ordered.filter((entry, index) => {
    if (entry.widget.id !== SECTION_HEADER_WIDGET_ID) return true
    let following = 0
    for (let cursor = index + 1; cursor < ordered.length; cursor += 1) {
      if (ordered[cursor].widget.id === SECTION_HEADER_WIDGET_ID) break
      following += 1
    }
    if (following >= 2) return true
    notes.push({ kind: 'orphan_section_header' })
    return false
  })

  const generateId = options.generateId ?? randomUUID
  const items: ComposedItem[] = withoutOrphans.map((entry, order) => ({
    layout: {
      id: generateId(),
      widgetId: entry.widget.id,
      order,
      priority: order,
      size: entry.item.size ?? entry.widget.defaultSize,
      ...(entry.settings !== null && entry.settings !== undefined ? { settings: entry.settings } : {}),
    },
    rationale: entry.item.rationale?.trim() || null,
  }))

  return {
    view: {
      name: input.name.trim().slice(0, 80),
      summary: input.summary.trim(),
      items,
      repairs: [],
    },
    notes,
  }
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'what', 'how', 'show', 'me', 'my', 'our', 'this', 'that', 'are', 'is', 'of', 'to', 'in', 'on', 'a', 'an', 'i', 'we', 'want', 'see', 'need', 'did', 'do', 'does', 'over', 'per', 'by', 'from', 'oraz', 'jak', 'ile', 'co', 'czy', 'nasz', 'nasza', 'nasze', 'moje', 'mój', 'moja', 'chcę', 'pokaż', 'widzieć', 'się', 'na', 'w', 'z', 'do', 'od', 'dla', 'przez', 'jest', 'są'])

function tokenize(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[łŁ]/g, 'l')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !STOP_WORDS.has(token))
}

function stem(token: string): string {
  return token.length > 5 ? token.slice(0, 5) : token
}

function widgetTerms(widget: ComposerWidget): Set<string> {
  const text = [
    widget.title,
    widget.description ?? '',
    widget.localizedTitle ?? '',
    widget.localizedDescription ?? '',
    ...(widget.intent?.answers ?? []),
    widget.intent?.whenToUse ?? '',
  ].join(' ')
  return new Set(tokenize(text).map(stem))
}

/**
 * Deterministic composer used when no AI provider is configured: ranks widgets by overlap
 * between the goal and their intent text, then lets the same validation pass shape the view.
 */
export function composeHeuristically(goal: string, widgets: ComposerWidget[]): ComposedViewInput {
  const goalTerms = new Set(tokenize(goal).map(stem))
  const scored = widgets
    .filter((widget) => widget.id !== SECTION_HEADER_WIDGET_ID && widget.id !== CUSTOM_METRIC_WIDGET_ID && widget.id !== 'dashboards.brief')
    .map((widget) => {
      const terms = widgetTerms(widget)
      let score = 0
      for (const term of goalTerms) if (terms.has(term)) score += 1
      return { widget, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || PLACEMENT_RANK[placementOf(left.widget)] - PLACEMENT_RANK[placementOf(right.widget)])

  const topScore = scored[0]?.score ?? 0
  const threshold = Math.max(1, Math.ceil(topScore / 2))
  const strong = scored.filter((entry) => entry.score >= threshold)
  const picked = strong.length > 0
    ? strong.slice(0, 8).map((entry) => entry.widget)
    : widgets.filter((widget) => isKpi(widget)).slice(0, MAX_COMPOSED_KPIS)

  return {
    name: heuristicViewName(goal),
    summary: '',
    items: picked.map((widget) => ({ widgetId: widget.id })),
  }
}

const HEURISTIC_NAME_MAX = 48

/** Uses the goal's lead clause (before a colon or a dash) as the view name, trimmed to a header-friendly length. */
export function heuristicViewName(goal: string): string {
  const trimmed = goal.trim()
  if (!trimmed) return 'View'
  const lead = trimmed.split(/[:–—]|\s-\s/, 1)[0]?.trim() || trimmed
  if (lead.length <= HEURISTIC_NAME_MAX) return lead
  const cut = lead.slice(0, HEURISTIC_NAME_MAX)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > HEURISTIC_NAME_MAX / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`
}

export function buildComposerSystemPrompt(widgets: ComposerWidget[], analyticsCatalog: unknown, locale: string): string {
  return [
    'You assemble a business dashboard view for an operator from their stated goal, using only the widgets in the catalog below.',
    'Each widget carries intent metadata: what it answers, when to use it, when not to, alternatives (never place both), what it pairs with, placement band and max instances. Follow it.',
    `Widget catalog: ${JSON.stringify(widgets)}`,
    `Analytics catalog for the custom metric widget (${CUSTOM_METRIC_WIDGET_ID}); use it only when no ready-made widget answers part of the goal: ${JSON.stringify(analyticsCatalog)}`,
    'Rules:',
    `- Pick between 3 and ${MAX_COMPOSED_ITEMS} widgets. Start with at most ${MAX_COMPOSED_KPIS} KPI tiles (visualization "kpi") that matter for the goal, then charts and lists.`,
    '- Never add a widget whose whenNotToUse matches the goal. Never place two widgets that list each other under alternativeTo.',
    `- Use "${SECTION_HEADER_WIDGET_ID}" only when the view has two or more themes, and only before a group of at least two widgets; its settings are { "title": string }.`,
    `- For "${CUSTOM_METRIC_WIDGET_ID}" put the metric configuration in settings: { entityType, metricField, aggregate, groupByField, granularity, limit, visualization, title, dateRangeMode: "global", dateRangePreset: null } using only catalog entity types and fields.`,
    '- Do not add "dashboards.brief" unless the goal explicitly asks for a written briefing.',
    `- name: a short view name (max 60 characters). summary: one or two sentences explaining the view. rationale per item: one sentence. Write name, summary and rationales in the language with code "${locale}".`,
    'Return only JSON matching the schema.',
  ].join('\n')
}
