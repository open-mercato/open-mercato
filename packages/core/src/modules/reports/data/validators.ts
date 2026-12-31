import { z } from 'zod'
import { normalizeStoredDefinition } from '../lib/definition-migrate'
import { measureAlias, type FilterExpr } from '@open-mercato/shared/modules/reports/dsl'
import { embedVisibilitySchema } from '../lib/embed-visibility'
import { isValidCadence, isValidTimeZone } from '../lib/schedule-cadence'
import { drillFiltersSchema } from '../lib/drill'
import { applyFilterLogic, FilterLogicError, FILTER_LOGIC_MAX_FILTERS, parseFilterLogic } from '../lib/filter-logic'
import { FormulaError, parseFormula } from '../lib/formula'
import { RELATIVE_DATE_ANCHORS, RELATIVE_DATE_MAX_OFFSET, RELATIVE_DATE_OPS, RELATIVE_DATE_UNITS } from '../lib/relative-dates'
import { CONDITIONAL_FORMAT_MAX_RULES, CONDITIONAL_FORMAT_TONES, conditionalFormatColumns } from '../lib/conditional-format'

const uuid = () => z.string().uuid()

/** Report timezone of an interactive run (IANA name; the UIs send the browser zone). Default UTC. */
const requestTimeZoneSchema = z.string().trim().min(1).max(80).refine((value) => isValidTimeZone(value), {
  message: 'timeZone must be a valid IANA timezone name',
})

const positionSchema = z.number().int().min(0).max(1_000_000)
const nameSchema = z.string().trim().min(1).max(200)
const descriptionSchema = z.string().trim().max(4_000)
const datasetIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/, {
    message: 'datasetId must match <module>.<entity>',
  })

// ---------- Folders ----------

export const folderKindSchema = z.enum(['private', 'public'])

export const folderCreateSchema = z.object({
  parentFolderId: uuid().nullable().optional(),
  kind: folderKindSchema,
  name: nameSchema,
  position: positionSchema.optional(),
})
export type FolderCreateInput = z.infer<typeof folderCreateSchema>

export const folderUpdateSchema = z.object({
  id: uuid(),
  parentFolderId: uuid().nullable().optional(),
  name: nameSchema.optional(),
  position: positionSchema.optional(),
})
export type FolderUpdateInput = z.infer<typeof folderUpdateSchema>

export const folderDeleteSchema = z.object({
  id: uuid(),
  withSchedules: z.boolean().optional(),
})
export type FolderDeleteInput = z.infer<typeof folderDeleteSchema>

// ---------- Folder shares ----------

export const folderShareCreateSchema = z.object({
  folderId: uuid(),
  principalType: z.enum(['user', 'role']),
  principalId: uuid(),
  permission: z.enum(['view', 'edit']),
})
export type FolderShareCreateInput = z.infer<typeof folderShareCreateSchema>

export const folderShareDeleteSchema = z.object({
  id: uuid(),
})
export type FolderShareDeleteInput = z.infer<typeof folderShareDeleteSchema>

// ---------- Report definition shape ----------

const filterOpSchema = z.enum([
  'eq',
  'ne',
  'in',
  'nin',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'starts_with',
  'ends_with',
  'is_null',
  'is_not_null',
  'between',
])

const sortSchema = z.object({
  field: z.string().min(1),
  dir: z.enum(['asc', 'desc']),
})

/** Report sorts also accept `defined`: an enum group key in its defined order (`orderSource` / `options`). */
const definitionSortSchema = z.object({
  field: z.string().min(1),
  dir: z.enum(['asc', 'desc', 'defined']),
})

const dateRangeTokenSchema = z.enum([
  'today',
  'yesterday',
  'last_24h',
  'last_7_days',
  'last_30_days',
  'mtd',
  'last_month',
  'qtd',
  'last_quarter',
  'ytd',
  'last_year',
  'custom',
])

/** Most values one `in` / `not_in` filter may list (Postgres caps bind parameters per statement). */
export const FILTER_IN_MAX_VALUES = 1_000
/** Deepest nesting of filter groups a definition may carry (deeper trees exhaust the stack). */
export const FILTER_TREE_MAX_DEPTH = 10

const literalFilterSchema = z
  .object({
    kind: z.literal('literal'),
    field: z.string().min(1),
    op: filterOpSchema,
    value: z.unknown().optional(),
  })
  .refine((filter) => !Array.isArray(filter.value) || filter.value.length <= FILTER_IN_MAX_VALUES, {
    message: `A filter value list holds at most ${FILTER_IN_MAX_VALUES} entries`,
    path: ['value'],
  })

const parameterFilterSchema = z.object({
  kind: z.literal('parameter'),
  field: z.string().min(1),
  op: filterOpSchema,
  parameter: z.string().min(1),
})

const dateRangeFilterSchema = z.object({
  kind: z.literal('date_range'),
  field: z.string().min(1),
  token: dateRangeTokenSchema,
  from: z.string().optional(),
  to: z.string().optional(),
})

const relativeDateFilterSchema = z.object({
  kind: z.literal('relative_date'),
  field: z.string().min(1),
  op: z.enum(RELATIVE_DATE_OPS),
  anchor: z.enum(RELATIVE_DATE_ANCHORS as [string, ...string[]]),
  offset: z.number().int().min(-RELATIVE_DATE_MAX_OFFSET).max(RELATIVE_DATE_MAX_OFFSET).optional(),
  unit: z.enum(RELATIVE_DATE_UNITS as [string, ...string[]]).optional(),
})

type FilterShape =
  | { kind: 'literal'; field: string; op: z.infer<typeof filterOpSchema>; value?: unknown }
  | { kind: 'parameter'; field: string; op: z.infer<typeof filterOpSchema>; parameter: string }
  | { kind: 'date_range'; field: string; token: z.infer<typeof dateRangeTokenSchema>; from?: string; to?: string }
  | z.infer<typeof relativeDateFilterSchema>
  | { kind: 'group'; op: 'and' | 'or'; children: FilterShape[] }

/**
 * Nesting depth of a raw filter tree, walked iteratively so a hostile tree cannot overflow the
 * stack before validation rejects it. Stops counting once past `limit`.
 */
export function filterTreeDepth(value: unknown, limit = FILTER_TREE_MAX_DEPTH): number {
  let deepest = 0
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 1 }]
  while (stack.length) {
    const { node, depth } = stack.pop()!
    if (!node || typeof node !== 'object') continue
    deepest = Math.max(deepest, depth)
    if (deepest > limit) return deepest
    const children = (node as { children?: unknown }).children
    if (Array.isArray(children)) for (const child of children) stack.push({ node: child, depth: depth + 1 })
  }
  return deepest
}

