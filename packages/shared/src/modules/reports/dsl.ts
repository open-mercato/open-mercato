import type { EntityId } from '@open-mercato/shared/modules/entities'

// ---------- Field kinds ----------

export type DatasetFieldKind =
  | 'id'
  | 'text'
  | 'integer'
  | 'float'
  | 'money'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'enum'
  | 'fk'
  | 'custom_field'
  | 'json'

export type Aggregation =
  | 'count'
  | 'count_distinct'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'

export type DateRangeToken =
  | 'today'
  | 'yesterday'
  | 'last_24h'
  | 'last_7_days'
  | 'last_30_days'
  | 'mtd'
  | 'last_month'
  | 'qtd'
  | 'last_quarter'
  | 'ytd'
  | 'last_year'
  | 'custom'

export type ParameterDef = {
  key: string
  labelKey?: string
  kind: 'string' | 'number' | 'boolean' | 'date' | 'date_range' | 'fk' | 'enum'
  defaultValue?: unknown
  required?: boolean
  /** For `fk` parameters: the related dataset id (e.g. `customers.people`). */
  relatedDatasetId?: string
  /** For `enum` parameters: allowed values. */
  options?: Array<string | number | { value: string | number; labelKey?: string }>
}

// ---------- Filter / sort / measure expressions ----------

export type FilterOp =
  | 'eq'
  | 'ne'
  | 'in'
  | 'nin'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'is_null'
  | 'is_not_null'
  | 'between'

export type RelativeDateAnchor = 'today' | 'now' | 'start_of_week' | 'start_of_month' | 'start_of_quarter' | 'start_of_year'
export type RelativeDateUnit = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year'
export type RelativeDateOp = 'before' | 'after' | 'on' | 'within'

export type RelativeDateFilter = {
  kind: 'relative_date'
  field: string
  op: RelativeDateOp
  anchor: RelativeDateAnchor
  /** Signed offset from the anchor in `unit`s (default 0). */
  offset?: number
  unit?: RelativeDateUnit
}

export type FilterExpr =
  | { kind: 'literal'; field: string; op: FilterOp; value: unknown }
  | { kind: 'parameter'; field: string; op: FilterOp; parameter: string }
  | { kind: 'date_range'; field: string; token: DateRangeToken; from?: string; to?: string }
  | RelativeDateFilter
  | { kind: 'group'; op: 'and' | 'or'; children: FilterExpr[] }

/**
 * `defined` sorts an enum field in its defined order (`orderSource`, else
 * the static `options` order), values outside the order last, alphabetically.
 * On fields without a defined order it sorts ascending.
 */
export type SortDirection = 'asc' | 'desc' | 'defined'
export type Sort = { field: string; dir: SortDirection }

export type MeasureExpr = {
  field: string
  aggregation: Aggregation
  alias?: string
}

// ---------- Dataset fields ----------

export type DatasetFieldBase = {
  key: string
  labelKey: string
  kind: DatasetFieldKind
  description?: string
  /** Aggregations the executor is allowed to apply. Omitted = no aggregation supported. */
  aggregations?: Aggregation[]
  /** Whether this field is filterable. Defaults to true for non-`json` fields. */
  filterable?: boolean
  /** Whether the field is sortable. Defaults to filterable. */
  sortable?: boolean
  /** For `money` fields: the dataset field holding each row's ISO currency code. */
  currencyField?: string
  /** For `money` fields: a fixed ISO currency code when the dataset is single-currency. */
  currency?: string
  /** Display defaults; the viewer's locale and timezone still apply. */
  format?: FieldFormat
  /**
   * The column is encrypted at rest. Encrypted fields can never be dimensions,
   * measures or range filters (SQL aggregation compares ciphertext);
   * `defineDataset` derives `groupable: false, aggregatable: false`.
   */
  encrypted?: boolean
  /** Whether the field can be a group key. Defaults to true unless encrypted / json. */
  groupable?: boolean
  /** Whether the field can feed a measure. Defaults to true unless encrypted. */
  aggregatable?: boolean
}

export type DatasetEnumField = DatasetFieldBase & {
  kind: 'enum'
  /** Dictionary id (e.g. `sales.order_status`) used to render labels and option lists. */
  dictionary?: string
  /** Static enum options, when not backed by a dictionary. */
  options?: Array<string | number | { value: string | number; labelKey?: string }>
  /**
   * Labels read at run time in the run's tenant / organization scope.
   * - No `kind`: rows of `entityType` matching `where` whose `valueField` equals
   *   the cell value show their `labelField`.
   * - `dictionary`: entries of the `dictionaries` module's dictionary `dictionaryKey`.
   */
  labelSource?: EnumLabelSource
  /**
   * Defined order of the enum values, read at run time in the run's tenant /
   * organization scope. Group keys of this field sort in this order unless
   * the report sorts explicitly. Precedence: `orderSource`, then `options`.
   */
  orderSource?: EnumOrderSource
}

