import type { CustomMetricSettings } from '../../widgets/dashboard/custom-metric/config'
import {
  EMPTY_GENERATIVE_SPEC,
  GENERATIVE_AGGREGATES,
  GENERATIVE_CHART_KINDS,
  GENERATIVE_DATE_PRESETS,
  GENERATIVE_GRANULARITIES,
  GENERATIVE_LIMITS,
  generativeCatalog,
  isGenerativeComponentType,
  type AnalyticsQuery,
  type GenerativeComponentType,
  type GenerativeElement,
  type GenerativeSpec,
} from './catalog'

/** The slice of the analytics catalog the validator needs; both the API response and the client catalog satisfy it. */
export type GenerativeEntityCatalog = ReadonlyArray<{
  entityType: string
  fields: ReadonlyArray<{ field: string; kind?: string; groupable?: boolean; aggregates?: ReadonlyArray<string> }>
}>

export type GenerativeRepairKind =
  | 'unknown_type'
  | 'invalid_props'
  | 'unknown_entity'
  | 'unknown_field'
  | 'widget_not_allowed'
  | 'metric_limit'
  | 'element_limit'
  | 'structure'

export type GenerativeRepairNote = { kind: GenerativeRepairKind; elementKey?: string; detail?: string }

export type SanitizeGenerativeOptions = {
  entities: GenerativeEntityCatalog
  /** Widget ids the viewer may embed; `null` skips the check (server already resolved the allowlist). */
  allowedWidgetIds: ReadonlySet<string> | null
  /** While a spec is still streaming, keep containers whose children have not arrived yet and stay quiet about structure. */
  partial?: boolean
}

export type SanitizeGenerativeResult = { spec: GenerativeSpec; notes: GenerativeRepairNote[] }

type QueryShape = 'scalar' | 'grouped'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function includes<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
}

function normalizeQuery(
  raw: unknown,
  shape: QueryShape,
  entities: GenerativeEntityCatalog,
  note: (kind: GenerativeRepairKind, detail?: string) => void,
): AnalyticsQuery | null {
  const query = asRecord(raw)
  if (!query) { note('invalid_props', 'query'); return null }
  const entity = entities.find((candidate) => candidate.entityType === query.entityType)
  if (!entity) { note('unknown_entity', typeof query.entityType === 'string' ? query.entityType : undefined); return null }
  const fieldByName = new Map(entity.fields.map((field) => [field.field, field]))

  let aggregate = includes(GENERATIVE_AGGREGATES, query.aggregate) ? query.aggregate : 'count'
  let metricField: string | null = null
  if (aggregate !== 'count') {
    const candidate = typeof query.metricField === 'string' ? fieldByName.get(query.metricField) : undefined
    if (candidate && (!candidate.kind || candidate.kind === 'numeric')) {
      metricField = candidate.field
    } else {
      note('unknown_field', typeof query.metricField === 'string' ? query.metricField : undefined)
      aggregate = 'count'
    }
  }

  let groupByField: string | null = null
  if (shape === 'grouped') {
    const candidate = typeof query.groupByField === 'string' ? fieldByName.get(query.groupByField) : undefined
    if (!candidate || candidate.groupable === false) {
      note(candidate ? 'invalid_props' : 'unknown_field', typeof query.groupByField === 'string' ? query.groupByField : 'groupByField')
      return null
    }
    groupByField = candidate.field
  }

  const groupField = groupByField ? fieldByName.get(groupByField) : undefined
  const isTimestampGroup = !!groupField && groupField.kind === 'timestamp'
  const granularity = isTimestampGroup
    ? (includes(GENERATIVE_GRANULARITIES, query.granularity) ? query.granularity : 'month')
    : null

  const rawLimit = Number(query.limit)
  const limit = Number.isFinite(rawLimit) ? Math.min(GENERATIVE_LIMITS.maxQueryLimit, Math.max(1, Math.floor(rawLimit))) : 10

  return {
    entityType: entity.entityType,
    metricField,
    aggregate,
    groupByField,
    granularity,
    limit,
    dateRangePreset: includes(GENERATIVE_DATE_PRESETS, query.dateRangePreset) ? query.dateRangePreset : null,
  }
}

