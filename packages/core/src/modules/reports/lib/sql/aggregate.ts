import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import {
  fieldGranularities,
  isFieldAggregatable,
  isFieldGroupable,
  type BucketDef,
  type Dataset,
  type DatasetField,
  type DatasetFieldKind,
  type DatasetRelation,
  type FilterExpr,
  type FormulaDef,
} from '@open-mercato/shared/modules/reports/dsl'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { Filter as EngineFilter, QueryOptions } from '@open-mercato/shared/lib/query/types'
import { normalizeFilters } from '@open-mercato/shared/lib/query/join-utils'
import {
  isEncryptedLikeField,
  resolveEncryptedLikeFieldSet,
  resolveRegisteredEntityTableName,
} from '@open-mercato/shared/lib/query/engine'
import {
  collectQuerySubscribers,
  entityIdToEventEntity,
  reapplyScopeGuards,
  runBeforeQueryEvent,
} from '@open-mercato/shared/lib/query/query-extension-runner'
import { getEnrichersForEntity } from '@open-mercato/shared/lib/crud/enricher-registry'
import { listEntityMetadataFromRegistry } from '@open-mercato/shared/lib/db/entityMetadata'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { findEntityIdsBySearchTokens } from '@open-mercato/shared/lib/search/tokenLookup'
import { splitFilterExprs, translateFilterExprs, translateFilterTree, UnsupportedFilterError, type FilterCondition } from '../query-translator'
import { datasetIdentifierResolver, FormulaError, validateFormula, type FormulaValueType } from '../formula'
import { rowFormulaCurrency } from '../formula-currency'
import { compileBucketSql, compileFormulaSql } from './formula-sql'
import {
  booleanExpression,
  buildAggregateStatement,
  buildDetailCountStatement,
  buildDetailStatement,
  buildExplainStatement,
  columnNames,
  DETAIL_ID_COLUMN,
  detailColumnName,
  fieldExpression,
  numericExpression,
  temporalExpression,
  type DetailPlan,
  type PlanCondition,
  type PlanCrossFilter,
  type PlanDimension,
  type PlanDimensionOrder,
  type SourcePlan,
  DETAIL_GROUP_COLUMN,
  isDateGranularity,
  isSafeIdentifier,
  planHasOtherRow,
  type AggregateFunction,
  type AggregatePlan,
  type DateGranularity,
  type PlanFilter,
  type PlanHaving,
  type PlanJoin,
  type ResolvedField,
} from './build'
import {
  AggregateBlockedError,
  AggregateNotRowSafeError,
  DatasetNotAggregatableError,
  FieldNotAggregatableError,
  ReportCancelledError,
  ReportTimeoutError,
} from './errors'

export type { AggregateFunction, DateGranularity } from './build'

export type AggregateDimension = {
  /** Dataset field key, `cf:<key>`, or `<joinId>.<field>` for a many-to-one join. */
  field: string
  /** Date / datetime fields only. */
  granularity?: DateGranularity
  alias: string
  /** Defined order of an enum group key (resolved `orderSource`); groups sort by it unless sorted explicitly. */
  order?: AggregateDimensionOrder
}

export type AggregateDimensionOrder =
  | { kind: 'value'; values: string[] }
  /** `field`: the dataset fk whose ids `ids` lists in order. */
  | { kind: 'foreignKey'; field: string; ids: string[] }

/** Row key carrying a group's defined-order rank (1-based, null when unranked); the executor strips it. */
export function groupOrderRankKey(alias: string): string {
  return `__order_rank:${alias}`
}

export type AggregateMeasure = { fn: AggregateFunction; field?: string; alias: string }

/** Buckets and row formulas, addressable by alias wherever a field ref is accepted. */
export type ComputedFields = { buckets?: BucketDef[]; formulas?: FormulaDef[] }

/** A cross filter with its relation and the (visible) related dataset resolved. */
export type ResolvedCrossFilter = {
  relation: DatasetRelation
  dataset: Dataset
  with: boolean
  /** Bound literal conditions on related-dataset fields (AND). */
  filters: FilterExpr[]
}

export type AggregateRequest = {
  dataset: Dataset
  /** Datasets reachable through `dataset.joins[].dataset`, keyed by dataset id. Needed for `<joinId>.<field>` refs. */
  joinedDatasets?: Readonly<Record<string, Dataset>>
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: readonly string[]
  /** Already parameter-bound. OR groups (custom filter logic) compile to a condition tree. */
  filters: FilterExpr[]
  computed?: ComputedFields
  crossFilters?: ResolvedCrossFilter[]
  dimensions: AggregateDimension[]
  measures: AggregateMeasure[]
  rollup?: boolean
  /** Literal filters on measure / dimension aliases. */
  having?: FilterExpr[]
  sort?: { alias: string; dir: 'asc' | 'desc' | 'defined' }[]
  /** Groups returned; capped by `OM_REPORTS_MAX_GROUPS`. */
  limit?: number
  /** Additive measures only (`count`, `sum`); others are `null` in the Other row. */
  otherBucket?: boolean
  /** IANA timezone used for date buckets. */
  timezone: string
  /** Aggregate over the first N filtered rows (preview sample mode). */
  sampleRows?: number
  timeoutMs: number
  signal?: AbortSignal
  explainOnly?: boolean
}

export type AggregateCurrencyInfo = {
  /** Distinct currency codes seen across the returned groups (upper-cased). */
  codes: string[]
  /** True when any group or the set of groups carries more than one currency. */
  mixed: boolean
}

export type AggregateEstimate = {
  rows: number
  cost: number
  seqScans: { table: string; rows: number }[]
  /** Rows the plan reads from its scan nodes (leaf scans summed); drives the cost guard. */
  scanRows: number
}

export type AggregateResponse = {
  /** ROLLUP rows carry `_level` (0 = detail, n = subtotal prefix length, -1 = grand total). */
  rows: Record<string, unknown>[]
  groupCount: number
  truncatedGroups: boolean
  otherRow?: Record<string, unknown>
  estimate?: AggregateEstimate
  mode: 'full' | 'sample'
  /** Per money measure alias (only when the dataset declares a `currencyField` that is not a dimension). */
  currencies?: Record<string, AggregateCurrencyInfo>
}

export type AggregateDeps = {
  em: EntityManager
  container: { resolve: <T = unknown>(name: string) => T }
}

const DEFAULT_MAX_GROUPS = 10_000

/** Hard cap on returned groups (`OM_REPORTS_MAX_GROUPS`, default 10 000). */
export function readMaxGroups(): number {
  const raw = process.env.OM_REPORTS_MAX_GROUPS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_GROUPS
}

// ---------------------------------------------------------------------------
// Row safety (D3)
// ---------------------------------------------------------------------------

/**
 * Names of result-modifying query extensions for `entityType` that are not
 * marked `aggregateSafe`. A non-empty result means SQL aggregates could count
 * rows the list path hides, so the dataset is "list only".
 */
export function collectRowSafetyBlockers(entityType: string): string[] {
  const eventEntity = entityIdToEventEntity(entityType)
  const blockers: string[] = []
  for (const subscriber of collectQuerySubscribers(`${eventEntity}.queried`)) {
    if (subscriber.metadata.aggregateSafe === true) continue
    blockers.push(`subscriber:${subscriber.metadata.id ?? subscriber.metadata.event}`)
  }
  for (const engine of ['basic', 'hybrid'] as const) {
    for (const entry of getEnrichersForEntity(eventEntity, { surface: 'query-engine', engine })) {
      const config = entry.enricher.queryEngine
      if (!config?.enabled) continue
      if (config.aggregateSafe === true) continue
      const name = `enricher:${entry.enricher.id}`
      if (!blockers.includes(name)) blockers.push(name)
    }
  }
  return blockers
}

export function assertRowSafe(entityType: string): void {
  const blockers = collectRowSafetyBlockers(entityType)
  if (blockers.length) throw new AggregateNotRowSafeError(entityType, blockers)
}