/**
 * Where an enum's display labels come from (see `DatasetEnumField.labelSource`).
 * `where` keys are column names of `entityType`.
 */
export type EnumLabelSource =
  | { kind?: undefined; entityType: string; valueField: string; labelField: string; where?: Record<string, string> }
  | { kind: 'dictionary'; dictionaryKey: string }

/**
 * Where an enum's defined order comes from.
 * - `value`: rows of `entityType` (matching `where`) whose `valueField` equals
 *   the enum value carry the position in `orderField` (mirrors `labelSource`).
 * - `foreignKey`: the dataset row has a sibling fk `field` to `entityType`,
 *   ordered by `orderField`. Use it when the enum value itself has no order
 *   row (e.g. deals store a dictionary value next to a pipeline stage id).
 * - `dictionary`: entries of the `dictionaries` module's dictionary
 *   `dictionaryKey`, by entry `position`, then `label`.
 * `valueField`, `orderField` and `where` keys are column names of the entity.
 */
export type EnumOrderSource =
  | { kind: 'value'; entityType: string; valueField: string; orderField: string; where?: Record<string, string> }
  | { kind: 'foreignKey'; field: string; entityType: string; orderField: string }
  | { kind: 'dictionary'; dictionaryKey: string }

export type DatasetFkField = DatasetFieldBase & {
  kind: 'fk'
  /** The dataset id to join to via `joins[].id`. */
  joinTo: string
  /**
   * Labels read at run time from the referenced entity when the field has no
   * label join (e.g. an owner user id): rows of `entityType` whose `valueField`
   * equals the cell value show their `labelField`, else `fallbackLabelField`.
   */
  labelSource?: { entityType: string; valueField: string; labelField: string; fallbackLabelField?: string }
}

export type DatasetCustomField = DatasetFieldBase & {
  kind: 'custom_field'
  customField: {
    entityId: EntityId
    key: string
    valueKind: 'text' | 'integer' | 'float' | 'boolean' | 'select' | 'date' | 'datetime' | 'json'
  }
}

export type DatasetField =
  | DatasetFieldBase
  | DatasetEnumField
  | DatasetFkField
  | DatasetCustomField

// ---------- Joins ----------

export type DatasetJoin = {
  id: string
  /** Dataset id this join points to (e.g. `customers.people`). */
  dataset: string
  on: { local: string; remote: string }
  cardinality: 'one-to-one' | 'many-to-one' | 'one-to-many' | 'many-to-many'
  description?: string
  /**
   * Name of the joined record as the builder shows it ("Customer", "Contact person").
   * Defaults to the joined dataset's label, which is ambiguous when two joins
   * reach the same dataset.
   */
  labelKey?: string
  /** Field of the joined dataset shown instead of the raw id for fk fields that `joinTo` this join. */
  labelField?: string
}

/**
 * One-to-many relation used by cross filters ("orders with / without
 * lines"). Compiled to `[NOT] EXISTS` on the related dataset's table with its
 * own tenant / organization guard. `through` names a link table when the
 * relation is many-to-many (e.g. companies ↔ deals).
 */
export type DatasetRelation = {
  id: string
  /** Related dataset id; its `requiredFeatures` and field ACL apply. */
  dataset: string
  /** Base column (`local`) matched against the related column (`remote`), or the link table columns. */
  on: { local: string; remote: string }
  through?: { table: string; local: string; remote: string }
  labelKey?: string
}

// ---------- Field-ACL map ----------

/**
 * Maps field paths (`field` or `join.field`) to required ACL features.
 * A user must have **at least one** of the listed features for the field
 * to be visible / filterable / aggregatable.
 */
export type DatasetFieldAclMap = Record<string, string[]>

// ---------- Dataset ----------