function normalizeProps(
  type: GenerativeComponentType,
  raw: unknown,
  options: SanitizeGenerativeOptions,
  note: (kind: GenerativeRepairKind, detail?: string) => void,
): Record<string, unknown> | null {
  const props = asRecord(raw) ?? {}
  switch (type) {
    case 'Section': {
      const title = cleanString(props.title, 120)
      if (!title) { note('invalid_props', 'title'); return null }
      const description = cleanString(props.description, 240)
      return description ? { title, description } : { title }
    }
    case 'Grid': {
      const raw = Number(props.columns)
      const columns = Number.isFinite(raw)
        ? Math.min(GENERATIVE_LIMITS.maxGridColumns, Math.max(GENERATIVE_LIMITS.minGridColumns, Math.round(raw)))
        : 3
      return { columns }
    }
    case 'Metric': {
      const title = cleanString(props.title, 120)
      if (!title) { note('invalid_props', 'title'); return null }
      const query = normalizeQuery(props.query, 'scalar', options.entities, note)
      return query ? { title, query } : null
    }
    case 'Target': {
      const title = cleanString(props.title, 120)
      if (!title) { note('invalid_props', 'title'); return null }
      const target = Number(props.target)
      if (!Number.isFinite(target) || target <= 0) { note('invalid_props', 'target'); return null }
      const query = normalizeQuery(props.query, 'scalar', options.entities, note)
      return query ? { title, query, target } : null
    }
    case 'Chart': {
      const title = cleanString(props.title, 120)
      if (!title) { note('invalid_props', 'title'); return null }
      const kind = includes(GENERATIVE_CHART_KINDS, props.kind) ? props.kind : 'bar'
      const query = normalizeQuery(props.query, 'grouped', options.entities, note)
      return query ? { title, kind, query } : null
    }
    case 'Table':
    case 'Funnel':
    case 'Leader':
    case 'Breakdown':
    case 'StatusStrip': {
      const title = cleanString(props.title, 120)
      if (!title) { note('invalid_props', 'title'); return null }
      const query = normalizeQuery(props.query, 'grouped', options.entities, note)
      return query ? { title, query } : null
    }
    case 'Text': {
      const body = cleanString(props.body, GENERATIVE_LIMITS.maxTextLength)
      if (!body) { note('invalid_props', 'body'); return null }
      return { body }
    }
    case 'Widget': {
      const widgetId = cleanString(props.widgetId, 200)
      if (!widgetId) { note('invalid_props', 'widgetId'); return null }
      if (options.allowedWidgetIds && !options.allowedWidgetIds.has(widgetId)) { note('widget_not_allowed', widgetId); return null }
      return { widgetId }
    }
    default:
      return null
  }
}

const CONTAINER_TYPES: ReadonlySet<string> = new Set(['Section', 'Grid'])

/**
 * Turns whatever the model (or a stream in flight) produced into a spec the canvas may render:
 * unknown blocks, foreign entities and fields, disallowed widgets and excess tiles are dropped,
 * props are clamped to the catalog, containers keep only children that exist, and every drop is
 * reported so the user sees what the rules changed. The result always passes `generativeCatalog.validate`.
 */
