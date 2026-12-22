import { z } from 'zod'
import { defineCatalog, type Spec, type UIElement } from '@json-render/core'
import { schema } from '@json-render/react/schema'

/**
 * Building blocks the generative canvas may be assembled from. One definition feeds the model
 * prompt (what may be generated), runtime validation (what is accepted) and the React registry
 * (how each block renders with design-system components).
 *
 * The format is internal to the dashboards module. Before another module, package or outside agent
 * renders or emits it, read `.ai/specs/2026-11-18-agent-generated-ui-format-decision.md`.
 */

export const GENERATIVE_AGGREGATES = ['count', 'sum', 'avg', 'min', 'max'] as const
export const GENERATIVE_GRANULARITIES = ['day', 'week', 'month', 'quarter', 'year'] as const
export const GENERATIVE_DATE_PRESETS = ['today', 'yesterday', 'last_7_days', 'last_30_days', 'last_90_days', 'this_month', 'last_month', 'this_quarter', 'this_year', 'last_year'] as const
export const GENERATIVE_CHART_KINDS = ['line', 'bar', 'donut'] as const

export const GENERATIVE_LIMITS = {
  maxElements: 24,
  maxMetrics: 6,
  maxQueryLimit: 20,
  minGridColumns: 2,
  maxGridColumns: 4,
  maxTextLength: 600,
} as const

export const analyticsQuerySchema = z.object({
  entityType: z.string().min(1).describe('An entityType from the analytics catalog.'),
  metricField: z.string().nullable().optional().describe('Numeric field to aggregate; null with aggregate "count".'),
  aggregate: z.enum(GENERATIVE_AGGREGATES).default('count'),
  groupByField: z.string().nullable().optional().describe('Field to group by; required for Chart and Table, omitted for Metric.'),
  granularity: z.enum(GENERATIVE_GRANULARITIES).nullable().optional().describe('Bucket size when groupByField is a timestamp.'),
  limit: z.number().int().min(1).max(GENERATIVE_LIMITS.maxQueryLimit).optional().describe('Max groups for Chart and Table.'),
  dateRangePreset: z.enum(GENERATIVE_DATE_PRESETS).nullable().optional().describe('Omit to follow the dashboard date range.'),
})

export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>

const titleSchema = z.string().min(1).max(120)

export const generativeCatalog = defineCatalog(schema, {
  components: {
    Section: {
      props: z.object({ title: titleSchema, description: z.string().max(240).optional() }),
      slots: ['default'],
      description: 'Titled group of blocks. Use when the canvas has two or more themes; children are the blocks of that theme.',
      example: { title: 'Sales today', description: 'Revenue, orders and what changed' },
    },
    Grid: {
      props: z.object({ columns: z.number().int().min(GENERATIVE_LIMITS.minGridColumns).max(GENERATIVE_LIMITS.maxGridColumns) }),
      slots: ['default'],
      description: 'Lays its children side by side; put Metric tiles in a Grid of 3 or 4 columns, charts in a Grid of 2.',
      example: { columns: 4 },
    },
    Metric: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema }),
      description: 'Single number with the change against the previous period. Query must not group.',
      example: { title: 'Orders', query: { entityType: 'sales:orders', aggregate: 'count' } },
    },
    Chart: {
      props: z.object({ title: titleSchema, kind: z.enum(GENERATIVE_CHART_KINDS), query: analyticsQuerySchema }),
      description: 'Line for a value over time (group by the date field with a granularity), bar for a ranking, donut for a share. Query must group.',
      example: { title: 'Revenue by week', kind: 'line', query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'placedAt', granularity: 'week' } },
    },
    Table: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema }),
      description: 'Ranked rows of a grouped query, best for top N lists. Query must group.',
      example: { title: 'Top customers', query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'customerEntityId', limit: 10 } },
    },
    Funnel: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema }),
      description: 'Stages shrinking left to right with the conversion between neighbours and the end-to-end rate. Use for pipelines and order flows. Query must group by the stage or status field.',
      example: { title: 'Deals by stage', query: { entityType: 'customers:deals', aggregate: 'count', groupByField: 'pipelineStage' } },
    },
    Target: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema, target: z.number().positive() }),
      description: 'A number against a target for the period, with progress and pace (ahead, on track, behind). Use when the request names a goal or plan figure; target is that figure. Query must not group.',
      example: { title: 'Revenue vs plan', target: 250000, query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum' } },
    },
    Leader: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema }),
      description: 'The top group with its share of the total and the runner-up. Use for "which channel / region / product leads". Query must group.',
      example: { title: 'Top channel', query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'channelId', limit: 5 } },
    },
    Breakdown: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema }),
      description: 'Rows with a horizontal bar, value and share per group. Prefer it over a donut for five or more groups. Query must group.',
      example: { title: 'Orders by payment status', query: { entityType: 'sales:orders', aggregate: 'count', groupByField: 'paymentStatus' } },
    },
    StatusStrip: {
      props: z.object({ title: titleSchema, query: analyticsQuerySchema }),
      description: 'One compact row of label and count per status. Use as the first row of an operations canvas. Query must group by a status field.',
      example: { title: 'Fulfilment', query: { entityType: 'sales:orders', aggregate: 'count', groupByField: 'fulfillmentStatus' } },
    },
    Text: {
      props: z.object({ body: z.string().min(1).max(GENERATIVE_LIMITS.maxTextLength) }),
      description: 'One or two short sentences of plain text; no markdown. Use sparingly, for a lead line or a note.',
      example: { body: 'Figures follow the dashboard date range.' },
    },
    Widget: {
      props: z.object({ widgetId: z.string().min(1) }),
      description: 'Embeds a ready-made dashboard widget by id from the widget list (queues, pipelines, record lists). Prefer it over rebuilding the same view from queries.',
      example: { widgetId: 'dashboards.attention' },
    },
  },
  actions: {},
})

export type GenerativeCatalog = typeof generativeCatalog
export type GenerativeComponentType = 'Section' | 'Grid' | 'Metric' | 'Chart' | 'Table' | 'Funnel' | 'Target' | 'Leader' | 'Breakdown' | 'StatusStrip' | 'Text' | 'Widget'
export type GenerativeSpec = Spec
export type GenerativeElement = UIElement

export const GENERATIVE_COMPONENT_TYPES: readonly GenerativeComponentType[] = ['Section', 'Grid', 'Metric', 'Chart', 'Table', 'Funnel', 'Target', 'Leader', 'Breakdown', 'StatusStrip', 'Text', 'Widget']

/** Blocks whose query must group (one row per group). */
export const GROUPED_BLOCK_TYPES: readonly GenerativeComponentType[] = ['Chart', 'Table', 'Funnel', 'Leader', 'Breakdown', 'StatusStrip']

/** Blocks whose query must not group (one number). */
export const SCALAR_BLOCK_TYPES: readonly GenerativeComponentType[] = ['Metric', 'Target']

export const EMPTY_GENERATIVE_SPEC: GenerativeSpec = { root: '', elements: {} }

export function isGenerativeComponentType(value: unknown): value is GenerativeComponentType {
  return typeof value === 'string' && (GENERATIVE_COMPONENT_TYPES as readonly string[]).includes(value)
}