export type Dataset = {
  id: string
  moduleId: string
  labelKey: string
  descriptionKey?: string
  entityType: EntityId
  /** Features required to even discover this dataset. */
  requiredFeatures?: string[]
  fields: DatasetField[]
  joins?: DatasetJoin[]
  /** One-to-many relations available to cross filters. */
  relations?: DatasetRelation[]
  fieldAcl?: DatasetFieldAclMap
  defaultSort?: Sort[]
  /** Optional, defaults to 100. Hard cap is enforced by the platform (`pageSize <= 100`). */
  defaultPageSize?: number
  /** Optional list of parameter declarations baked into the dataset. */
  parameters?: ParameterDef[]
  /**
   * Row visibility. `'organization'`: every user with the same features sees
   * the same rows (no per-user row-level RBAC), so scheduled deliveries can
   * run once per feature set. `'user'` (default): rows may differ per user,
   * so deliveries run once per recipient.
   */
  rowScope?: 'organization' | 'user'
  /**
   * Fields backed by a database index (leading column or covered for the
   * tenant/organization scope). Used for builder warnings on `large` datasets.
   */
  indexedFields?: string[]
  /** The primary table is expected to hold 1M+ rows per organization. */
  large?: boolean
  /**
   * Backend record page for a row, with `{id}` replaced by the row id
   * (e.g. `/backend/sales/orders/{id}`). Dashboard record-list tiles link rows
   * to it; datasets without it render rows without links.
   */
  recordHref?: string
}

/**
 * Declare a dataset for the reports module.
 *
 * Datasets are auto-discovered from each module's `reports.ts` file via the
 * platform generator (see `packages/cli/src/lib/generators/module-registry.ts`).
 * Field-level ACL is enforced at three points (builder load, save, run);
 * see `packages/core/src/modules/reports/lib/field-redact.ts`.
 */
export function defineDataset(spec: Dataset): Dataset {
  if (!spec.id || !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(spec.id)) {
    throw new Error(`defineDataset: id must match '<module>.<entity>' (got '${spec.id}')`)
  }
  if (!spec.moduleId) throw new Error(`defineDataset(${spec.id}): moduleId is required`)
  if (!spec.entityType) throw new Error(`defineDataset(${spec.id}): entityType is required`)
  if (!spec.fields?.length) throw new Error(`defineDataset(${spec.id}): at least one field is required`)
  for (const field of spec.fields) {
    const orderSource = field.kind === 'enum' ? (field as DatasetEnumField).orderSource : undefined
    if (!orderSource) continue
    if (orderSource.kind === 'dictionary') {
      if (!orderSource.dictionaryKey) throw new Error(`defineDataset(${spec.id}): orderSource of '${field.key}' needs dictionaryKey`)
      continue
    }
    if (!orderSource.entityType || !orderSource.orderField) {
      throw new Error(`defineDataset(${spec.id}): orderSource of '${field.key}' needs entityType and orderField`)
    }
    if (orderSource.kind === 'value' && !orderSource.valueField) {
      throw new Error(`defineDataset(${spec.id}): orderSource of '${field.key}' needs valueField`)
    }
    if (orderSource.kind === 'foreignKey' && !spec.fields.some((entry) => entry.key === orderSource.field)) {
      throw new Error(`defineDataset(${spec.id}): orderSource of '${field.key}' references unknown field '${orderSource.field}'`)
    }
  }
  if (!spec.fields.some((field) => field.encrypted === true)) return spec
  return {
    ...spec,
    fields: spec.fields.map((field) =>
      field.encrypted === true ? { ...field, groupable: false, aggregatable: false } : field,
    ),
  }
}

/** Date bucket sizes for date / datetime group keys (weeks are ISO, Monday first). */
export type DateGranularity = 'day' | 'week' | 'month' | 'quarter' | 'year'
export const DATE_GRANULARITIES: readonly DateGranularity[] = ['day', 'week', 'month', 'quarter', 'year']

/** Whether a dataset field can be a group key in SQL aggregation. */
export function isFieldGroupable(field: Pick<DatasetFieldBase, 'kind' | 'encrypted' | 'groupable'>): boolean {
  if (field.encrypted === true) return false
  if (field.groupable !== undefined) return field.groupable
  return field.kind !== 'json'
}

/** Whether a dataset field can feed a measure in SQL aggregation. */
export function isFieldAggregatable(field: Pick<DatasetFieldBase, 'kind' | 'encrypted' | 'aggregatable'>): boolean {
  if (field.encrypted === true) return false
  if (field.aggregatable !== undefined) return field.aggregatable
  return field.kind !== 'json'
}

/** Granularities offered for a field (date / datetime kinds only). */
export function fieldGranularities(field: Pick<DatasetFieldBase, 'kind'>): DateGranularity[] {
  return field.kind === 'date' || field.kind === 'datetime' ? [...DATE_GRANULARITIES] : []
}

/** Convenience helper to declare a measure expression. */
export function defineMeasure(field: string, aggregation: Aggregation, alias?: string): MeasureExpr {
  return { field, aggregation, alias }
}