const filterNodeSchema: z.ZodType<FilterShape> = z.lazy(() =>
  z.union([
    literalFilterSchema,
    parameterFilterSchema,
    dateRangeFilterSchema,
    relativeDateFilterSchema,
    z.object({
      kind: z.literal('group'),
      op: z.enum(['and', 'or']),
      children: z.array(filterNodeSchema).min(1).max(FILTER_LOGIC_MAX_FILTERS),
    }),
  ]),
)

/** A filter (or group tree), depth checked before the recursive parse. */
const filterSchema: z.ZodType<FilterShape, unknown> = z
  .unknown()
  .refine((value) => filterTreeDepth(value) <= FILTER_TREE_MAX_DEPTH, {
    message: `Filter groups nest at most ${FILTER_TREE_MAX_DEPTH} levels deep`,
  })
  .pipe(filterNodeSchema)

// ---------- Authoring features (spec 7) ----------

export const AUTHORING_LIMITS = {
  filters: FILTER_LOGIC_MAX_FILTERS,
  crossFilters: 5,
  crossFilterConditions: 10,
  buckets: 10,
  bucketEntries: 20,
  bucketValues: 100,
  formulas: 10,
  summaryFormulas: 10,
  conditionalFormats: 20,
} as const

const computedAliasSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, { message: 'alias must be letters, digits or underscores' })
const computedLabelSchema = z.string().trim().max(120).optional()
const bucketLabelSchema = z.string().trim().min(1).max(120)
const bucketScalarSchema = z.union([z.string().max(500), z.number().finite(), z.boolean()])

const crossFilterSchema = z.object({
  relation: z.string().min(1).max(80),
  with: z.boolean(),
  filters: z.array(z.union([literalFilterSchema, relativeDateFilterSchema])).max(AUTHORING_LIMITS.crossFilterConditions).optional(),
})

const bucketSchema = z
  .object({
    alias: computedAliasSchema,
    label: computedLabelSchema,
    field: z.string().min(1).max(200),
    kind: z.enum(['ranges', 'values']),
    ranges: z.array(z.object({ upTo: z.number().finite(), label: bucketLabelSchema })).min(1).max(AUTHORING_LIMITS.bucketEntries).optional(),
    groups: z
      .array(z.object({ label: bucketLabelSchema, values: z.array(bucketScalarSchema).min(1).max(AUTHORING_LIMITS.bucketValues) }))
      .min(1)
      .max(AUTHORING_LIMITS.bucketEntries)
      .optional(),
    otherLabel: z.string().trim().max(120).optional(),
  })
  .superRefine((bucket, ctx) => {
    if (bucket.kind === 'ranges') {
      if (!bucket.ranges?.length) {
        ctx.addIssue({ code: 'custom', path: ['ranges'], message: 'range buckets need at least one range' })
        return
      }
      for (let index = 1; index < bucket.ranges.length; index += 1) {
        if (bucket.ranges[index].upTo <= bucket.ranges[index - 1].upTo) {
          ctx.addIssue({ code: 'custom', path: ['ranges', index, 'upTo'], message: 'ranges must be in ascending order' })
        }
      }
    }
    if (bucket.kind === 'values' && !bucket.groups?.length) {
      ctx.addIssue({ code: 'custom', path: ['groups'], message: 'value buckets need at least one group' })
    }
  })

const formulaSchema = z.object({
  alias: computedAliasSchema,
  label: computedLabelSchema,
  expr: z.string().trim().min(1).max(1000),
  kind: z.enum(['number', 'money', 'percent', 'date', 'text']),
})

const conditionalScalarSchema = z.union([z.string().max(500), z.number().finite(), z.boolean()])

const conditionalFormatRuleSchema = z
  .object({
    op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'is_null', 'is_not_null']),
    value: z.unknown().optional(),
    tone: z.enum(CONDITIONAL_FORMAT_TONES as [string, ...string[]]),
  })
  .superRefine((rule, ctx) => {
    const scalarOrEmpty = (value: unknown) => value === undefined || value === null || conditionalScalarSchema.safeParse(value).success
    if (rule.op === 'is_null' || rule.op === 'is_not_null') {
      if (rule.value !== undefined && rule.value !== null) ctx.addIssue({ code: 'custom', path: ['value'], message: `'${rule.op}' takes no value` })
      return
    }
    if (rule.op === 'between') {
      const range = rule.value as { from?: unknown; to?: unknown } | null | undefined
      const isRange = Boolean(range) && typeof range === 'object' && !Array.isArray(range)
      if (!isRange || !scalarOrEmpty(range!.from) || !scalarOrEmpty(range!.to) || ((range!.from ?? null) === null && (range!.to ?? null) === null)) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: "'between' needs { from, to } with at least one bound" })
      }
      return
    }
    if (!conditionalScalarSchema.safeParse(rule.value).success) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `'${rule.op}' needs a number, text or boolean value` })
    }
  })

const conditionalFormatSchema = z.object({
  column: z.string().min(1).max(200),
  rules: z
    .array(conditionalFormatRuleSchema)
    .min(1)
    .max(CONDITIONAL_FORMAT_MAX_RULES),
})

const authoringShape = {
  filterLogic: z.string().trim().max(500).optional(),
  crossFilters: z.array(crossFilterSchema).max(AUTHORING_LIMITS.crossFilters).optional(),
  buckets: z.array(bucketSchema).max(AUTHORING_LIMITS.buckets).optional(),
  formulas: z.array(formulaSchema).max(AUTHORING_LIMITS.formulas).optional(),
  conditionalFormats: z.array(conditionalFormatSchema).max(AUTHORING_LIMITS.conditionalFormats).optional(),
}

const summaryFormulasSchema = z.array(formulaSchema).max(AUTHORING_LIMITS.summaryFormulas).optional()

type AuthoringInput = {
  filters?: unknown[]
  filterLogic?: string
  buckets?: Array<{ alias: string }>
  formulas?: Array<{ alias: string; expr: string }>
  summaryFormulas?: Array<{ alias: string; expr: string }>
  measures?: Array<{ field: string; aggregation: string; alias?: string }>
  type?: string
  fields?: string[]
  groupBy?: string[]
  chart?: { xField?: string }
  conditionalFormats?: Array<{ column: string }>
}

/**
 * Definition-level checks shared by every report type: filter logic parses
 * and uses every filter, formulas parse, computed aliases are unique. Type
 * checks against the dataset run at save and run time (`lib/authoring.ts`).
 */