export function sanitizeGenerativeSpec(input: unknown, options: SanitizeGenerativeOptions): SanitizeGenerativeResult {
  const notes: GenerativeRepairNote[] = []
  const source = asRecord(input)
  const rawElements = asRecord(source?.elements)
  if (!source || !rawElements) return { spec: { ...EMPTY_GENERATIVE_SPEC, elements: {} }, notes }

  const elements = new Map<string, GenerativeElement>()
  for (const [key, rawElement] of Object.entries(rawElements)) {
    const element = asRecord(rawElement)
    if (!element) continue
    const note = (kind: GenerativeRepairKind, detail?: string) => { notes.push({ kind, elementKey: key, detail }) }
    if (!isGenerativeComponentType(element.type)) {
      if (element.type !== undefined || !options.partial) note('unknown_type', typeof element.type === 'string' ? element.type : undefined)
      continue
    }
    const props = normalizeProps(element.type, element.props, options, note)
    if (!props) continue
    const children = CONTAINER_TYPES.has(element.type) && Array.isArray(element.children)
      ? element.children.filter((child): child is string => typeof child === 'string')
      : []
    elements.set(key, { type: element.type, props, children })
  }

  let root = typeof source.root === 'string' && elements.has(source.root) ? source.root : null
  if (!root) {
    const referenced = new Set<string>()
    for (const element of elements.values()) {
      for (const child of element.children ?? []) referenced.add(child)
    }
    const keys = Array.from(elements.keys())
    // A cycle can leave no unreferenced root. Start at the first block and repair its edges.
    root = keys.find((key) => !referenced.has(key)) ?? keys[0] ?? null
    if (!root) return { spec: { ...EMPTY_GENERATIVE_SPEC, elements: {} }, notes }
  }

  // Claim each block once, before following its children. The first parent keeps it, and
  // counting unfinished ancestors against the element budget also bounds recursion depth.
  const seen = new Set<string>()
  const ancestors = new Set<string>()
  const finalElements = new Map<string, GenerativeElement>()
  let metrics = 0
  const attach = (key: string): boolean => {
    const element = elements.get(key)
    if (!element) return false
    if (seen.has(key)) {
      if (!options.partial) {
        notes.push({ kind: 'structure', elementKey: key, detail: ancestors.has(key) ? 'cycle' : 'duplicate_child' })
      }
      return false
    }
    seen.add(key)
    if (finalElements.size + ancestors.size >= GENERATIVE_LIMITS.maxElements) {
      notes.push({ kind: 'element_limit', elementKey: key })
      return false
    }
    if (element.type === 'Metric') {
      if (metrics >= GENERATIVE_LIMITS.maxMetrics) {
        notes.push({ kind: 'metric_limit', elementKey: key })
        return false
      }
      metrics += 1
    }
    let children: string[] = []
    if (CONTAINER_TYPES.has(element.type)) {
      ancestors.add(key)
      children = (element.children ?? []).filter(attach)
      ancestors.delete(key)
      if (children.length === 0 && !options.partial) {
        notes.push({ kind: 'structure', elementKey: key, detail: 'empty_container' })
        return false
      }
    }
    finalElements.set(key, { ...element, children })
    return true
  }
  const attached = attach(root)
  if (!options.partial) {
    for (const key of elements.keys()) if (!seen.has(key)) notes.push({ kind: 'structure', elementKey: key, detail: 'orphan' })
  }
  if (!attached) return { spec: { ...EMPTY_GENERATIVE_SPEC, elements: {} }, notes }

  const spec: GenerativeSpec = { root, elements: Object.fromEntries(finalElements) }
  const checked = generativeCatalog.validate(spec)
  if (!checked.success) {
    notes.push({ kind: 'invalid_props', detail: 'catalog' })
    return { spec: { ...EMPTY_GENERATIVE_SPEC, elements: {} }, notes }
  }
  return { spec, notes }
}

export type QueryBlockType = 'Metric' | 'Chart' | 'Table' | 'Funnel' | 'Target' | 'Leader' | 'Breakdown' | 'StatusStrip'

const SCALAR_QUERY_BLOCKS: ReadonlySet<QueryBlockType> = new Set(['Metric', 'Target'])

/**
 * Maps a query block onto the custom metric widget's settings so data loading reuses that widget's
 * request builder end to end. Blocks with their own renderer (Funnel, Leader, Breakdown, StatusStrip)
 * fetch as a bar chart would; Target fetches as a KPI.
 */
export function toCustomMetricSettings(type: QueryBlockType, props: Record<string, unknown>): CustomMetricSettings {
  const query = (props.query ?? {}) as AnalyticsQuery
  const scalar = SCALAR_QUERY_BLOCKS.has(type)
  const kind = type === 'Chart' && includes(GENERATIVE_CHART_KINDS, props.kind) ? props.kind : null
  return {
    entityType: query.entityType,
    metricField: query.metricField ?? null,
    aggregate: query.aggregate ?? 'count',
    groupByField: scalar ? null : query.groupByField ?? null,
    granularity: query.granularity ?? null,
    limit: query.limit ?? 10,
    visualization: scalar ? 'kpi' : type === 'Table' ? 'table' : kind ?? 'bar',
    title: typeof props.title === 'string' ? props.title : '',
    dateRangeMode: query.dateRangePreset ? 'custom' : 'global',
    dateRangePreset: query.dateRangePreset ?? null,
  }
}

export function countGenerativeElements(spec: GenerativeSpec): number {
  return Object.keys(spec.elements).length
}