/**
 * The single measure-alias rule shared by the builder UI, the aggregator and
 * the definition validator. An explicit alias wins; otherwise the alias is
 * `<aggregation>_<field>` with every non `[a-zA-Z0-9_]` character replaced
 * by `_` (so `cf:vip` → `sum_cf_vip`). A `count` over an empty / wildcard
 * field is simply `count`.
 */
export function measureAlias(measure: Pick<MeasureExpr, 'field' | 'aggregation' | 'alias'>): string {
  if (measure.alias && measure.alias.trim().length > 0) return measure.alias.trim()
  const sanitized = measure.field.replace(/[^a-zA-Z0-9_]/g, '_')
  if (measure.aggregation === 'count' && (sanitized === '_' || sanitized === '')) return 'count'
  return `${measure.aggregation}_${sanitized}`
}

/**
 * Group keys a chart definition aggregates by. When `groupBy` is empty the
 * chart's `xField` is the implicit group key, so a chart with an X axis and
 * measures always yields one row per X value (client and server agree).
 */
export function effectiveChartGroupBy(definition: { groupBy?: string[]; chart: Pick<ChartSpec, 'xField'> }): string[] {
  if (definition.groupBy && definition.groupBy.length > 0) return definition.groupBy
  return definition.chart.xField ? [definition.chart.xField] : []
}

// ---------- Formatting ----------

export type FieldFormat = {
  /** Fraction digits for numeric output (floats default to 2). */
  precision?: number
  /** Date style for `date` / `datetime` output. */
  dateStyle?: 'short' | 'medium' | 'long'
  /** Render the numeric value as a percentage (`0.25` → `25%`). */
  percent?: boolean
  /** Compact notation (`12 345` → `12K`). */
  compact?: boolean
}

/** Per-report column format overrides keyed by output column key. */
export type ColumnFormats = Record<string, FieldFormat>

/**
 * Column descriptor returned in execution `meta.columns`, one per output
 * column, so clients never guess a column's type from its values.
 */
export type ReportColumnDescriptor = {
  key: string
  labelKey?: string
  /** Author-given label (buckets, formulas); shown when there is no `labelKey`. */
  label?: string
  kind: DatasetFieldKind | 'pivot_cell'
  /** Static currency code when the column is `money` and the code is uniform. */
  currency?: string
  /** Row field holding the row's currency code (money columns). */
  currencyField?: string
  format?: FieldFormat
  /** Enum options (for label rendering). */
  options?: Array<string | number | { value: string | number; labelKey?: string }>
  /** Source dataset field when the column is a measure. */
  sourceField?: string
  /** Label key of `sourceField`, set on measures without an author alias: headers read "SUM · Value". */
  sourceLabelKey?: string
  aggregation?: Aggregation
  /** Date bucket of a group-key column; values are `YYYY-MM-DD` bucket starts in the report timezone. */
  granularity?: DateGranularity
  /** Values of an ordered enum group key in their defined order (chart "Stack by" series order). */
  definedOrder?: string[]
}

// ---------- Report definition shape (shared between server + UI) ----------

// ---------- Authoring features (spec 7: authoring parity) ----------

/** "Show <records> with / without <relation>", plus AND conditions on the related records. */
export type CrossFilter = {
  relation: string
  with: boolean
  /** Literal / relative-date conditions on related-dataset fields (AND). */
  filters?: FilterExpr[]
}

export type BucketRange = { upTo: number; label: string }
export type BucketValueGroup = { label: string; values: Array<string | number | boolean> }

/**
 * A computed category column: numeric `ranges` (value ≤ `upTo`, first match
 * wins) or value `groups`. Usable as a column or a group key under `alias`.
 */
export type BucketDef = {
  alias: string
  label?: string
  field: string
  kind: 'ranges' | 'values'
  ranges?: BucketRange[]
  groups?: BucketValueGroup[]
  /** Label of values that match no range / group (and of empty values). */
  otherLabel?: string
}

export type FormulaKind = 'number' | 'money' | 'percent' | 'date' | 'text'

/**
 * Row-level formulas (`formulas`) compile to SQL over dataset fields;
 * summary formulas (`summaryFormulas`) evaluate after aggregation over
 * measure aliases. Grammar: `+ - * /`, comparisons, `AND` / `OR` / `NOT`,
 * `IF`, `ROUND`, `ABS`, `COALESCE`, `DATE_DIFF(unit, a, b)`, `TODAY()`.
 */
export type FormulaDef = {
  alias: string
  label?: string
  expr: string
  kind: FormulaKind
}