function authoringIssues(def: AuthoringInput, ctx: z.RefinementCtx): void {
  const filterCount = def.filters?.length ?? 0
  if (def.filterLogic && def.filterLogic.trim()) {
    if (filterCount === 0) {
      ctx.addIssue({ code: 'custom', path: ['filterLogic'], message: 'filter logic needs at least one filter' })
    } else {
      try {
        parseFilterLogic(def.filterLogic, filterCount, { requireAll: true })
        // A NOT must land on invertible operators; the executor applies the
        // logic the same way, so a logic that cannot run never saves.
        applyFilterLogic(def.filters as FilterExpr[], def.filterLogic)
      } catch (err) {
        if (!(err instanceof FilterLogicError)) throw err
        ctx.addIssue({ code: 'custom', path: ['filterLogic'], message: err.message })
      }
    }
  }
  const aliases = new Set<string>()
  for (const measure of def.measures ?? []) aliases.add(measureAlias({ field: measure.field, aggregation: measure.aggregation as never, alias: measure.alias }))
  const claim = (alias: string, path: (string | number)[]) => {
    if (aliases.has(alias)) ctx.addIssue({ code: 'custom', path, message: `Duplicate alias '${alias}'` })
    aliases.add(alias)
  }
  def.buckets?.forEach((bucket, index) => claim(bucket.alias, ['buckets', index, 'alias']))
  const checkFormulaSyntax = (list: Array<{ alias: string; expr: string }> | undefined, key: 'formulas' | 'summaryFormulas') => {
    list?.forEach((formula, index) => {
      claim(formula.alias, [key, index, 'alias'])
      try {
        parseFormula(formula.expr)
      } catch (err) {
        if (!(err instanceof FormulaError)) throw err
        ctx.addIssue({ code: 'custom', path: [key, index, 'expr'], message: err.message })
      }
    })
  }
  checkFormulaSyntax(def.formulas, 'formulas')
  checkFormulaSyntax(def.summaryFormulas, 'summaryFormulas')
  if (def.type && def.conditionalFormats?.length) {
    const columns = conditionalFormatColumns({ ...def, type: def.type, measures: def.measures as never, conditionalFormats: undefined })
    def.conditionalFormats.forEach((format, index) => {
      if (columns && !columns.has(format.column)) {
        ctx.addIssue({ code: 'custom', path: ['conditionalFormats', index, 'column'], message: `Column '${format.column}' is not an output column of the report` })
      }
    })
  }
}

export const fieldFormatSchema = z.object({
  precision: z.number().int().min(0).max(10).optional(),
  dateStyle: z.enum(['short', 'medium', 'long']).optional(),
  percent: z.boolean().optional(),
  compact: z.boolean().optional(),
})

export const columnFormatsSchema = z.record(z.string().min(1).max(200), fieldFormatSchema)

const flatListDefinitionSchema = z
  .object({
    type: z.literal('flat_list'),
    fields: z.array(z.string().min(1)).min(1).max(100),
    filters: z.array(filterSchema).max(FILTER_LOGIC_MAX_FILTERS).default([]),
    columnFormats: columnFormatsSchema.optional(),
    sort: z.array(definitionSortSchema).default([]),
    limit: z.number().int().min(1).max(100_000).optional(),
    ...authoringShape,
  })
  .superRefine((def, ctx) => authoringIssues(def, ctx))

export const measureExprSchema = z.object({
  field: z.string().min(1),
  aggregation: z.enum(['count', 'count_distinct', 'sum', 'avg', 'min', 'max']),
  alias: z.string().trim().min(1).max(100).optional(),
})
export type MeasureExprInput = z.infer<typeof measureExprSchema>

export const chartTypeSchema = z.enum([
  'bar',
  'line',
  'pie',
  'donut',
  'area',
  'scatter',
  'combo',
  'funnel',
])
export type ChartTypeInput = z.infer<typeof chartTypeSchema>

export const chartSpecSchema = z
  .object({
    type: chartTypeSchema,
    xField: z.string().min(1),
    yFields: z.array(z.string().min(1)).min(1).max(20),
    seriesField: z.string().min(1).optional(),
    stacked: z.boolean().optional(),
    showLegend: z.boolean().optional(),
    xAxisLabel: z.string().trim().max(120).optional(),
    yAxisLabel: z.string().trim().max(120).optional(),
    palette: z.array(z.string().regex(/^[a-zA-Z0-9_-]+$/)).max(20).optional(),
  })
  .superRefine((spec, ctx) => {
    if ((spec.type === 'pie' || spec.type === 'donut') && spec.yFields.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['yFields'],
        message: `${spec.type} charts require exactly one yField`,
      })
    }
    if ((spec.type === 'scatter' || spec.type === 'funnel') && spec.yFields.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['yFields'],
        message: `${spec.type} charts require exactly one yField`,
      })
    }
    if (spec.seriesField !== undefined) {
      if (spec.type !== 'bar' && spec.type !== 'line' && spec.type !== 'area') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['seriesField'],
          message: `chart.seriesField is only supported on bar, line and area charts, not ${spec.type}`,
        })
      }
      if (spec.seriesField === spec.xField) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['seriesField'],
          message: 'chart.seriesField must differ from chart.xField',
        })
      }
      if (spec.yFields.length !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['yFields'],
          message: 'a chart with seriesField requires exactly one yField',
        })
      }
    }
  })
export type ChartSpecInput = z.infer<typeof chartSpecSchema>

// Detail columns of a grouped report are optional: an aggregate-only report (group keys + measures)
// has none, and the builder emits `fields: []` when switching a flat list to grouped.
const fieldsListSchema = z.array(z.string().min(1)).max(100).default([])
const granularitySchema = z.record(z.string().min(1), z.enum(['day', 'week', 'month', 'quarter', 'year']))
const havingSchema = z.array(literalFilterSchema).max(20)

function granularityKeysIssue(
  granularity: Record<string, string> | undefined,
  keys: readonly string[],
  ctx: z.RefinementCtx,
): void {
  if (!granularity) return
  for (const key of Object.keys(granularity)) {
    if (!keys.includes(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['granularity', key],
        message: `granularity key '${key}' is not a group key`,
      })
    }
  }
}
const groupByListSchema = z.array(z.string().min(1)).min(1).max(10)
const measuresListSchema = z.array(measureExprSchema).min(1).max(20)