/** Whether a many-to-one join target can be read without its own row-level RBAC. */
function joinHasRowRbac(entityType: string): boolean {
  const eventEntity = entityIdToEventEntity(entityType)
  return collectQuerySubscribers(`${eventEntity}.querying`).length > 0
}

// ---------------------------------------------------------------------------
// Schema resolution (ORM metadata only, fail closed)
// ---------------------------------------------------------------------------

type TableSchema = { table: string; columns: ReadonlySet<string> }

type MetadataProperty = { fieldNames?: string[]; persist?: boolean }
type MetadataEntry = { tableName?: string; props?: MetadataProperty[]; properties?: Record<string, MetadataProperty> }

export function readTableColumns(em: EntityManager, table: string): ReadonlySet<string> | null {
  const registry = (em as unknown as { getMetadata?: () => unknown }).getMetadata?.()
  for (const raw of listEntityMetadataFromRegistry(registry)) {
    const meta = raw as unknown as MetadataEntry
    if (meta.tableName !== table) continue
    const props = meta.props ?? Object.values(meta.properties ?? {})
    const columns = new Set<string>()
    for (const prop of props) {
      if (prop.persist === false) continue
      for (const name of prop.fieldNames ?? []) columns.add(name)
    }
    return columns
  }
  return null
}

function resolveTableSchema(em: EntityManager, entityType: EntityId): TableSchema {
  const table = resolveRegisteredEntityTableName(em, entityType)
  if (!table || !isSafeIdentifier(table)) throw new DatasetNotAggregatableError('table_unresolved', `No registered table for entity '${entityType}'`)
  const columns = readTableColumns(em, table)
  if (!columns) throw new DatasetNotAggregatableError('table_unresolved', `No ORM metadata for table '${table}'`)
  if (!columns.has('tenant_id')) throw new DatasetNotAggregatableError('unscoped_table', `Table '${table}' has no tenant_id column`)
  return { table, columns }
}

function snakeCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`)
}

type FieldContext = {
  dataset: Dataset
  base: TableSchema
  joins: Map<string, { join: PlanJoin; dataset: Dataset; schema: TableSchema }>
  em: EntityManager
  joinedDatasets: Readonly<Record<string, Dataset>>
  computed: ComputedFields
  computedCache: Map<string, ResolvedField>
  resolving: Set<string>
  /** Field uses checked by the encryption guard before the statement runs. */
  guarded: GuardedUse[]
  usesCustomFields: boolean
  timezone: string
}

function createFieldContext(em: EntityManager, req: Pick<AggregateRequest, 'dataset' | 'joinedDatasets' | 'computed' | 'timezone'>): FieldContext {
  return {
    dataset: req.dataset,
    base: resolveTableSchema(em, req.dataset.entityType),
    joins: new Map(),
    em,
    joinedDatasets: req.joinedDatasets ?? {},
    computed: req.computed ?? {},
    computedCache: new Map(),
    resolving: new Set(),
    guarded: [],
    usesCustomFields: false,
    timezone: validateTimezone(req.timezone || 'UTC'),
  }
}

function datasetField(dataset: Dataset, key: string): DatasetField | undefined {
  return dataset.fields.find((field) => field.key === key)
}

function resolveJoin(ctx: FieldContext, joinId: string) {
  const existing = ctx.joins.get(joinId)
  if (existing) return existing
  const declared = ctx.dataset.joins?.find((join) => join.id === joinId)
  if (!declared) return null
  if (declared.cardinality !== 'many-to-one') {
    throw new FieldNotAggregatableError([joinId], 'only many-to-one joins can be aggregated')
  }
  const target = ctx.joinedDatasets[declared.dataset]
  if (!target) throw new FieldNotAggregatableError([joinId], `joined dataset '${declared.dataset}' is not visible`)
  assertRowSafe(target.entityType)
  if (joinHasRowRbac(target.entityType)) {
    throw new FieldNotAggregatableError([joinId], 'joined entity applies row-level RBAC')
  }
  const schema = resolveTableSchema(ctx.em, target.entityType)
  if (!ctx.base.columns.has(declared.on.local) || !schema.columns.has(declared.on.remote)) {
    throw new DatasetNotAggregatableError('join_unresolved', `Join '${joinId}' columns are not mapped`)
  }
  const entry = {
    join: {
      id: joinId,
      table: schema.table,
      localColumn: declared.on.local,
      remoteColumn: declared.on.remote,
      hasTenant: true,
      hasOrganization: schema.columns.has('organization_id'),
      hasDeletedAt: schema.columns.has('deleted_at'),
    },
    dataset: target,
    schema,
  }
  ctx.joins.set(joinId, entry)
  return entry
}

/** Resolve a field reference (dataset field, `cf:`, `<joinId>.<field>`, bucket or formula alias) into a SQL source. */
function resolveDatasetField(ctx: FieldContext, ref: string): ResolvedField {
  const computed = resolveComputedField(ctx, ref)
  if (computed) return computed
  const field = resolveDeclaredField(ctx, ref)
  if (field.source === 'cf') ctx.usesCustomFields = true
  return field
}

const NUMERIC_KINDS = new Set<DatasetFieldKind>(['integer', 'float', 'money'])

function isNumericField(field: ResolvedField): boolean {
  if (field.source === 'cf') {
    if (field.valueKind) return field.valueKind === 'integer' || field.valueKind === 'float'
    return field.kind === 'custom_field' || NUMERIC_KINDS.has(field.kind)
  }
  return NUMERIC_KINDS.has(field.kind)
}

function formulaResultKind(kind: FormulaDef['kind']): DatasetFieldKind {
  switch (kind) {
    case 'money':
      return 'money'
    case 'date':
      return 'datetime'
    case 'text':
      return 'text'
    default:
      return 'float'
  }
}

function typedFieldSql(field: ResolvedField, type: FormulaValueType) {
  switch (type) {
    case 'number':
      return numericExpression(field)
    case 'date':
      return temporalExpression(field)
    case 'boolean':
      return booleanExpression(field)
    default:
      return fieldExpression(field)
  }
}

/**
 * Buckets and row formulas compile once per statement. Their inputs go
 * through the regular field resolution (so joins, custom fields and scope
 * apply) and through the encryption guard.
 */
function resolveComputedField(ctx: FieldContext, ref: string): ResolvedField | null {
  const cached = ctx.computedCache.get(ref)
  if (cached) return cached
  const bucket = ctx.computed.buckets?.find((entry) => entry.alias === ref)
  const formula = bucket ? undefined : ctx.computed.formulas?.find((entry) => entry.alias === ref)
  if (!bucket && !formula) return null
  if (ctx.resolving.has(ref)) throw new FieldNotAggregatableError([ref], 'computed field references itself')
  ctx.resolving.add(ref)
  try {
    let field: ResolvedField
    if (bucket) {
      if (bucket.field === ref) throw new FieldNotAggregatableError([ref], 'bucket references itself')
      const input = resolveDatasetField(ctx, bucket.field)
      ctx.guarded.push({ field: input, use: 'dimension' })
      const numericInput = NUMERIC_KINDS.has(input.kind) || (input.source === 'cf' && (input.valueKind === 'integer' || input.valueKind === 'float'))
      if (bucket.kind === 'ranges' && !numericInput) throw new FieldNotAggregatableError([ref], 'range buckets need a numeric field')
      field = { ref, kind: 'text', source: 'expr', expr: compileBucketSql(bucket, fieldExpression(input), numericExpression(input)) }
    } else {
      const definition = formula as FormulaDef
      let ast
      try {
        ast = validateFormula(definition.expr, definition.kind, datasetIdentifierResolver(ctx.dataset, ctx.joinedDatasets)).ast
      } catch (err) {
        if (err instanceof FormulaError) throw new FieldNotAggregatableError([ref], `formula: ${err.message}`)
        throw err
      }
      const resolver = datasetIdentifierResolver(ctx.dataset, ctx.joinedDatasets)
      const expr = compileFormulaSql(ast, (name) => {
        const input = resolveDatasetField(ctx, name)
        ctx.guarded.push({ field: input, use: 'measure' })
        const type = resolver(name) ?? 'text'
        return { sql: typedFieldSql(input, type), type }
      }, ctx.timezone)
      field = { ref, kind: formulaResultKind(definition.kind), source: 'expr', expr }
    }
    ctx.computedCache.set(ref, field)
    return field
  } finally {
    ctx.resolving.delete(ref)
  }
}

function resolveDeclaredField(ctx: FieldContext, ref: string): ResolvedField {
  const declared = datasetField(ctx.dataset, ref)
  if (declared?.kind === 'custom_field' && 'customField' in declared) {
    const key = declared.customField.key
    if (!isSafeIdentifier(key)) throw new FieldNotAggregatableError([ref], 'unsafe custom field key')
    return { ref, kind: declared.kind, source: 'cf', cfKey: key, valueKind: declared.customField.valueKind }
  }
  if (ref.startsWith('cf:')) {
    const key = ref.slice(3)
    if (!declared) throw new FieldNotAggregatableError([ref], 'field is not declared by the dataset')
    if (!isSafeIdentifier(key)) throw new FieldNotAggregatableError([ref], 'unsafe custom field key')
    return { ref, kind: declared.kind, source: 'cf', cfKey: key }
  }
  if (declared) {
    if (!ctx.base.columns.has(declared.key)) throw new FieldNotAggregatableError([ref], 'field is not a column of the dataset table')
    return { ref, kind: declared.kind, source: 'base', column: declared.key }
  }
  const dot = ref.indexOf('.')
  if (dot > 0) {
    const joinId = ref.slice(0, dot)
    const fieldKey = ref.slice(dot + 1)
    const entry = resolveJoin(ctx, joinId)
    if (entry) {
      const target = datasetField(entry.dataset, fieldKey)
      if (!target) throw new FieldNotAggregatableError([ref], 'field is not declared by the joined dataset')
      if (!entry.schema.columns.has(fieldKey)) throw new FieldNotAggregatableError([ref], 'joined field is not a column')
      return { ref, kind: target.kind, source: 'join', joinId, column: fieldKey }
    }
  }
  throw new FieldNotAggregatableError([ref], 'field is not declared by the dataset')
}

/**
 * Resolve a filter field coming from the definition or from a `*.querying`
 * subscriber. Subscriber filters may target any base column (camelCase is
 * mapped to snake_case). Unknown fields fail closed — dropping an RBAC
 * filter would widen the aggregate.
 */
function resolveFilterField(ctx: FieldContext, ref: string): ResolvedField {
  if (datasetField(ctx.dataset, ref) || ref.startsWith('cf:') || ref.includes('.') || isComputedRef(ctx, ref)) {
    return resolveDatasetField(ctx, ref)
  }
  for (const candidate of [ref, snakeCase(ref)]) {
    if (isSafeIdentifier(candidate) && ctx.base.columns.has(candidate)) {
      return { ref, kind: 'text', source: 'base', column: candidate }
    }
  }
  throw new UnsupportedFilterError(`Filter field '${ref}' cannot be applied by SQL aggregation`)
}

function isComputedRef(ctx: FieldContext, ref: string): boolean {
  return Boolean(ctx.computed.buckets?.some((entry) => entry.alias === ref) || ctx.computed.formulas?.some((entry) => entry.alias === ref))
}

// ---------------------------------------------------------------------------
// Encryption guard (D3)
// ---------------------------------------------------------------------------

type EncryptionServiceLike = {
  getEncryptedFieldNames?: (
    entityId: string,
    tenantId: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<readonly string[]>
}

function tryResolve<T>(container: AggregateDeps['container'], name: string): T | null {
  try {
    return container.resolve<T>(name) ?? null
  } catch {
    return null
  }
}

/**
 * Encrypted base columns of `entityType` (name-shape expanded, see
 * `isEncryptedLikeField`). Empty when tenant data encryption is off; `null`
 * when it is on but the encryption map cannot be read.
 */
export async function readEncryptedFieldSet(
  container: AggregateDeps['container'],
  entityType: string,
  tenantId: string,
): Promise<ReadonlySet<string> | null> {
  if (!isTenantDataEncryptionEnabled()) return new Set()
  const service = tryResolve<EncryptionServiceLike>(container, 'tenantEncryptionService')
  const read = service?.getEncryptedFieldNames?.bind(service)
  if (!read) return null
  return resolveEncryptedLikeFieldSet(
    () => read(entityType, tenantId, null, { ignoreRuntimeHealth: true }),
    entityType,
    tenantId,
  )
}

async function encryptedFieldSet(deps: Pick<AggregateDeps, 'container'>, entityType: string, tenantId: string): Promise<ReadonlySet<string>> {
  const encrypted = await readEncryptedFieldSet(deps.container, entityType, tenantId)
  if (!encrypted) {
    throw new DatasetNotAggregatableError('encryption_unknown', 'Encryption is enabled but the encryption map cannot be read')
  }
  return encrypted
}

async function encryptedCustomFieldKeys(db: Kysely<any>, entityType: string, tenantId: string, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set()
  const result = await sql<{ key: string; config_json: unknown }>`select key, config_json from custom_field_defs where entity_id = ${entityType} and key in (${sql.join(keys.map((key) => sql`${key}`), sql`, `)}) and deleted_at is null and (tenant_id = ${tenantId} or tenant_id is null)`.execute(db)
  const out = new Set<string>()
  for (const row of result.rows) {
    const config = row.config_json
    if (config && typeof config === 'object' && (config as { encrypted?: unknown }).encrypted === true) out.add(row.key)
  }
  return out
}

/**
 * Fields used as dimension / measure input / value filter. Encrypted values are
 * randomized ciphertext, so equality, range and text comparisons in SQL never
 * match; only null checks stay allowed on encrypted fields.
 */
type GuardedUse = { field: ResolvedField; use: 'dimension' | 'measure' | 'range_filter' | 'equality_filter' }

async function assertNoEncryptedUse(deps: AggregateDeps, db: Kysely<any>, ctx: FieldContext, tenantId: string, uses: GuardedUse[]): Promise<void> {
  const denied = new Set<string>()
  for (const { field, use } of uses) {
    const declared = field.source === 'join'
      ? datasetField(ctx.joins.get(field.joinId)?.dataset ?? ctx.dataset, field.column)
      : datasetField(ctx.dataset, field.ref)
    // Equality only needs plaintext storage; `aggregatable: false` alone does not refuse it.
    const notAggregatable = use !== 'equality_filter' && declared?.aggregatable === false
    if (declared && (declared.encrypted === true || notAggregatable)) denied.add(field.ref)
  }
  const baseFields = uses.filter((use) => use.field.source === 'base')
  if (baseFields.length) {
    const encrypted = await encryptedFieldSet(deps, ctx.dataset.entityType, tenantId)
    for (const { field } of baseFields) {
      if (field.source === 'base' && isEncryptedLikeField(encrypted, field.column)) denied.add(field.ref)
    }
  }
  const joinFields = uses.filter((use) => use.field.source === 'join')
  for (const { field } of joinFields) {
    if (field.source !== 'join') continue
    const entry = ctx.joins.get(field.joinId)
    if (!entry) continue
    const encrypted = await encryptedFieldSet(deps, entry.dataset.entityType, tenantId)
    if (isEncryptedLikeField(encrypted, field.column)) denied.add(field.ref)
  }
  const cfKeys = uses.flatMap((use) => (use.field.source === 'cf' ? [use.field.cfKey] : []))
  if (cfKeys.length) {
    const encryptedKeys = await encryptedCustomFieldKeys(db, ctx.dataset.entityType, tenantId, Array.from(new Set(cfKeys)))
    for (const { field } of uses) {
      if (field.source === 'cf' && encryptedKeys.has(field.cfKey)) denied.add(field.ref)
    }
  }
  if (denied.size) throw new FieldNotAggregatableError(Array.from(denied), 'encrypted fields cannot be grouped, aggregated or filtered by value')
}

export type DatasetAggregationInfo = {
  aggregatable: boolean
  /** Row-safety blockers (subscriber / enricher ids) when not aggregatable. */
  blockers: string[]
  fields: Record<string, { groupable: boolean; aggregatable: boolean; granularities: DateGranularity[]; encrypted: boolean }>
}

/**
 * Static + tenant-specific aggregation capabilities of a dataset, used by
 * `GET /api/reports/datasets/:id` so the builder disables aggregated report
 * types and non-groupable fields up front.
 */
export async function describeDatasetAggregation(
  deps: Pick<AggregateDeps, 'container'>,
  dataset: Dataset,
  tenantId: string,
): Promise<DatasetAggregationInfo> {
  const blockers = collectRowSafetyBlockers(dataset.entityType)
  let encrypted: ReadonlySet<string> = new Set()
  try {
    encrypted = await encryptedFieldSet(deps, dataset.entityType, tenantId)
  } catch {
    encrypted = new Set(dataset.fields.map((field) => field.key))
  }
  const fields: DatasetAggregationInfo['fields'] = {}
  for (const field of dataset.fields) {
    const isEncrypted = field.encrypted === true || isEncryptedLikeField(encrypted, field.key)
    fields[field.key] = {
      groupable: !isEncrypted && isFieldGroupable(field),
      aggregatable: !isEncrypted && isFieldAggregatable(field),
      granularities: isEncrypted ? [] : fieldGranularities(field),
      encrypted: isEncrypted,
    }
  }
  return { aggregatable: blockers.length === 0, blockers, fields }
}

// ---------------------------------------------------------------------------
// Plan assembly
// ---------------------------------------------------------------------------

const RANGE_OPS = new Set(['gt', 'gte', 'lt', 'lte'])
const TEXT_MATCH_OPS = new Set(['like', 'ilike'])
const EQUALITY_OPS = new Set(['eq', 'ne', 'in', 'nin'])

/**
 * Equality engine filter on a stored value (refused on encrypted fields: the
 * ciphertext never equals the plaintext). `eq` / `ne` against null compile to
 * `is [not] null` and stay allowed.
 */
function isValueEquality(op: string, value: unknown): boolean {
  return EQUALITY_OPS.has(op) && value !== null && value !== undefined
}

/**
 * Text match on an encrypted column: ILIKE over ciphertext matches nothing,
 * so — like the query engine — resolve ids through the `search_tokens` index
 * and filter by id. When the index was not consulted the run fails closed.
 */
/** The plain text of a LIKE pattern: wildcards become spaces, escaped characters stay literal. */
export function likePatternText(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]
    if (char === '\\' && i + 1 < pattern.length) {
      out += pattern[i + 1]
      i += 1
      continue
    }
    out += char === '%' || char === '_' ? ' ' : char
  }
  return out
}

async function resolveEncryptedTextMatch(db: Kysely<any>, req: Pick<AggregateRequest, 'dataset' | 'tenantId' | 'organizationId'>, field: ResolvedField, value: unknown): Promise<string[]> {
  const term = likePatternText(String(value ?? '')).trim()
  const result = await findEntityIdsBySearchTokens({
    db,
    entityType: req.dataset.entityType,
    query: term,
    fields: field.source === 'base' ? [field.column] : [],
    scope: { tenantId: req.tenantId, organizationId: req.organizationId },
  })
  if (!result.matched) {
    throw new FieldNotAggregatableError([field.ref], `encrypted text match unavailable (${result.reason})`)
  }
  return result.ids
}

function havingFromFilters(filters: FilterExpr[] | undefined): PlanHaving[] {
  const out: PlanHaving[] = []
  for (const filter of filters ?? []) {
    if (filter.kind === 'group' && filter.op === 'and') {
      out.push(...havingFromFilters(filter.children))
      continue
    }
    if (filter.kind !== 'literal') {
      throw new UnsupportedFilterError('HAVING supports literal conditions on measure aliases only')
    }
    const op = filter.op
    if (op === 'contains' || op === 'starts_with' || op === 'ends_with') {
      throw new UnsupportedFilterError(`HAVING does not support '${op}'`)
    }
    out.push({ alias: filter.field, op, value: filter.value })
  }
  return out
}

function validateTimezone(timezone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return timezone
  } catch {
    throw new UnsupportedFilterError(`Unknown timezone '${timezone}'`)
  }
}

function resolveDimensionOrder(ctx: FieldContext, order: AggregateDimensionOrder | undefined): PlanDimensionOrder | undefined {
  if (!order) return undefined
  if (order.kind === 'value') return order.values.length ? { kind: 'value', values: order.values.map(String) } : undefined
  if (!order.ids.length) return undefined
  const field = resolveDatasetField(ctx, order.field)
  ctx.guarded.push({ field, use: 'dimension' })
  return { kind: 'foreignKey', field, ids: order.ids.map(String) }
}

/** Per-row currency column a money row formula inherits from the money fields it reads. */
function formulaCurrencyField(ctx: FieldContext, field: ResolvedField | undefined): string | undefined {
  if (!field || field.source !== 'expr') return undefined
  const formula = ctx.computed.formulas?.find((entry) => entry.alias === field.ref)
  if (!formula) return undefined
  const money = rowFormulaCurrency(formula, ctx.dataset, ctx.joinedDatasets)
  return money.status === 'single' ? money.currency.currencyField : undefined
}

function measureNeedsCurrency(field: ResolvedField | undefined, fn: AggregateFunction): boolean {
  if (!field || field.kind !== 'money') return false
  return fn === 'sum' || fn === 'avg' || fn === 'min' || fn === 'max'
}

type PreparedAggregate = { plan: AggregatePlan; moneyAliases: Set<string>; countAliases: Set<string> }

function kyselyOf(em: EntityManager): Kysely<any> {
  return (em as unknown as { getKysely: () => Kysely<any> }).getKysely()
}

type SourceRequest = Pick<
  AggregateRequest,
  'dataset' | 'tenantId' | 'organizationId' | 'userId' | 'userFeatures' | 'filters' | 'crossFilters'
>

/**
 * FROM / WHERE side shared by aggregate and detail statements: definition
 * filters (AND leaves through `*.querying` subscribers, OR trees compiled
 * directly), row-level RBAC, encrypted text matches and cross filters.
 * Field uses land in `ctx.guarded`; the caller runs the encryption guard.
 */
async function prepareSource(
  deps: AggregateDeps,
  req: SourceRequest,
  ctx: FieldContext,
  queryFields: string[],
): Promise<SourcePlan> {
  const em = deps.em
  const db = kyselyOf(em)
  const { flat, trees } = splitFilterExprs(req.filters)
  const engineFilters: EngineFilter[] = translateFilterExprs(flat)
  const conditionTrees: FilterCondition[] = trees.map(translateFilterTree)
  const eventEntity = entityIdToEventEntity(req.dataset.entityType)
  const query: QueryOptions = {
    filters: engineFilters,
    tenantId: req.tenantId,
    organizationId: req.organizationId,
    fields: queryFields,
    extensions: { userId: req.userId, userFeatures: [...req.userFeatures] },
  }
  const before = await runBeforeQueryEvent(
    {
      eventId: `${eventEntity}.querying`,
      entity: eventEntity,
      timing: 'before',
      engine: 'hybrid',
      mode: 'aggregate',
      query,
      userId: req.userId,
      organizationId: req.organizationId,
      tenantId: req.tenantId,
      em,
    },
    { resolve: <T = unknown>(name: string) => deps.container.resolve<T>(name) },
  )
  if (!before.ok) throw new AggregateBlockedError(before.errorMessage ?? 'Query blocked by subscriber', before.errorStatus ?? 422)
  const effective = reapplyScopeGuards(before.modifiedQuery ? { ...query, ...before.modifiedQuery } : query, req.tenantId, req.organizationId)

  const normalized = normalizeFilters(effective.filters)
  let baseEncrypted: ReadonlySet<string> | null = null
  const encryptedBase = async () => {
    if (!baseEncrypted) baseEncrypted = await encryptedFieldSet(deps, req.dataset.entityType, req.tenantId)
    return baseEncrypted
  }
  const toPlanFilter = async (filter: { field: unknown; op: unknown; value?: unknown; orGroup?: string }): Promise<PlanFilter> => {
    const field = resolveFilterField(ctx, String(filter.field))
    const orGroup = filter.orGroup ? { orGroup: filter.orGroup } : {}
    if (TEXT_MATCH_OPS.has(String(filter.op)) && field.source === 'base' && isEncryptedLikeField(await encryptedBase(), field.column)) {
      const ids = await resolveEncryptedTextMatch(db, req, field, filter.value)
      return { field: { ref: 'id', kind: 'id', source: 'base', column: 'id' }, op: 'in', value: ids, ...orGroup }
    }
    const op = String(filter.op)
    if (RANGE_OPS.has(op) || TEXT_MATCH_OPS.has(op)) ctx.guarded.push({ field, use: 'range_filter' })
    else if (isValueEquality(op, filter.value)) ctx.guarded.push({ field, use: 'equality_filter' })
    return { field, op: filter.op as PlanFilter['op'], value: filter.value, ...orGroup }
  }
  const filters: PlanFilter[] = []
  for (const filter of normalized) filters.push(await toPlanFilter(filter))
  const toCondition = async (node: FilterCondition): Promise<PlanCondition> => {
    if (node.kind === 'filter') return { kind: 'filter', filter: await toPlanFilter(node.filter) }
    const children: PlanCondition[] = []
    for (const child of node.children) children.push(await toCondition(child))
    return { kind: node.kind, children }
  }
  const conditions: PlanCondition[] = []
  for (const tree of conditionTrees) conditions.push(await toCondition(tree))

  const crossFilters: PlanCrossFilter[] = []
  for (const [index, cross] of (req.crossFilters ?? []).entries()) {
    crossFilters.push(await resolveCrossFilter(deps, ctx, req, cross, index))
  }

  return {
    baseTable: ctx.base.table,
    entityType: req.dataset.entityType,
    scope: {
      tenantId: effective.tenantId ?? req.tenantId,
      organizationId: req.organizationId,
      hasOrganization: ctx.base.columns.has('organization_id'),
      hasDeletedAt: ctx.base.columns.has('deleted_at'),
    },
    joins: [],
    usesCustomFields: false,
    filters,
    ...(conditions.length ? { conditions } : {}),
    ...(crossFilters.length ? { crossFilters } : {}),
  }
}

/** Finish a source plan once every field is resolved (joins and custom fields are known). */
function finalizeSource(source: SourcePlan, ctx: FieldContext): SourcePlan {
  return { ...source, joins: Array.from(ctx.joins.values()).map((entry) => entry.join), usesCustomFields: ctx.usesCustomFields }
}

/**
 * `[NOT] EXISTS` over a declared one-to-many relation. The related entity must
 * be row-safe and free of row-level RBAC (a hidden related record must not
 * decide whether a base row shows); its conditions use declared, unencrypted
 * columns only (equality on encrypted columns stays allowed, as for base filters).
 */
async function resolveCrossFilter(
  deps: AggregateDeps,
  ctx: FieldContext,
  req: SourceRequest,
  cross: ResolvedCrossFilter,
  index: number,
): Promise<PlanCrossFilter> {
  const relation = cross.relation
  const related = cross.dataset
  assertRowSafe(related.entityType)
  if (joinHasRowRbac(related.entityType)) throw new FieldNotAggregatableError([relation.id], 'related entity applies row-level RBAC')
  const schema = resolveTableSchema(ctx.em, related.entityType)
  if (!isSafeIdentifier(relation.on.local) || !isSafeIdentifier(relation.on.remote)) {
    throw new DatasetNotAggregatableError('relation_unresolved', `Relation '${relation.id}' columns are not safe identifiers`)
  }
  if (!ctx.base.columns.has(relation.on.local) || !schema.columns.has(relation.on.remote)) {
    throw new DatasetNotAggregatableError('relation_unresolved', `Relation '${relation.id}' columns are not mapped`)
  }
  let through: PlanCrossFilter['through']
  if (relation.through) {
    const link = relation.through
    if (![link.table, link.local, link.remote].every(isSafeIdentifier)) {
      throw new DatasetNotAggregatableError('relation_unresolved', `Relation '${relation.id}' link table is not a safe identifier`)
    }
    const columns = readTableColumns(ctx.em, link.table)
    if (!columns || !columns.has(link.local) || !columns.has(link.remote)) {
      throw new DatasetNotAggregatableError('relation_unresolved', `Relation '${relation.id}' link table is not mapped`)
    }
    through = {
      table: link.table,
      local: link.local,
      remote: link.remote,
      hasTenant: columns.has('tenant_id'),
      hasOrganization: columns.has('organization_id'),
      hasDeletedAt: columns.has('deleted_at'),
    }
  }
  const engineFilters = translateFilterExprs(cross.filters)
  const encrypted = engineFilters.length ? await encryptedFieldSet(deps, related.entityType, req.tenantId) : new Set<string>()
  const filters: PlanFilter[] = engineFilters.map((filter) => {
    const key = String(filter.field)
    const declared = datasetField(related, key)
    if (!declared || key.startsWith('cf:') || declared.kind === 'custom_field' || !schema.columns.has(key)) {
      throw new FieldNotAggregatableError([`${relation.id}.${key}`], 'cross filter conditions use columns of the related dataset only')
    }
    const op = String(filter.op)
    const isEncrypted = declared.encrypted === true || isEncryptedLikeField(encrypted, key)
    if (isEncrypted && (RANGE_OPS.has(op) || TEXT_MATCH_OPS.has(op) || isValueEquality(op, filter.value))) {
      throw new FieldNotAggregatableError([`${relation.id}.${key}`], 'encrypted fields cannot be filtered by value')
    }
    return { field: { ref: `${relation.id}.${key}`, kind: declared.kind, source: 'rel', relIndex: index, column: key }, op: filter.op, value: filter.value }
  })
  return {
    index,
    negate: !cross.with,
    table: schema.table,
    localColumn: relation.on.local,
    remoteColumn: relation.on.remote,
    hasOrganization: schema.columns.has('organization_id'),
    hasDeletedAt: schema.columns.has('deleted_at'),
    ...(through ? { through } : {}),
    filters,
  }
}

/** A group key: groupable, granularity on dates only, guarded like any dimension. */
function resolveDimension(ctx: FieldContext, dataset: Dataset, dimension: AggregateDimension): PlanDimension {
  const field = resolveDatasetField(ctx, dimension.field)
  const declared = field.source === 'join' ? undefined : datasetField(dataset, dimension.field)
  if (declared?.groupable === false) throw new FieldNotAggregatableError([dimension.field], 'field is not groupable')
  if (dimension.granularity !== undefined) {
    if (!isDateGranularity(dimension.granularity)) throw new UnsupportedFilterError(`Unknown granularity '${String(dimension.granularity)}'`)
    const temporal = field.kind === 'date' || field.kind === 'datetime' ||
      (field.source === 'cf' && (field.valueKind === 'date' || field.valueKind === 'datetime'))
    if (!temporal) throw new FieldNotAggregatableError([dimension.field], 'granularity applies to date fields only')
  }
  ctx.guarded.push({ field, use: 'dimension' })
  const order = dimension.granularity ? undefined : resolveDimensionOrder(ctx, dimension.order)
  return { field, granularity: dimension.granularity, alias: dimension.alias, ...(order ? { order } : {}) }
}

async function prepareAggregate(deps: AggregateDeps, req: AggregateRequest): Promise<PreparedAggregate> {
  if (!req.tenantId) throw new Error('[internal] runAggregate: tenantId is required')
  if (!req.organizationId) throw new Error('[internal] runAggregate: organizationId is required')
  const em = deps.em
  const db = kyselyOf(em)

  assertRowSafe(req.dataset.entityType)
  const ctx = createFieldContext(em, req)

  const dimensions = req.dimensions.map((dimension) => resolveDimension(ctx, req.dataset, dimension))
  const measures = req.measures.map((measure) => {
    const wantsField = measure.fn !== 'count' && typeof measure.field === 'string' && measure.field.length > 0 && measure.field !== '*'
    const field = wantsField ? resolveDatasetField(ctx, measure.field as string) : undefined
    if (field && (measure.fn === 'sum' || measure.fn === 'avg') && !isNumericField(field)) {
      throw new FieldNotAggregatableError([measure.field as string], `${measure.fn} needs a numeric field`)
    }
    if (field) ctx.guarded.push({ field, use: 'measure' })
    return { fn: measure.fn, field, alias: measure.alias }
  })

  const dimensionRefs = new Set(req.dimensions.map((dimension) => dimension.field))
  const currencyChecks: AggregatePlan['currencyChecks'] = []
  const moneyAliases = new Set<string>()
  for (const measure of measures) {
    if (measure.field?.kind === 'money') moneyAliases.add(measure.alias)
    if (!measureNeedsCurrency(measure.field, measure.fn)) continue
    const declared = measure.field && measure.field.source === 'base' ? datasetField(req.dataset, measure.field.ref) : undefined
    const currencyField = declared?.currencyField ?? formulaCurrencyField(ctx, measure.field)
    if (!currencyField) continue
    // A currency group key keeps detail rows single-currency; ROLLUP totals
    // still add currencies, so they are checked row by row.
    const perRow = dimensionRefs.has(currencyField)
    if (perRow && !(req.rollup === true && req.dimensions.length > 0)) continue
    currencyChecks.push({ measureAlias: measure.alias, currency: resolveDatasetField(ctx, currencyField), ...(perRow ? { perRow: true } : {}) })
  }

  const queryFields = Array.from(new Set([...dimensions.map((d) => d.field.ref), ...measures.flatMap((m) => (m.field ? [m.field.ref] : []))]))
  const source = await prepareSource(deps, req, ctx, queryFields)
  await assertNoEncryptedUse(deps, db, ctx, req.tenantId, ctx.guarded)

  const maxGroups = readMaxGroups()
  const requestedLimit = typeof req.limit === 'number' && req.limit > 0 ? Math.floor(req.limit) : maxGroups
  const aliases = new Set([...dimensions.map((d) => d.alias), ...measures.map((m) => m.alias)])
  const having = havingFromFilters(req.having)
  for (const entry of having) {
    if (!aliases.has(entry.alias)) throw new UnsupportedFilterError(`HAVING references unknown alias '${entry.alias}'`)
  }
  const sort = (req.sort ?? []).filter((entry) => aliases.has(entry.alias))

  const plan: AggregatePlan = {
    ...finalizeSource(source, ctx),
    dimensions,
    measures,
    currencyChecks,
    rollup: req.rollup === true && dimensions.length > 0,
    having,
    sort,
    limit: Math.min(requestedLimit, maxGroups),
    otherBucket: req.otherBucket === true,
    timezone: ctx.timezone,
    sampleRows: req.sampleRows,
  }
  const countAliases = new Set(measures.filter((m) => m.fn === 'count' || m.fn === 'count_distinct').map((m) => m.alias))
  return { plan, moneyAliases, countAliases }
}

// ---------------------------------------------------------------------------
// Execution: dedicated connection, statement timeout, cancellation
// ---------------------------------------------------------------------------

const QUERY_CANCELED = '57014'

function isQueryCanceled(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === QUERY_CANCELED)
}

/**
 * Run `statement` in its own transaction (one pinned pool connection) with
 * `SET LOCAL statement_timeout`. On `signal` abort, `pg_cancel_backend(pid)`
 * is issued from another connection.
 */
async function executeGuarded<T>(
  db: Kysely<any>,
  statement: { execute: (executor: Kysely<any>) => Promise<{ rows: T[] }> },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T[]> {
  if (signal?.aborted) throw new ReportCancelledError()
  const timeout = Math.max(1, Math.floor(timeoutMs))
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`select set_config('statement_timeout', ${String(timeout)}, true)`.execute(trx)
      const pidResult = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
      const pid = pidResult.rows[0]?.pid
      const onAbort = () => {
        if (typeof pid === 'number') void sql`select pg_cancel_backend(${pid})`.execute(db).catch(() => undefined)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        if (signal?.aborted) throw new ReportCancelledError()
        const result = await statement.execute(trx as unknown as Kysely<any>)
        return result.rows
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    })
  } catch (err) {
    if (err instanceof ReportCancelledError) throw err
    if (isQueryCanceled(err)) {
      if (signal?.aborted) throw new ReportCancelledError()
      throw new ReportTimeoutError(timeout)
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// Result mapping
// ---------------------------------------------------------------------------

type PlanNode = { 'Node Type'?: string; 'Relation Name'?: string; 'Plan Rows'?: number; 'Total Cost'?: number; Plans?: PlanNode[] }

const SCAN_NODE_TYPES = new Set(['Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan', 'Parallel Seq Scan'])

export function parseExplain(raw: unknown): AggregateEstimate {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  const root = (Array.isArray(parsed) ? parsed[0] : parsed) as { Plan?: PlanNode } | undefined
  const plan = root?.Plan
  const seqScans: { table: string; rows: number }[] = []
  let scanRows = 0
  const walk = (node: PlanNode | undefined) => {
    if (!node) return
    const type = node['Node Type'] ?? ''
    if (type === 'Seq Scan' && node['Relation Name']) {
      seqScans.push({ table: node['Relation Name'], rows: Number(node['Plan Rows'] ?? 0) })
    }
    if (SCAN_NODE_TYPES.has(type)) scanRows += Number(node['Plan Rows'] ?? 0)
    for (const child of node.Plans ?? []) walk(child)
  }
  walk(plan)
  return { rows: Number(plan?.['Plan Rows'] ?? 0), cost: Number(plan?.['Total Cost'] ?? 0), seqScans, scanRows }
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * Numeric transport: money aggregates stay exact decimal strings (no JS float
 * sums), counts become numbers, other numerics become numbers.
 */
function normalizeMeasureValue(value: unknown, alias: string, prepared: PreparedAggregate): unknown {
  if (value === null || value === undefined) return null
  if (prepared.countAliases.has(alias)) return toNumberOrNull(value)
  if (prepared.moneyAliases.has(alias)) return typeof value === 'number' ? String(value) : value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(value.trim())) return Number(value)
  return value
}

function levelOf(row: Record<string, unknown>, dimensionCount: number): number {
  let kept = 0
  for (let index = 0; index < dimensionCount; index += 1) {
    if (Number(row[columnNames.grouping(index)] ?? 0) === 0) kept += 1
  }
  if (dimensionCount > 0 && kept === 0) return -1
  return kept === dimensionCount ? 0 : kept
}

export function mapAggregateRows(raw: Record<string, unknown>[], prepared: PreparedAggregate): Omit<AggregateResponse, 'mode' | 'estimate'> {
  const { plan } = prepared
  const detail: Record<string, unknown>[] = []
  let otherRaw: Record<string, unknown> | undefined
  for (const row of raw) {
    if (row[columnNames.other] === true || row[columnNames.other] === 't') otherRaw = row
    else detail.push(row)
  }
  let truncatedGroups: boolean
  let kept: Record<string, unknown>[]
  if (plan.rollup) {
    // The limit counts detail groups; subtotals and the grand total stay.
    let details = 0
    kept = []
    for (const row of detail) {
      if (levelOf(row, plan.dimensions.length) === 0) {
        details += 1
        if (details > plan.limit) continue
      }
      kept.push(row)
    }
    truncatedGroups = details > plan.limit
  } else {
    truncatedGroups = detail.length > plan.limit
    kept = truncatedGroups ? detail.slice(0, plan.limit) : detail
  }

  const currencies: Record<string, AggregateCurrencyInfo> = {}
  plan.currencyChecks.forEach((check, index) => {
    const codes = new Set<string>()
    let mixed = false
    const scan = (row: Record<string, unknown>) => {
      const code = row[columnNames.currencyMin(index)]
      const count = toNumberOrNull(row[columnNames.currencyCount(index)]) ?? 0
      if (count > 1) mixed = true
      if (typeof code === 'string' && code.length) codes.add(code.toUpperCase())
    }
    kept.forEach(scan)
    if (otherRaw) scan(otherRaw)
    if (codes.size > 1 && !check.perRow) mixed = true
    currencies[check.measureAlias] = { codes: Array.from(codes).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), mixed }
  })

  const project = (row: Record<string, unknown>, isOther: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    plan.dimensions.forEach((dimension, index) => {
      out[dimension.alias] = isOther ? null : row[columnNames.dimension(index)] ?? null
    })
    plan.measures.forEach((measure, index) => {
      out[measure.alias] = normalizeMeasureValue(row[columnNames.measure(index)], measure.alias, prepared)
    })
    if (plan.rollup) out._level = levelOf(row, plan.dimensions.length)
    plan.dimensions.forEach((dimension, index) => {
      if (dimension.order) out[groupOrderRankKey(dimension.alias)] = isOther ? null : toNumberOrNull(row[columnNames.orderRank(index)])
    })
    return out
  }

  const rows = kept.map((row) => project(row, false))
  const result: Omit<AggregateResponse, 'mode' | 'estimate'> = {
    rows,
    groupCount: rows.length,
    truncatedGroups,
  }
  if (planHasOtherRow(plan) && otherRaw) result.otherRow = { ...project(otherRaw, true), _other: true }
  if (plan.currencyChecks.length) result.currencies = currencies
  return result
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Run one SQL aggregate for a reports dataset. Interface shaped like a future
 * `QueryEngine.aggregate()` (decision D2). Refuses (never falls back) when the
 * dataset cannot be aggregated safely (D3).
 */
export async function runAggregate(deps: AggregateDeps, req: AggregateRequest): Promise<AggregateResponse> {
  const prepared = await prepareAggregate(deps, req)
  const db = (deps.em as unknown as { getKysely: () => Kysely<any> }).getKysely()
  const mode: AggregateResponse['mode'] = typeof req.sampleRows === 'number' && req.sampleRows > 0 ? 'sample' : 'full'
  if (req.explainOnly) {
    const rows = await executeGuarded(db, buildExplainStatement(prepared.plan), req.timeoutMs, req.signal)
    const first = rows[0] ?? {}
    const estimate = parseExplain(first['QUERY PLAN'] ?? Object.values(first)[0])
    return { rows: [], groupCount: 0, truncatedGroups: false, estimate, mode }
  }
  const rows = await executeGuarded(db, buildAggregateStatement(prepared.plan), req.timeoutMs, req.signal)
  return { ...mapAggregateRows(rows, prepared), mode }
}

/** Test seam: assemble the plan without executing it. */
export async function prepareAggregatePlan(deps: AggregateDeps, req: AggregateRequest): Promise<AggregatePlan> {
  return (await prepareAggregate(deps, req)).plan
}

export type { PreparedAggregate }

// ---------------------------------------------------------------------------
// Detail rows (flat lists with authoring features)
// ---------------------------------------------------------------------------

export type DetailRequest = SourceRequest &
  Pick<AggregateRequest, 'joinedDatasets' | 'computed' | 'timezone' | 'timeoutMs' | 'signal'> & {
    /** Computed / joined columns returned with each row id (base fields are read through the QueryEngine). */
    columns: string[]
    sort: { field: string; dir: 'asc' | 'desc' }[]
    pageSize: number
    offset: number
    /** Also run `count(*)` over the same FROM / WHERE. */
    withTotal?: boolean
    /** Only `EXPLAIN` the count statement (cost guard). */
    explainOnly?: boolean
  }

/**
 * A joined column stored encrypted. SQL cannot read its plaintext, so the
 * detail statement returns the joined row key in its place and the caller
 * reads the value through the QueryEngine of the joined entity (decryption,
 * tenant and organization scope).
 */
export type DeferredJoinColumn = {
  alias: string
  joinId: string
  entityType: string
  /** Joined dataset field to read. */
  column: string
  /** Joined entity column the key matches (the join's remote column). */
  keyColumn: string
}

export type DetailResponse = {
  rows: { id: string; values: Record<string, unknown> }[]
  hasMore: boolean
  total?: number
  estimate?: AggregateEstimate
  /** Columns whose `values` hold the joined row key, not the value. */
  deferredJoinColumns?: DeferredJoinColumn[]
}

function normalizeDetailValue(value: unknown, field: ResolvedField): unknown {
  if (value === null || value === undefined) return null
  if (field.kind === 'money') return typeof value === 'number' ? String(value) : value
  if ((field.kind === 'float' || field.kind === 'integer') && typeof value === 'string' && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(value.trim())) {
    return Number(value)
  }
  return value
}

/**
 * Detail columns read in SQL. A column is shown, never grouped or compared,
 * so an encrypted joined column is not refused: it is replaced by the joined
 * row key and returned as deferred, to be read decrypted by the caller. Any
 * other column is guarded like a dimension (encrypted base / custom fields
 * are read by the QueryEngine and never reach this list).
 */
async function resolveDetailColumns(
  deps: AggregateDeps,
  ctx: FieldContext,
  req: Pick<DetailRequest, 'columns' | 'tenantId'>,
): Promise<{ columns: { alias: string; field: ResolvedField }[]; deferred: DeferredJoinColumn[] }> {
  const columns: { alias: string; field: ResolvedField }[] = []
  const deferred: DeferredJoinColumn[] = []
  const encryptedByEntity = new Map<string, ReadonlySet<string> | null>()
  for (const alias of req.columns) {
    const field = resolveDatasetField(ctx, alias)
    const entry = field.source === 'join' ? ctx.joins.get(field.joinId) : undefined
    if (field.source === 'join' && entry) {
      const entityType = entry.dataset.entityType
      if (!encryptedByEntity.has(entityType)) {
        encryptedByEntity.set(entityType, await readEncryptedFieldSet(deps.container, entityType, req.tenantId))
      }
      const encrypted = encryptedByEntity.get(entityType)
      // An unreadable encryption map counts as encrypted: the QueryEngine read is always safe.
      const isEncrypted = datasetField(entry.dataset, field.column)?.encrypted === true
        || encrypted === null
        || isEncryptedLikeField(encrypted!, field.column)
      if (isEncrypted) {
        deferred.push({ alias, joinId: field.joinId, entityType, column: field.column, keyColumn: entry.join.remoteColumn })
        columns.push({ alias, field: { ref: `${field.joinId}.${entry.join.remoteColumn}`, kind: 'id', source: 'join', joinId: field.joinId, column: entry.join.remoteColumn } })
        continue
      }
    }
    ctx.guarded.push({ field, use: 'dimension' })
    columns.push({ alias, field })
  }
  return { columns, deferred }
}

/**
 * One page of row ids in report order (filter logic, cross filters, joins,
 * computed sort keys), with computed / joined column values. Row-level RBAC
 * (`*.querying` subscribers) and the row-safety rule apply as for aggregates.
 */
export async function runDetail(deps: AggregateDeps, req: DetailRequest): Promise<DetailResponse> {
  if (!req.tenantId) throw new Error('[internal] runDetail: tenantId is required')
  if (!req.organizationId) throw new Error('[internal] runDetail: organizationId is required')
  const db = kyselyOf(deps.em)
  assertRowSafe(req.dataset.entityType)
  const ctx = createFieldContext(deps.em, req)
  const { columns, deferred } = await resolveDetailColumns(deps, ctx, req)
  const sort = req.sort.map((entry) => {
    const field = resolveDatasetField(ctx, entry.field)
    ctx.guarded.push({ field, use: 'range_filter' })
    return { field, dir: entry.dir }
  })
  const source = await prepareSource(deps, req, ctx, Array.from(new Set([...req.columns, ...req.sort.map((entry) => entry.field)])))
  await assertNoEncryptedUse(deps, db, ctx, req.tenantId, ctx.guarded)
  const finalized = finalizeSource(source, ctx)
  if (req.explainOnly) {
    const rows = await executeGuarded(db, { execute: (executor: Kysely<any>) => sql<Record<string, unknown>>`explain (format json) ${buildDetailCountStatement(finalized)}`.execute(executor) }, req.timeoutMs, req.signal)
    const first = rows[0] ?? {}
    return { rows: [], hasMore: false, estimate: parseExplain(first['QUERY PLAN'] ?? Object.values(first)[0]) }
  }
  const pageSize = Math.min(100, Math.max(1, Math.floor(req.pageSize)))
  const plan: DetailPlan = { ...finalized, columns, sort, limit: pageSize + 1, offset: Math.max(0, Math.floor(req.offset)) }
  const raw = await executeGuarded(db, buildDetailStatement(plan), req.timeoutMs, req.signal)
  const rows = raw.slice(0, pageSize).map((row) => ({
    id: String(row[DETAIL_ID_COLUMN]),
    values: Object.fromEntries(columns.map((column, index) => [column.alias, normalizeDetailValue(row[detailColumnName(index)], column.field)])),
  }))
  const out: DetailResponse = { rows, hasMore: raw.length > pageSize }
  if (deferred.length) out.deferredJoinColumns = deferred
  if (req.withTotal) {
    const counted = await executeGuarded(db, buildDetailCountStatement(finalized), req.timeoutMs, req.signal)
    out.total = Number(counted[0]?.n ?? 0)
  }
  return out
}

// ---------------------------------------------------------------------------
// Grouped Details: the rows behind the groups an aggregate returned
// ---------------------------------------------------------------------------

/** Most rows one grouped-details statement returns (exports read up to their row cap in one statement). */
export const GROUP_DETAIL_STATEMENT_MAX = 100_000

export type GroupDetailRequest = SourceRequest &
  Pick<AggregateRequest, 'joinedDatasets' | 'computed' | 'timezone' | 'timeoutMs' | 'signal'> & {
    /** The aggregate's group keys (field, granularity), in group-key order. */
    dimensions: Pick<AggregateDimension, 'field' | 'granularity' | 'alias'>[]
    /** Group-key values per returned group, in result order (`tuples[i][k]` for key `k`). */
    tuples: unknown[][]
    /** Computed / joined columns read in SQL (base fields are read through the QueryEngine). */
    columns: string[]
    /** Order inside a group (after the group order). */
    sort: { field: string; dir: 'asc' | 'desc' }[]
    /** Rows to return; one more is read to flag truncation. */
    maxRows: number
  }

export type GroupDetailResponse = {
  /** `group`: index of the row's group in `tuples`. */
  rows: { id: string; group: number; values: Record<string, unknown> }[]
  truncated: boolean
  deferredJoinColumns?: DeferredJoinColumn[]
}

async function prepareGroupDetailPlan(deps: AggregateDeps, req: GroupDetailRequest): Promise<{ plan: DetailPlan; deferred: DeferredJoinColumn[] }> {
  if (!req.tenantId) throw new Error('[internal] runGroupDetail: tenantId is required')
  if (!req.organizationId) throw new Error('[internal] runGroupDetail: organizationId is required')
  assertRowSafe(req.dataset.entityType)
  const ctx = createFieldContext(deps.em, req)
  const dimensions = req.dimensions.map((dimension) => resolveDimension(ctx, req.dataset, { field: dimension.field, alias: dimension.alias, ...(dimension.granularity ? { granularity: dimension.granularity } : {}) }))
  const { columns, deferred } = await resolveDetailColumns(deps, ctx, req)
  const sort = req.sort.map((entry) => {
    const field = resolveDatasetField(ctx, entry.field)
    ctx.guarded.push({ field, use: 'range_filter' })
    return { field, dir: entry.dir }
  })
  const queryFields = Array.from(new Set([...req.dimensions.map((dimension) => dimension.field), ...req.columns, ...req.sort.map((entry) => entry.field)]))
  const source = await prepareSource(deps, req, ctx, queryFields)
  await assertNoEncryptedUse(deps, kyselyOf(deps.em), ctx, req.tenantId, ctx.guarded)
  const maxRows = Math.min(GROUP_DETAIL_STATEMENT_MAX, Math.max(1, Math.floor(req.maxRows)))
  const plan: DetailPlan = {
    ...finalizeSource(source, ctx),
    columns,
    sort,
    limit: maxRows + 1,
    offset: 0,
    groups: { dimensions, tuples: req.tuples, timezone: ctx.timezone },
  }
  return { plan, deferred }
}

/**
 * The record rows behind the groups a grouped aggregate returned, in one
 * statement: same FROM / joins / filters / cross filters / row-level RBAC
 * and group-key bucket SQL as the aggregate, restricted to the returned
 * group-key tuples (bound arrays, `IS NOT DISTINCT FROM`, so blank groups
 * match) and ordered by group, then `sort`, then id. Returns row ids with
 * the computed / joined columns; the caller hydrates base fields by id.
 */
export async function runGroupDetail(deps: AggregateDeps, req: GroupDetailRequest): Promise<GroupDetailResponse> {
  if (!req.tuples.length || !req.dimensions.length) return { rows: [], truncated: false }
  const { plan, deferred } = await prepareGroupDetailPlan(deps, req)
  const raw = await executeGuarded(kyselyOf(deps.em), buildDetailStatement(plan), req.timeoutMs, req.signal)
  const kept = plan.limit - 1
  const rows = raw.slice(0, kept).map((row) => ({
    id: String(row[DETAIL_ID_COLUMN]),
    group: Number(row[DETAIL_GROUP_COLUMN]) - 1,
    values: Object.fromEntries(plan.columns.map((column, index) => [column.alias, normalizeDetailValue(row[detailColumnName(index)], column.field)])),
  }))
  const out: GroupDetailResponse = { rows, truncated: raw.length > kept }
  if (deferred.length) out.deferredJoinColumns = deferred
  return out
}

/** Test seam: assemble the grouped-details plan without executing it. */
export async function prepareGroupDetailStatementPlan(deps: AggregateDeps, req: GroupDetailRequest): Promise<DetailPlan> {
  return (await prepareGroupDetailPlan(deps, req)).plan
}

/** Test seam: assemble the detail plan without executing it. */
export async function prepareDetailPlan(deps: AggregateDeps, req: DetailRequest): Promise<DetailPlan> {
  assertRowSafe(req.dataset.entityType)
  const ctx = createFieldContext(deps.em, req)
  const { columns } = await resolveDetailColumns(deps, ctx, req)
  const sort = req.sort.map((entry) => {
    const field = resolveDatasetField(ctx, entry.field)
    ctx.guarded.push({ field, use: 'range_filter' })
    return { field, dir: entry.dir }
  })
  const source = await prepareSource(deps, req, ctx, req.columns)
  await assertNoEncryptedUse(deps, kyselyOf(deps.em), ctx, req.tenantId, ctx.guarded)
  return { ...finalizeSource(source, ctx), columns, sort, limit: Math.max(1, req.pageSize) + 1, offset: req.offset }
}