export type ConditionalFormatTone = 'success' | 'warning' | 'error' | 'info' | 'neutral'
export type ConditionalFormatOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'between' | 'is_null' | 'is_not_null'
export type ConditionalFormatRule = { op: ConditionalFormatOp; value?: unknown; tone: ConditionalFormatTone }
/** Up to 3 rules per column; the first matching rule decides the tone. */
export type ConditionalFormat = { column: string; rules: ConditionalFormatRule[] }

/** Optional authoring fields shared by every report type. */
export type ReportAuthoring = {
  /** Custom filter logic over the 1-based positions of `filters`, e.g. `1 AND (2 OR 3)`. */
  filterLogic?: string
  crossFilters?: CrossFilter[]
  buckets?: BucketDef[]
  formulas?: FormulaDef[]
  conditionalFormats?: ConditionalFormat[]
}

/** Aggregated-report extras: summary formulas over measure aliases. */
export type ReportSummaryAuthoring = {
  summaryFormulas?: FormulaDef[]
}

export type ChartKind = 'bar' | 'line' | 'pie' | 'area' | 'donut' | 'scatter' | 'combo' | 'funnel'

export type ChartSpec = {
  type: ChartKind
  /** Field on the X axis. Must be a categorical dataset field (or a declared groupBy key). */
  xField: string
  /** Measure aliases plotted as Y series. Must be produced by `measures[]` when declared. */
  yFields: string[]
  /**
   * Group key whose values break the single Y measure into series (bar / line /
   * area only, "Stack by"). Must be a `groupBy` key other than `xField`.
   */
  seriesField?: string
  stacked?: boolean
  showLegend?: boolean
  /** Reserved for richer styling later (axis labels, palette overrides). */
  xAxisLabel?: string
  yAxisLabel?: string
  palette?: string[]
}

export type ReportDefinition = ReportAuthoring & (
  | {
      type: 'flat_list'
      fields: string[]
      filters: FilterExpr[]
      /** Per-report column format overrides (keyed by output column). */
      columnFormats?: ColumnFormats
      sort: Sort[]
      limit?: number
    }
  | {
      type: 'grouped'
      fields: string[]
      groupBy: string[]
      /** Date bucket per group key (`date` / `datetime` fields), e.g. `{ placed_at: 'month' }`. */
      granularity?: Record<string, DateGranularity>
      /** Subtotal rows per group-key prefix plus a grand total (`_level` on each row). */
      rollup?: boolean
      /** Literal conditions on measure / group-key aliases, applied after aggregation. */
      having?: FilterExpr[]
      /** With `limit`: sum the remaining groups into one "Other" row (`_other: true`; count / sum only). */
      otherBucket?: boolean
      /** Subtotal rows per group-key prefix (ROLLUP). Overrides `rollup` when set. */
      showSubtotals?: boolean
      /** Grand total row (ROLLUP). Overrides `rollup` when set. */
      showGrandTotal?: boolean
      /** With 2+ group keys: return only subtotal / total rows (innermost groups hidden). Stored as `hideDetails` before; mapped on read. */
      subtotalsOnly?: boolean
      summaryFormulas?: FormulaDef[]
      measures: MeasureExpr[]
      filters: FilterExpr[]
      /** Per-report column format overrides (keyed by output column). */
      columnFormats?: ColumnFormats
      sort: Sort[]
      limit?: number
    }
  | {
      type: 'pivot'
      rows: string[]
      cols: string[]
      /** Date bucket per group key (`date` / `datetime` fields), e.g. `{ placed_at: 'month' }`. */
      granularity?: Record<string, DateGranularity>
      value: MeasureExpr
      filters: FilterExpr[]
      /** Per-report column format overrides (keyed by output column). */
      columnFormats?: ColumnFormats
    }
  | {
      type: 'chart'
      chart: ChartSpec
      filters: FilterExpr[]
      /** Per-report column format overrides (keyed by output column). */
      columnFormats?: ColumnFormats
      groupBy?: string[]
      /** Date bucket per group key (`date` / `datetime` fields), e.g. `{ placed_at: 'month' }`. */
      granularity?: Record<string, DateGranularity>
      /** Literal conditions on measure / group-key aliases, applied after aggregation. */
      having?: FilterExpr[]
      /** With `limit`: sum the remaining groups into one "Other" point (count / sum only). */
      otherBucket?: boolean
      measures?: MeasureExpr[]
      summaryFormulas?: FormulaDef[]
      limit?: number
    }
  | {
      type: 'summary'
      measures: MeasureExpr[]
      summaryFormulas?: FormulaDef[]
      filters: FilterExpr[]
      /** Per-report column format overrides (keyed by output column). */
      columnFormats?: ColumnFormats
    }
  )

export type ReportType = ReportDefinition['type']