const groupedDefinitionSchema = z
  .object({
    type: z.literal('grouped'),
    fields: fieldsListSchema,
    groupBy: groupByListSchema,
    measures: measuresListSchema,
    filters: z.array(filterSchema).default([]),
    columnFormats: columnFormatsSchema.optional(),
    sort: z.array(definitionSortSchema).default([]),
    limit: z.number().int().min(1).max(100_000).optional(),
    granularity: granularitySchema.optional(),
    rollup: z.boolean().optional(),
    showSubtotals: z.boolean().optional(),
    showGrandTotal: z.boolean().optional(),
    subtotalsOnly: z.boolean().optional(),
    having: havingSchema.optional(),
    otherBucket: z.boolean().optional(),
    summaryFormulas: summaryFormulasSchema,
    ...authoringShape,
  })
  .superRefine((def, ctx) => {
    authoringIssues(def, ctx)
    granularityKeysIssue(def.granularity, def.groupBy, ctx)
    const aliases = new Set<string>()
    def.measures.forEach((m, idx) => {
      if (!m.alias) return
      if (aliases.has(m.alias)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['measures', idx, 'alias'],
          message: `Duplicate measure alias '${m.alias}'`,
        })
      }
      aliases.add(m.alias)
    })
  })

const pivotDefinitionSchema = z
  .object({
    type: z.literal('pivot'),
    rows: z.array(z.string().min(1)).min(1).max(10),
    cols: z.array(z.string().min(1)).min(1).max(10),
    value: measureExprSchema,
    filters: z.array(filterSchema).default([]),
    columnFormats: columnFormatsSchema.optional(),
    granularity: granularitySchema.optional(),
    ...authoringShape,
  })
  .superRefine((def, ctx) => {
    authoringIssues({ ...def, measures: [def.value] }, ctx)
    granularityKeysIssue(def.granularity, [...def.rows, ...def.cols], ctx)
    const rows = new Set(def.rows)
    for (const col of def.cols) {
      if (rows.has(col)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cols'],
          message: `Field '${col}' cannot appear in both rows and cols`,
        })
      }
    }
  })

const chartDefinitionSchema = z
  .object({
    type: z.literal('chart'),
    chart: chartSpecSchema,
    filters: z.array(filterSchema).default([]),
    columnFormats: columnFormatsSchema.optional(),
    groupBy: z.array(z.string().min(1)).max(10).optional(),
    measures: z.array(measureExprSchema).max(20).optional(),
    limit: z.number().int().min(1).max(100_000).optional(),
    granularity: granularitySchema.optional(),
    having: havingSchema.optional(),
    otherBucket: z.boolean().optional(),
    summaryFormulas: summaryFormulasSchema,
    ...authoringShape,
  })
  .superRefine((def, ctx) => {
    authoringIssues(def, ctx)
    granularityKeysIssue(def.granularity, def.groupBy && def.groupBy.length ? def.groupBy : [def.chart.xField], ctx)
    const xField = def.chart.xField
    const yFields = def.chart.yFields
    // A scatter may put a measure on X (one point per group); other charts plot a group key.
    const xIsScatterMeasure = def.chart.type === 'scatter' && (def.measures ?? []).some((m) => measureAlias(m) === xField)
    if (def.groupBy && def.groupBy.length > 0 && !def.groupBy.includes(xField) && !xIsScatterMeasure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['chart', 'xField'],
        message: `chart.xField '${xField}' must be one of the groupBy keys when groupBy is set`,
      })
    }
    const seriesField = def.chart.seriesField
    if (seriesField !== undefined && !(def.groupBy ?? []).includes(seriesField)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['chart', 'seriesField'],
        message: `chart.seriesField '${seriesField}' must be one of the groupBy keys`,
      })
    }
    if (def.measures && def.measures.length > 0) {
      const aliases = new Set([...def.measures.map((m) => measureAlias(m)), ...(def.summaryFormulas ?? []).map((f) => f.alias)])
      for (const y of yFields) {
        if (!aliases.has(y)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['chart', 'yFields'],
            message: `chart.yFields contains '${y}' which is not produced by any declared measure alias`,
          })
        }
      }
    }
  })

const summaryDefinitionSchema = z
  .object({
    type: z.literal('summary'),
    measures: measuresListSchema,
    filters: z.array(filterSchema).default([]),
    columnFormats: columnFormatsSchema.optional(),
    summaryFormulas: summaryFormulasSchema,
    ...authoringShape,
  })
  .superRefine((def, ctx) => authoringIssues(def, ctx))

export const reportDefinitionSchema = z.preprocess(
  normalizeStoredDefinition,
  z.discriminatedUnion('type', [
    flatListDefinitionSchema,
    groupedDefinitionSchema,
    pivotDefinitionSchema,
    chartDefinitionSchema,
    summaryDefinitionSchema,
  ]),
)
export type ReportDefinitionInput = z.infer<typeof reportDefinitionSchema>

const parameterDefSchema = z.object({
  key: z.string().min(1).max(80).regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/),
  labelKey: z.string().min(1).max(200).optional(),
  kind: z.enum(['string', 'number', 'boolean', 'date', 'date_range', 'fk', 'enum']),
  defaultValue: z.unknown().optional(),
  required: z.boolean().optional(),
  relatedDatasetId: z.string().optional(),
  options: z.array(z.union([z.string(), z.number(), z.object({ value: z.union([z.string(), z.number()]), labelKey: z.string().optional() })])).optional(),
})

// ---------- Reports ----------

export const reportCreateSchema = z.object({
  folderId: uuid(),
  name: nameSchema,
  description: descriptionSchema.optional().nullable(),
  type: z.enum(['flat_list', 'grouped', 'pivot', 'chart', 'summary']),
  datasetId: datasetIdSchema,
  definition: reportDefinitionSchema,
  parameters: z.array(parameterDefSchema).optional(),
}).superRefine((value, ctx) => {
  // `type` is the listed / filtered report type; it always equals the definition type.
  if (value.definition && value.type !== value.definition.type) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['type'], message: `type '${value.type}' must match definition.type '${value.definition.type}'` })
  }
})
export type ReportCreateInput = z.infer<typeof reportCreateSchema>

export const reportUpdateSchema = z.object({
  id: uuid(),
  folderId: uuid().optional(),
  name: nameSchema.optional(),
  description: descriptionSchema.optional().nullable(),
  definition: reportDefinitionSchema.optional(),
  parameters: z.array(parameterDefSchema).optional(),
  /** Result cache TTL override (60 s – 24 h); null resets to the 5 min default. */
  cacheTtlSeconds: z.number().int().min(60).max(86_400).nullable().optional(),
  version: z.number().int().min(1).optional(),
})
export type ReportUpdateInput = z.infer<typeof reportUpdateSchema>

export const reportDeleteSchema = z.object({
  id: uuid(),
})
export type ReportDeleteInput = z.infer<typeof reportDeleteSchema>

export const reportMoveSchema = z.object({
  id: uuid(),
  folderId: uuid(),
})
export type ReportMoveInput = z.infer<typeof reportMoveSchema>

/**
 * Duplicate ("Save as…") a report into a folder the caller can edit. A
 * `definition` / `parameters` pair replaces the source's (the builder's
 * unsaved draft) and is validated like a create.
 */
export const reportDuplicateBodySchema = z.object({
  name: nameSchema,
  folderId: uuid(),
  definition: reportDefinitionSchema.optional(),
  parameters: z.array(parameterDefSchema).optional(),
})
export const reportDuplicateSchema = reportDuplicateBodySchema.extend({ id: uuid() })
export type ReportDuplicateInput = z.infer<typeof reportDuplicateSchema>

// ---------- Run ----------

export const reportRunSchema = z.object({
  params: z.record(z.string(), z.unknown()).optional(),
  /** Record-page embed the run comes from; its record-field bindings must all be present in `params`. */
  embedId: uuid().optional(),
  mode: z.enum(['sync', 'async']).optional(),
  page: z.number().int().min(1).max(10_000).optional(),
  /** Flat lists: keyset cursor (`meta.nextCursor` of the previous page). */
  cursor: z.string().min(1).max(4096).optional(),
  /** Flat lists: page size (≤ 100). */
  pageSize: z.number().int().min(1).max(100).optional(),
  /** Execution tier the caller runs in: `run` (default) or `interactive` (embeds, tile first paint). */
  tier: z.enum(['interactive', 'run']).optional(),
  /** Skip the result cache and materialisation (the "Refresh" button). */
  refresh: z.boolean().optional(),
  /** Drill-down: extra AND filters for this run only (never saved). */
  drill: drillFiltersSchema.optional(),
  /**
   * "Show records": run the drilled group as a flat list of the same dataset
   * (aggregated reports only; keyset paged like any flat list).
   */
  records: z.boolean().optional(),
  /** Grouped reports: also return the Details rows of every returned group (`details`). */
  details: z.boolean().optional(),
  /** Report timezone for date buckets, relative dates and `TODAY()` (default UTC). */
  timeZone: requestTimeZoneSchema.optional(),
})
export type ReportRunInput = z.infer<typeof reportRunSchema>

// ---------- Formula validation ----------

export const formulaValidateSchema = z.object({
  datasetId: datasetIdSchema,
  expr: z.string().max(1000),
  scope: z.enum(['row', 'summary']).default('row'),
  kind: z.enum(['number', 'money', 'percent', 'date', 'text']).optional(),
  /** Summary scope: measures whose aliases the formula may reference. */
  measures: z.array(measureExprSchema).max(20).optional(),
  /** Summary scope: earlier summary-formula aliases the formula may reference. */
  summaryAliases: z.array(z.string().min(1).max(60)).max(10).optional(),
})
export type FormulaValidateInput = z.infer<typeof formulaValidateSchema>

// ---------- Preview (ad-hoc, unsaved definition) ----------

export const reportPreviewSchema = z.object({
  datasetId: datasetIdSchema,
  definition: reportDefinitionSchema,
  parameters: z.array(parameterDefSchema).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  /** Hard cap on preview rows. Defaults to 10; max 100. */
  limit: z.number().int().min(1).max(100).optional(),
  /** Flat lists: keyset cursor of the next preview page. */
  cursor: z.string().min(1).max(4096).optional(),
  /** Grouped reports: also return the Details rows of every returned group (`details`). */
  details: z.boolean().optional(),
  /** Report timezone for date buckets, relative dates and `TODAY()` (default UTC). */
  timeZone: requestTimeZoneSchema.optional(),
})
export type ReportPreviewInput = z.infer<typeof reportPreviewSchema>

// ---------- Count all (flat lists) ----------

export const reportCountSchema = z.object({
  params: z.record(z.string(), z.unknown()).optional(),
})
export type ReportCountInput = z.infer<typeof reportCountSchema>

// ---------- Materialisation ----------

export const reportMaterializationUpdateSchema = z.object({
  id: uuid(),
  /** `null` turns materialisation off. */
  policy: z
    .object({
      refreshPolicy: z.enum(['interval', 'on_change']),
      intervalMinutes: z.number().int().min(15).max(1440).optional(),
      parameterSets: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
    })
    .nullable(),
})
export type ReportMaterializationUpdateInput = z.infer<typeof reportMaterializationUpdateSchema>

// ---------- Dashboards ----------

const tileModeSchema = z.enum(['inline', 'summary', 'chart-only'])

const parameterBindingSchema = z.union([
  z.object({ source: z.literal('literal'), value: z.unknown() }),
  z.object({ source: z.literal('parameter'), parameter: z.string().min(1) }),
  z.object({ source: z.literal('record-field'), recordField: z.string().min(1) }),
])

export const DASHBOARD_TILE_KINDS = ['report', 'metric', 'gauge', 'text', 'record_list'] as const
export type DashboardTileKind = (typeof DASHBOARD_TILE_KINDS)[number]

export const DASHBOARD_TONES = ['success', 'warning', 'error', 'neutral'] as const
const toneSchema = z.enum(DASHBOARD_TONES)
const thresholdSchema = z.object({ upTo: z.number().finite().nullable(), tone: toneSchema })

const metricTargetSchema = z.union([
  z.object({ source: z.literal('number'), value: z.number().finite() }),
  z.object({ source: z.literal('parameter'), parameter: z.string().min(1).max(120) }),
])

const metricConfigSchema = z.object({
  measure: z.string().min(1).max(200),
  label: z.string().trim().max(200).optional(),
  target: metricTargetSchema.optional(),
  thresholds: z.array(thresholdSchema).max(10).optional(),
  comparison: z.enum(['previous_period', 'same_period_last_year', 'none']).default('none'),
})
export type MetricTileConfig = z.infer<typeof metricConfigSchema>

const gaugeConfigSchema = z.object({
  measure: z.string().min(1).max(200),
  min: z.number().finite().default(0),
  max: z.number().finite(),
  bands: z.array(thresholdSchema).max(10).optional(),
}).refine((gauge) => gauge.max > gauge.min, { message: 'gauge max must be greater than min', path: ['max'] })
export type GaugeTileConfig = z.infer<typeof gaugeConfigSchema>

const textConfigSchema = z.object({
  markdown: z.string().max(10_000),
})

export const RECORD_LIST_MAX_COLUMNS = 5
export const RECORD_LIST_MAX_LIMIT = 20

const recordListConfigSchema = z.object({
  datasetId: datasetIdSchema,
  filters: z.array(filterSchema).max(20).default([]),
  columns: z.array(z.string().min(1).max(200)).min(1).max(RECORD_LIST_MAX_COLUMNS),
  sort: z.array(sortSchema).max(3).default([]),
  limit: z.number().int().min(1).max(RECORD_LIST_MAX_LIMIT).default(10),
})
export type RecordListTileConfig = z.infer<typeof recordListConfigSchema>

const dashboardTileSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.enum(DASHBOARD_TILE_KINDS).default('report'),
  /** Required for `report`, `metric` and `gauge` tiles. */
  reportId: uuid().optional(),
  x: z.number().int().min(0).max(1000),
  y: z.number().int().min(0).max(10_000),
  w: z.number().int().min(1).max(48),
  h: z.number().int().min(1).max(96),
  mode: tileModeSchema.default('inline'),
  title: z.string().trim().max(200).optional(),
  paramBindings: z.record(z.string(), parameterBindingSchema).optional(),
  metric: metricConfigSchema.optional(),
  gauge: gaugeConfigSchema.optional(),
  text: textConfigSchema.optional(),
  recordList: recordListConfigSchema.optional(),
}).superRefine((tile, ctx) => {
  const needsReport = tile.kind === 'report' || tile.kind === 'metric' || tile.kind === 'gauge'
  if (needsReport && !tile.reportId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reportId'], message: `A ${tile.kind} tile needs a report` })
  }
  if (tile.kind === 'metric' && !tile.metric) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['metric'], message: 'A metric tile needs a metric config' })
  }
  if (tile.kind === 'gauge' && !tile.gauge) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['gauge'], message: 'A gauge tile needs a gauge config' })
  }
  if (tile.kind === 'text' && !tile.text) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['text'], message: 'A text tile needs markdown' })
  }
  if (tile.kind === 'record_list' && !tile.recordList) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['recordList'], message: 'A record list tile needs a list config' })
  }
})
export type DashboardTileInput = z.infer<typeof dashboardTileSchema>

const dashboardGridSchema = z.object({
  cols: z.number().int().min(1).max(48).default(12),
  rowHeight: z.number().int().min(20).max(400).default(80),
  gap: z.number().int().min(0).max(64).default(8),
})

const tileLayoutSchema = z.object({
  id: z.string().min(1).max(80),
  x: z.number().int().min(0).max(1000),
  y: z.number().int().min(0).max(10_000),
  w: z.number().int().min(1).max(48),
  h: z.number().int().min(1).max(96),
})
export type TileLayoutInput = z.infer<typeof tileLayoutSchema>

export const dashboardLayoutSchema = z.object({
  grid: dashboardGridSchema.default({ cols: 12, rowHeight: 80, gap: 8 }),
  tiles: z.array(dashboardTileSchema).max(60),
  /** Edited tablet (`md`, 6 cols) / phone (`sm`, 1 col) layouts; derived by reflow when absent. */
  breakpoints: z
    .object({
      md: z.array(tileLayoutSchema).max(60).optional(),
      sm: z.array(tileLayoutSchema).max(60).optional(),
    })
    .optional(),
})
  .superRefine((layout, ctx) => {
    const ids = new Set<string>()
    layout.tiles.forEach((tile, idx) => {
      if (ids.has(tile.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tiles', idx, 'id'],
          message: `Duplicate tile id '${tile.id}'`,
        })
      }
      ids.add(tile.id)
    })
  })
export type DashboardLayoutInput = z.infer<typeof dashboardLayoutSchema>

export const DASHBOARD_MAX_FILTERS = 5
export const DASHBOARD_REFRESH_INTERVALS = [5, 15, 60] as const

const dashboardFilterOptionSchema = z.object({
  value: z.union([z.string().max(500), z.number().finite(), z.boolean()]),
  label: z.string().trim().max(200).optional(),
})

const dashboardFilterSchema = z.object({
  id: z.string().min(1).max(80).regex(/^[a-zA-Z0-9_-]+$/),
  label: z.string().trim().min(1).max(200),
  source: z.union([
    z.object({ type: z.literal('field'), datasetId: datasetIdSchema, field: z.string().min(1).max(200) }),
    z.object({ type: z.literal('static'), options: z.array(dashboardFilterOptionSchema).min(1).max(200) }),
  ]),
  mode: z.enum(['single', 'multi', 'date_range']),
  defaultValue: z.unknown().optional(),
})
export type DashboardFilterInput = z.infer<typeof dashboardFilterSchema>

export const dashboardFiltersSchema = z.object({
  filters: z.array(dashboardFilterSchema).max(DASHBOARD_MAX_FILTERS).default([]),
  /** `tileId -> filterId -> field` in the tile's dataset. Unmapped tiles ignore the filter. */
  mappings: z.record(z.string().min(1).max(80), z.record(z.string().min(1).max(80), z.string().min(1).max(200))).default({}),
}).superRefine((value, ctx) => {
  const ids = new Set<string>()
  value.filters.forEach((filter, idx) => {
    if (ids.has(filter.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['filters', idx, 'id'], message: `Duplicate filter id '${filter.id}'` })
    ids.add(filter.id)
  })
  for (const [tileId, mapping] of Object.entries(value.mappings)) {
    for (const filterId of Object.keys(mapping)) {
      if (!ids.has(filterId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mappings', tileId, filterId], message: `Unknown filter '${filterId}'` })
    }
  }
})
export type DashboardFiltersInput = z.infer<typeof dashboardFiltersSchema>

const refreshIntervalSchema = z
  .number()
  .int()
  .refine((value) => (DASHBOARD_REFRESH_INTERVALS as readonly number[]).includes(value), { message: 'refresh interval must be 5, 15 or 60 minutes' })
  .nullable()

export const dashboardCreateSchema = z.object({
  folderId: uuid(),
  name: nameSchema,
  description: descriptionSchema.optional().nullable(),
  layout: dashboardLayoutSchema,
  parameters: z.array(parameterDefSchema).optional(),
  filters: dashboardFiltersSchema.optional(),
  refreshIntervalMinutes: refreshIntervalSchema.optional(),
})
export type DashboardCreateInput = z.infer<typeof dashboardCreateSchema>

export const dashboardUpdateSchema = z.object({
  id: uuid(),
  folderId: uuid().optional(),
  name: nameSchema.optional(),
  description: descriptionSchema.optional().nullable(),
  layout: dashboardLayoutSchema.optional(),
  parameters: z.array(parameterDefSchema).optional(),
  filters: dashboardFiltersSchema.optional(),
  refreshIntervalMinutes: refreshIntervalSchema.optional(),
  version: z.number().int().min(1).optional(),
})
export type DashboardUpdateInput = z.infer<typeof dashboardUpdateSchema>

export const dashboardDeleteSchema = z.object({
  id: uuid(),
})
export type DashboardDeleteInput = z.infer<typeof dashboardDeleteSchema>

export const dashboardMoveSchema = z.object({
  id: uuid(),
  folderId: uuid(),
})
export type DashboardMoveInput = z.infer<typeof dashboardMoveSchema>

/** Duplicate a dashboard (layout, tiles, parameters, filters, auto-refresh) into a folder the caller can edit. */
export const dashboardDuplicateBodySchema = z.object({
  name: nameSchema,
  folderId: uuid(),
})
export const dashboardDuplicateSchema = dashboardDuplicateBodySchema.extend({ id: uuid() })
export type DashboardDuplicateInput = z.infer<typeof dashboardDuplicateSchema>

export const dashboardFilterValuesSchema = z.record(z.string().min(1).max(80), z.unknown())

export const dashboardRunSchema = z.object({
  params: z.record(z.string(), z.unknown()).optional(),
  /** Dashboard filter selections, `filterId -> value` (as the per-tile run takes them). */
  filters: dashboardFilterValuesSchema.optional(),
  /** `specified_user` dashboards with `allowViewAs`: run as this user (self or a subordinate). */
  viewAsUserId: uuid().optional(),
  embedId: uuid().optional(),
  /** `interactive` for first paint / embeds (3 s per tile), `run` (default) for refresh. */
  tier: z.enum(['interactive', 'run']).optional(),
  /** Skip the result cache and materialisations (Refresh). */
  refresh: z.boolean().optional(),
  /** Report timezone for every tile (default UTC). */
  timeZone: requestTimeZoneSchema.optional(),
})
export type DashboardRunInput = z.infer<typeof dashboardRunSchema>

export const dashboardTileRunSchema = z.object({
  params: z.record(z.string(), z.unknown()).optional(),
  /** Dashboard filter selections, `filterId -> value`. */
  filters: dashboardFilterValuesSchema.optional(),
  /** `specified_user` dashboards with `allowViewAs`: run as this user (self or a subordinate). */
  viewAsUserId: uuid().optional(),
  embedId: uuid().optional(),
  tier: z.enum(['interactive', 'run']).optional(),
  refresh: z.boolean().optional(),
  /** Report timezone for date buckets, relative dates and `TODAY()` (default UTC). */
  timeZone: requestTimeZoneSchema.optional(),
})
export type DashboardTileRunInput = z.infer<typeof dashboardTileRunSchema>

export const DASHBOARD_RUN_AS_MODES = ['viewer', 'specified_user'] as const
export type DashboardRunAsMode = (typeof DASHBOARD_RUN_AS_MODES)[number]

export const dashboardRunAsBodySchema = z.object({
  mode: z.enum(DASHBOARD_RUN_AS_MODES),
  runAsUserId: uuid().nullable().optional(),
  allowViewAs: z.boolean().optional(),
})

export const dashboardRunAsSchema = dashboardRunAsBodySchema.extend({ id: uuid() }).superRefine((value, ctx) => {
  if (value.mode === 'specified_user' && !value.runAsUserId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['runAsUserId'], message: 'Pick the user the dashboard runs as' })
  }
})
export type DashboardRunAsInput = z.infer<typeof dashboardRunAsSchema>

export const datasetValuesQuerySchema = z.object({
  field: z.string().min(1).max(200),
  search: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})
export type DatasetValuesQuery = z.infer<typeof datasetValuesQuerySchema>

// ---------- Embeds ----------

export const embedArtifactTypeSchema = z.enum(['report', 'dashboard'])

const embedParamBindingSchema = z.union([
  z.object({ source: z.literal('literal'), value: z.unknown() }),
  z.object({ source: z.literal('record-field'), recordField: z.string().min(1).max(120) }),
])

/**
 * Host spot id. Checked against the generated host registry (declared in each
 * module's `extension-points.ts`) by the embed commands, which load it.
 */
const embedSpotSchema = z.string().min(1).max(200)

export const embedPlacementSchema = z.enum(['bottom'])
export const embedSizeSchema = z.enum(['compact', 'normal', 'tall'])

export const embedCreateSchema = z.object({
  hostSpotId: embedSpotSchema,
  /** Derived from `hostSpotId` when omitted; must match the spot's entity when given. */
  hostEntityId: z.string().min(1).max(120).optional(),
  artifactType: embedArtifactTypeSchema,
  artifactId: uuid(),
  paramBindings: z.record(z.string(), embedParamBindingSchema).optional(),
  displayTitle: z.string().trim().max(200).optional().nullable(),
  position: z.number().int().min(0).max(1000).optional(),
  enabled: z.boolean().optional(),
  placement: embedPlacementSchema.optional(),
  size: embedSizeSchema.optional(),
  /** Omitted: collapsed when the index guard flags the bindings, expanded otherwise. */
  collapsed: z.boolean().optional(),
  visibility: embedVisibilitySchema.optional().nullable(),
})
export type EmbedCreateInput = z.infer<typeof embedCreateSchema>

export const embedUpdateSchema = z.object({
  id: uuid(),
  hostSpotId: embedSpotSchema.optional(),
  hostEntityId: z.string().min(1).max(120).optional(),
  artifactType: embedArtifactTypeSchema.optional(),
  artifactId: uuid().optional(),
  paramBindings: z.record(z.string(), embedParamBindingSchema).optional(),
  displayTitle: z.string().trim().max(200).optional().nullable(),
  position: z.number().int().min(0).max(1000).optional(),
  enabled: z.boolean().optional(),
  placement: embedPlacementSchema.optional(),
  size: embedSizeSchema.optional(),
  collapsed: z.boolean().optional(),
  visibility: embedVisibilitySchema.optional().nullable(),
})
export type EmbedUpdateInput = z.infer<typeof embedUpdateSchema>

export const embedDeleteSchema = z.object({
  id: uuid(),
})
export type EmbedDeleteInput = z.infer<typeof embedDeleteSchema>

// ---------- Schedules ----------

/**
 * Cadence formats recognized by `parseCadence` and the workers:
 *  - `daily@<HH:MM>`                e.g. `daily@09:00`
 *  - `weekly:<dow>[,<dow>…]@<HH:MM>` e.g. `weekly:mon@09:00`, `weekly:mon,wed@09:00`
 *  - `monthly:<day>@<HH:MM>`        e.g. `monthly:1@09:00` (day 1..28 or `last`)
 *  - `cron:<expression>`            standard 5-field cron expression
 */
const cadenceSchema = z.string().trim().min(1).max(200).refine(
  (value) => isValidCadence(value),
  { message: 'Cadence must be `daily@<HH:MM>`, `weekly:<dow>[,<dow>…]@<HH:MM>`, `monthly:<1..28|last>@<HH:MM>`, or `cron:<5-field expression>`' },
)

const timezoneSchema = z.string().trim().min(1).max(80).refine(
  (value) => isValidTimeZone(value),
  { message: 'Timezone must be a valid IANA timezone name' },
)

const recipientSchema = z.union([
  z.object({ type: z.literal('user'), userId: uuid() }),
  z.object({ type: z.literal('role'), roleId: uuid() }),
  z.object({ type: z.literal('email'), email: z.string().email() }),
])
export type ScheduleRecipient = z.infer<typeof recipientSchema>

export const SCHEDULE_FORMATS = ['csv', 'xlsx', 'json', 'xml', 'markdown', 'pdf'] as const
export type ScheduleFormat = (typeof SCHEDULE_FORMATS)[number]

const scheduleFormatsSchema = z
  .array(z.enum(SCHEDULE_FORMATS))
  .min(1)
  .max(SCHEDULE_FORMATS.length)
  .refine((formats) => new Set(formats).size === formats.length, { message: 'Formats must be unique' })

export const SCHEDULE_RUN_AS = ['recipient', 'owner'] as const
export type ScheduleRunAs = (typeof SCHEDULE_RUN_AS)[number]
const scheduleRunAsSchema = z.enum(SCHEDULE_RUN_AS)

// ---------- Conditional alerts (spec 8) ----------

export const ALERT_CONDITION_OPS = ['>', '>=', '<', '<=', '=', 'changed_by_pct'] as const
export type AlertConditionOp = (typeof ALERT_CONDITION_OPS)[number]
export const ALERT_CONDITION_SCOPES = ['total', 'any_group', 'all_groups'] as const
export type AlertConditionScope = (typeof ALERT_CONDITION_SCOPES)[number]
export const ALERT_CHANNELS = ['email', 'in_app'] as const
export type AlertChannel = (typeof ALERT_CHANNELS)[number]

/**
 * Send a schedule only when a condition on a summary measure holds.
 * `measure` is an output column of the report (measure or summary-formula
 * alias). `compareTo: 'previous_run'` compares against the value observed on
 * the previous run instead of `value` (`changed_by_pct` always does).
 */
export const alertConditionSchema = z
  .object({
    measure: z.string().trim().min(1).max(200),
    op: z.enum(ALERT_CONDITION_OPS),
    value: z.number().finite(),
    compareTo: z.literal('previous_run').optional(),
    scope: z.enum(ALERT_CONDITION_SCOPES).optional(),
    notifyOnce: z.boolean().optional(),
    channels: z
      .array(z.enum(ALERT_CHANNELS))
      .min(1)
      .max(ALERT_CHANNELS.length)
      .refine((channels) => new Set(channels).size === channels.length, { message: 'Channels must be unique' })
      .optional(),
  })
  .refine((condition) => condition.op !== 'changed_by_pct' || condition.value >= 0, {
    message: 'changed_by_pct needs a non-negative percentage',
    path: ['value'],
  })
export type AlertCondition = z.infer<typeof alertConditionSchema>

export const scheduleCreateSchema = z.object({
  reportId: uuid(),
  name: nameSchema,
  cadence: cadenceSchema,
  timezone: timezoneSchema,
  recipients: z.array(recipientSchema).min(1).max(50),
  params: z.record(z.string(), z.unknown()).optional(),
  formats: scheduleFormatsSchema.optional(),
  enabled: z.boolean().optional(),
  runAs: scheduleRunAsSchema.optional(),
  /** Grouped reports: attach the files with the Details rows under each group. */
  exportDetails: z.boolean().optional(),
  condition: alertConditionSchema.nullable().optional(),
})
export type ScheduleCreateInput = z.infer<typeof scheduleCreateSchema>

export const scheduleUpdateSchema = z.object({
  id: uuid(),
  name: nameSchema.optional(),
  cadence: cadenceSchema.optional(),
  timezone: timezoneSchema.optional(),
  recipients: z.array(recipientSchema).min(1).max(50).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  formats: scheduleFormatsSchema.optional(),
  enabled: z.boolean().optional(),
  runAs: scheduleRunAsSchema.optional(),
  /** Grouped reports: attach the files with the Details rows under each group. */
  exportDetails: z.boolean().optional(),
  condition: alertConditionSchema.nullable().optional(),
})
export type ScheduleUpdateInput = z.infer<typeof scheduleUpdateSchema>

export const scheduleDeleteSchema = z.object({
  id: uuid(),
})
export type ScheduleDeleteInput = z.infer<typeof scheduleDeleteSchema>

// ---------- Reporting snapshots (spec 8) ----------

export const SNAPSHOT_RETENTION_DEFAULT_DAYS = 730
export const SNAPSHOT_RETENTION_MAX_DAYS = 3650
const retentionDaysSchema = z.number().int().min(1).max(SNAPSHOT_RETENTION_MAX_DAYS)

export const snapshotCreateSchema = z.object({
  reportId: uuid(),
  name: nameSchema,
  cadence: cadenceSchema,
  timezone: timezoneSchema,
  params: z.record(z.string(), z.unknown()).optional(),
  retentionDays: retentionDaysSchema.optional(),
  enabled: z.boolean().optional(),
})
export type SnapshotCreateInput = z.infer<typeof snapshotCreateSchema>

export const snapshotUpdateSchema = z.object({
  id: uuid(),
  name: nameSchema.optional(),
  cadence: cadenceSchema.optional(),
  timezone: timezoneSchema.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  retentionDays: retentionDaysSchema.optional(),
  enabled: z.boolean().optional(),
  /** Queue a capture at the next runner tick. */
  captureNow: z.boolean().optional(),
})
export type SnapshotUpdateInput = z.infer<typeof snapshotUpdateSchema>

export const snapshotDeleteSchema = z.object({
  id: uuid(),
})
export type SnapshotDeleteInput = z.infer<typeof snapshotDeleteSchema>
