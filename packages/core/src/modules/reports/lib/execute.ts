import {
  effectiveChartGroupBy,
  measureAlias,
  type Dataset,
  type DateGranularity,
  type MeasureExpr,
  type FilterExpr,
  type ParameterDef,
  type ReportColumnDescriptor,
  type ReportDefinition,
  type Sort as DslSort,
} from '@open-mercato/shared/modules/reports/dsl'
import { SortDir, type Filter, type QueryEngine, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { buildColumnDescriptors, definitionMeasures, describeField } from './columns'
import { createProfiler, shouldEnableProfiler, type Profiler } from '@open-mercato/shared/lib/profiler'
import { bindFiltersToParameters, resolveParameters } from './parameters'
import { translateFlatList } from './query-translator'
import { readDeferredJoinColumns } from './deferred-join-columns'
import { resolveEnumLabels, resolveFkLabels } from './fk-labels'
import { createDictionarySourceReader, type DictionarySourceReader } from './dictionary-source'
import { applySummaryFormulaCurrency, rowFormulaCurrency } from './formula-currency'
import { readFieldValue, type Row } from './aggregator'
import { loadDataset } from './datasets-registry'
import { assertKnownFieldRefs, collectReferencedFieldPaths, FieldAclDeniedError, isFieldVisible, validateDefinitionAgainstAcl } from './field-redact'
import { PIVOT_OTHER_COLUMN, pivotGroupRows, readPivotMaxCols } from './pivot'
import { buildKeysetFilters, cursorAfterRow, decodeCursor, encodeCursor, keysetSort, KEYSET_TIEBREAKER, type KeysetSort } from './keyset'
import {
  applyRollupVisibility,
  applySummaryFormulas,
  assertAuthoringValid,
  computedFieldsOf,
  describeRef,
  describeSummaryFormula,
  effectiveRollup,
  findFormula,
  flatListNeedsSql,
  isComputedRef,
  refFieldKind,
  summaryFormulasOf,
} from './authoring'
import { logicalFilters } from './filter-logic'
import { assertEncryptedFiltersSupported } from './encrypted-filters'
import { isSnapshotDatasetId } from './snapshots'
import { listSnapshotRows, readSnapshotDatasetRows, runSnapshotAggregate } from './snapshot-query'
import { detailFieldsOf, redactDetailFieldsForRun, runGroupDetails, type GroupDetails } from './group-details'
import { UnsupportedFilterError } from './query-translator'
import { readTierConfig, type CostEstimate } from './tiers'
import { DatasetNotAggregatableError, ReportTimeoutError } from './sql/errors'
import { isEncryptedLikeField } from '@open-mercato/shared/lib/query/engine'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { definedOrderValues, rankLookupsFromRows, resolveEnumOrders } from './enum-order'
import {
  groupOrderRankKey,
  readEncryptedFieldSet,
  readMaxGroups,
  runAggregate,
  runDetail,
  type ResolvedCrossFilter,
  type AggregateDeps,
  type AggregateFunction,
  type AggregateMeasure,
  type AggregateRequest,
  type AggregateResponse,
} from './sql/aggregate'

function createReportsProfiler(definition: ReportDefinition, dataset: Dataset): Profiler {
  const target = `${definition.type}:${dataset.id}`
  const enabled = shouldEnableProfiler(target) || shouldEnableProfiler(`reports.${definition.type}`)
  return createProfiler({
    scope: 'reports',
    target,
    label: `reports:${target}`,
    loggerLabel: '[reports:profile]',
    enabled,
  })
}

export type ExecutionInput = {
  dataset: Dataset
  definition: ReportDefinition
  /** The features of the **running** user, not the report owner. */
  userFeatures: ReadonlySet<string>
  tenantId: string
  organizationId: string
  /** Raw parameter values from the request body / URL / schedule frozen state. */
  params?: Record<string, unknown>
  /** Parameter declarations from the report (preferred) or dataset.parameters fallback. */
  parameterDefs?: ParameterDef[]
  /**
   * Flat-list multi-page read cap (exports / schedules / async). Defaults to
   * `OM_REPORTS_INMEMORY_CAP` (25 000). Aggregated reports ignore it: they
   * aggregate in SQL and are bounded by `OM_REPORTS_MAX_GROUPS` instead.
   */
  inMemoryCap?: number
  /** Pin the clock when resolving relative date-range tokens. */
  now?: Date
  /**
   * Running user id. Forwarded with `userFeatures` to the QueryEngine so the
   * row-level RBAC layer (sync `*.querying` subscribers, query enrichers)
   * applies to report reads exactly like it does to CRUD list reads.
   */
  userId?: string
  /** Flat-list page (1-based). Aggregated reports always read every page up to the cap. */
  page?: number
  /**
   * Flat-list only: read every page up to the cap instead of one page.
   * Used by exports, schedules and async runs, which must deliver the full
   * result set, not the first screen.
   */
  readAllPages?: boolean
  /** Resolve `meta.fkLabels` after execution (default true). */
  resolveFkLabels?: boolean
  /** Required for aggregated types: request `em` + DI container for the SQL aggregation builder. */
  aggregateDeps?: AggregateDeps
  /** IANA timezone for date buckets (default `UTC`). */
  timezone?: string
  /** Statement timeout for the aggregate (default `OM_REPORTS_AGGREGATE_TIMEOUT_MS`, 30 s). */
  timeoutMs?: number
  /** Aborting cancels the running statement (`pg_cancel_backend`). */
  signal?: AbortSignal
  /** Aggregate over the first N filtered rows only (preview sample mode). */
  sampleRows?: number
  /** Flat-list keyset cursor (`meta.nextCursor` of the previous page). Wins over `page`. */
  cursor?: string
  /** Flat-list page size (≤ 100). */
  pageSize?: number
  /**
   * Grouped reports: also read the Details rows of the returned groups, up
   * to `maxRows` (`result.details`). Ignored for other report types.
   */
  details?: { maxRows: number }
}

export type ExecutionResult = {
  mode: 'sync'
  rows: Record<string, unknown>[]
  total: number
  meta: {
    duration_ms: number
    truncated: boolean
    cap: number
    /** Field list the caller can use to drive a header row (aggregated reports only). */
    fields?: string[]
    /** One descriptor per output column (kind, currency, format) — drives display formatting. */
    columns?: ReportColumnDescriptor[]
    /** Money measure columns aggregated over rows with more than one currency. */
    mixedCurrencyColumns?: string[]
    /** Raw rows read before aggregation (legacy in-memory path; no longer set). */
    scannedRows?: number
    /** Groups returned by the SQL aggregate (aggregated reports only). */
    groupCount?: number
    /** The aggregate ran over a row sample (`sampleRows`). */
    sample?: boolean
    /** Builder warnings, e.g. grouping a non-indexed field on a `large` dataset. */
    warnings?: ReportWarning[]
    /** Display labels for fk values in `rows` (`id → label`), resolved with the running user's ACL. */
    fkLabels?: Record<string, string>
    /** Flat lists: cursor of the next keyset page (absent on the last page). */
    nextCursor?: string
    /** Flat lists: `total` is a floor (`OM_LIST_COUNT_CAP`); offer "Count all". */
    totalIsFloor?: boolean
    /** Flat lists: page size used. */
    pageSize?: number
  }
  /** Grouped reports run with `details`: the record rows under each returned group. */
  details?: GroupDetails
}

export type AsyncDispatch = {
  mode: 'async'
  reason: 'over_cap' | 'requested'
  estimatedRows: number
  cap: number
}

/** Row cap for async runs (`OM_REPORTS_ASYNC_CAP`, default 100 000). */
export function readAsyncCap(): number {
  const raw = process.env.OM_REPORTS_ASYNC_CAP
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100_000
}

/** Flat-list multi-page read cap (`OM_REPORTS_INMEMORY_CAP`, default 25 000). Not used for aggregates. */
export function readEnvCap(): number {
  const raw = process.env.OM_REPORTS_INMEMORY_CAP
  if (!raw) return 25_000
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 25_000
}

/**
 * Most rows a flat list may sort by an encrypted field. The QueryEngine sorts
 * such a list in memory: every page decrypts the sort column of every matching
 * row, so a large list would decrypt the whole set once per page.
 */
export function readEncryptedSortCap(): number {
  const raw = process.env.OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS
  if (!raw) return 10_000
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10_000
}

/**
 * Definition filters as the executor runs them: custom filter logic applied,
 * parameters / date ranges / relative dates bound in the report timezone.
 */
export function bindDefinitionFilters(input: Pick<ExecutionInput, 'definition' | 'dataset' | 'params' | 'parameterDefs' | 'timezone'>, now: Date): FilterExpr[] {
  const resolved = resolveParameters(input.params, input.parameterDefs, now)
  return bindFiltersToParameters(logicalFilters(input.definition), resolved, now, {
    timezone: input.timezone,
    fieldKind: (field) => refFieldKind(input.dataset, input.definition, field),
  })
}

/**
 * Running-user context for QueryEngine reads (UMES `extensions`): identity,
 * live features and the DI resolver, so `*.querying` row-level RBAC
 * subscribers can look up what they need (memberships, settings).
 */
function queryRbac(input: Pick<ExecutionInput, 'userId' | 'userFeatures' | 'aggregateDeps'>): {
  userId?: string
  userFeatures: string[]
  resolve?: <T = unknown>(name: string) => T
} {
  const container = input.aggregateDeps?.container
  return {
    ...(input.userId ? { userId: input.userId } : {}),
    userFeatures: [...input.userFeatures],
    ...(container ? { resolve: <T = unknown>(name: string) => container.resolve<T>(name) } : {}),
  }
}

function collectFilterFields(filters: readonly FilterExpr[], into: string[]): void {
  for (const filter of filters) {
    if (filter.kind === 'group') collectFilterFields(filter.children, into)
    else into.push(filter.field)
  }
}

/**
 * Resolve cross filters: the relation must be declared, the related dataset
 * visible to the running user (`requiredFeatures`), and every condition field
 * visible under the related dataset's field ACL. Used at save and run time.
 */
export async function resolveCrossFilters(
  input: Pick<ExecutionInput, 'definition' | 'dataset' | 'userFeatures' | 'timezone'>,
  now: Date = new Date(),
): Promise<ResolvedCrossFilter[]> {
  const out: ResolvedCrossFilter[] = []
  for (const cross of input.definition.crossFilters ?? []) {
    const relation = input.dataset.relations?.find((entry) => entry.id === cross.relation)
    if (!relation) throw new UnsupportedFilterError(`Unknown relation '${cross.relation}'`)
    const related = await loadDataset(relation.dataset, input.userFeatures)
    if (!related) throw new FieldAclDeniedError([relation.id])
    const fields: string[] = []
    collectFilterFields(cross.filters ?? [], fields)
    const denied = fields.filter((field) => !isFieldVisible(field, related.fieldAcl, input.userFeatures).allowed).map((field) => `${relation.id}.${field}`)
    if (denied.length) throw new FieldAclDeniedError(denied)
    const filters = bindFiltersToParameters(cross.filters ?? [], new Map(), now, {
      timezone: input.timezone,
      fieldKind: (field) => refFieldKind(related, {}, field),
    })
    out.push({ relation, dataset: related, with: cross.with, filters })
  }
  return out
}

/**
 * Execute a report definition synchronously over the QueryEngine.
 *
 * Enforcement order matches the spec's three-point ACL contract:
 *   1. validate the definition against the **running** user's features
 *      (never the owner's)
 *   2. resolve + bind parameters
 *   3. translate to QueryOptions and pin tenant/org scopes
 *   4. run; if the result is at the cap we mark it truncated so the
 *      caller can offer async re-dispatch
 */
export async function executeFlatList(
  queryEngine: QueryEngine,
  input: ExecutionInput,
): Promise<ExecutionResult> {
  if (input.definition.type !== 'flat_list') {
    throw new Error(`executeFlatList only supports flat_list (got '${input.definition.type}')`)
  }
  const flatDefinition = input.definition
  if (isSnapshotDatasetId(input.dataset.id)) return executeSnapshotFlatList(input, flatDefinition)
  if (flatListNeedsSql(flatDefinition, input.dataset)) return executeFlatListSql(queryEngine, input, flatDefinition)
  const profiler = createReportsProfiler(input.definition, input.dataset)
  try {
    // Step 1: authoring checks + field-ACL, re-resolved against the running user.
    await profiler.measure('field-acl', () => assertRunnable(input))

    // Step 2: parameter resolution + filter binding.
    const now = input.now ?? new Date()
    const boundFilters = await profiler.measure('parameters', () => bindDefinitionFilters(input, now))
    await assertEncryptedFiltersSupported({ dataset: input.dataset, tenantId: input.tenantId, filters: boundFilters, container: input.aggregateDeps?.container })

    // Step 3: query translation. `definition.limit` bounds both the page
    // size and the number of rows a paged run can reach.
    const cap = Math.max(1, input.inMemoryCap ?? readEnvCap())
    const limit = typeof flatDefinition.limit === 'number' && flatDefinition.limit > 0 ? flatDefinition.limit : undefined
    const requestedPageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 100)))
    const baseOpts = await profiler.measure('translate', () =>
      translateFlatList(input.definition, input.dataset, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        filters: boundFilters,
        pageSize: Math.min(cap, requestedPageSize, limit ?? 100),
        page: Math.max(1, input.page ?? 1),
        rbac: queryRbac(input),
      }),
    )
    // `id` is always the final sort key: stable paging and a keyset tiebreaker.
    const order = keysetSort(baseOpts.sort)
    const selected = new Set(baseOpts.fields ?? [])
    const currencyKeys = currencyCompanionFields(input, flatDefinition.fields)
    const extraFields = Array.from(new Set([KEYSET_TIEBREAKER, ...order.map((entry) => entry.field), ...currencyKeys])).filter((field) => !selected.has(field))
    const opts: QueryOptions = {
      ...baseOpts,
      fields: [...(baseOpts.fields ?? []), ...extraFields],
      sort: order.map((entry) => ({ field: entry.field, dir: entry.dir === 'desc' ? SortDir.Desc : SortDir.Asc })),
    }
    // Rows leave with the selected fields only: paging extras go, and so do keys a
    // QueryEngine response enricher adds that the dataset does not declare (field
    // ACL governs declared fields only). Custom fields come back as `cf_<key>`.
    const returnedKeys = new Set([...(baseOpts.fields ?? []).flatMap((field) => [field, field.replace(/[^a-zA-Z0-9_]/g, '_')]), ...currencyKeys])
    const stripExtras = (row: Record<string, unknown>) => {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(row)) if (returnedKeys.has(key)) out[key] = row[key]
      return out
    }

    // An encrypted sort field is sorted in memory over every matching row, so
    // the matched set is counted first and refused above the cap.
    const sortEncryption = await sortEncryptionOf(input, order)
    const encryptedSort = sortEncryption === 'encrypted'
    if (encryptedSort) {
      await profiler.measure('encrypted-sort-guard', () => assertEncryptedSortBounded(queryEngine, input.dataset.entityType, opts))
    }

    // Step 4: run + measure.
    const started = Date.now()
    let rows: Record<string, unknown>[]
    let total: number
    let readAllTruncated = false
    let totalIsFloor = false
    let nextCursor: string | undefined
    const pageSize = opts.page?.pageSize ?? 100
    if (input.readAllPages) {
      const read = await profiler.measure('query.execute', () =>
        readPagesUntilCap(
          queryEngine,
          input.dataset.entityType,
          opts,
          limit !== undefined ? Math.min(cap, limit) : cap,
          // One page holds the whole (bounded) set: each page would re-sort all of it.
          encryptedSort ? readEncryptedSortCap() : undefined,
        ),
      )
      rows = read.rows.map(stripExtras)
      total = read.total ?? rows.length
      readAllTruncated = read.hitCap && rows.length < (limit ?? Number.POSITIVE_INFINITY)
    } else {
      const cursor = decodeCursor(input.cursor)
      const keysetFilters = cursor && sortEncryption === 'plain' ? buildKeysetFilters(order, cursor, (field) => refFieldKind(input.dataset, input.definition, field) ?? (field === KEYSET_TIEBREAKER ? 'id' : undefined)) : null
      const offset = cursor ? cursor.o : (Math.max(1, input.page ?? 1) - 1) * pageSize
      if (limit !== undefined && offset >= limit) {
        rows = []
        total = limit
      } else {
        const pageOpts: QueryOptions = keysetFilters
          ? { ...opts, filters: [...((opts.filters as Filter[] | undefined) ?? []), ...keysetFilters], page: { page: 1, pageSize } }
          : { ...opts, page: { page: Math.floor(offset / pageSize) + 1, pageSize } }
        const result = await profiler.measure('query.execute', () => queryEngine.query(input.dataset.entityType, pageOpts))
        let raw = result.items as Record<string, unknown>[]
        if (limit !== undefined && offset + raw.length > limit) raw = raw.slice(0, Math.max(0, limit - offset))
        totalIsFloor = Boolean(result.meta?.listCountCapWarning)
        const reported = typeof result.total === 'number' ? result.total : raw.length
        // Under keyset the engine counts the rows after the cursor only.
        const absolute = keysetFilters ? offset + reported : reported
        total = limit !== undefined ? Math.min(absolute, limit) : absolute
        if (limit !== undefined && absolute >= limit) totalIsFloor = false
        const reached = offset + raw.length
        const more = raw.length === pageSize && reached < (limit ?? Number.POSITIVE_INFINITY) && (totalIsFloor || reached < total)
        if (more && raw.length) nextCursor = cursorAfterRow(order, raw[raw.length - 1], reached) ?? undefined
        rows = raw.map(stripExtras)
      }
    }
    const duration_ms = Date.now() - started
    const truncated = input.readAllPages ? readAllTruncated : false

    profiler.end({ rows: rows.length, total, truncated, cap })
    return {
      mode: 'sync',
      rows,
      total,
      meta: {
        duration_ms,
        truncated,
        cap,
        pageSize,
        ...(nextCursor ? { nextCursor } : {}),
        ...(totalIsFloor ? { totalIsFloor: true } : {}),
        columns: input.definition.fields.map((key) => {
          const descriptor = describeField(input.dataset, key)
          const override = input.definition.columnFormats?.[key]
          return override ? { ...descriptor, format: { ...(descriptor.format ?? {}), ...override } } : descriptor
        }),
      },
    }
  } catch (err) {
    profiler.end({ error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

/**
 * Keyset predicates compare the cursor's plaintext values in SQL, which cannot
 * narrow a column stored as ciphertext: pages would restart and never end.
 * True when a leading sort field is encrypted (declared on the dataset or in
 * the tenant encryption map) or when encryption is on and the map cannot be
 * read; the caller then pages by offset (`cursor.o`).
 */
/**
 * Currency fields of the selected money columns (`currencyField` on the dataset
 * field) that are not selected themselves: a row carries them so the UI and
 * exports can show each amount with its currency. Fields the viewer may not
 * read under field ACL are left out.
 */
export function currencyCompanionFields(input: Pick<ExecutionInput, 'dataset' | 'userFeatures'>, selected: readonly string[]): string[] {
  const declared = new Map(input.dataset.fields.map((field) => [field.key, field]))
  const chosen = new Set(selected)
  const out = new Set<string>()
  for (const key of selected) {
    const currencyField = declared.get(key)?.kind === 'money' ? declared.get(key)?.currencyField : undefined
    if (!currencyField || chosen.has(currencyField) || !declared.has(currencyField)) continue
    if (!isFieldVisible(currencyField, input.dataset.fieldAcl, input.userFeatures).allowed) continue
    out.add(currencyField)
  }
  return [...out]
}

/**
 * Per-row currency columns of the money formulas a SQL-paged flat list shows:
 * the base field each formula inherits its currency from, read with the row
 * unless the list selects it already or the viewer may not read it.
 */
function formulaCurrencyCompanions(
  input: Pick<ExecutionInput, 'dataset' | 'userFeatures'>,
  definition: Extract<ReportDefinition, { type: 'flat_list' }>,
  joinedDatasets: Readonly<Record<string, Dataset>>,
  selected: readonly string[],
): string[] {
  const declared = new Set(input.dataset.fields.map((field) => field.key))
  const chosen = new Set(selected)
  const out = new Set<string>()
  for (const key of definition.fields) {
    const formula = findFormula(definition, key)
    if (!formula) continue
    const money = rowFormulaCurrency(formula, input.dataset, joinedDatasets)
    const currencyField = money.status === 'single' ? money.currency.currencyField : undefined
    if (!currencyField || chosen.has(currencyField) || !declared.has(currencyField)) continue
    if (!isFieldVisible(currencyField, input.dataset.fieldAcl, input.userFeatures).allowed) continue
    out.add(currencyField)
  }
  return [...out]
}

/**
 * Refuses a list sorted by an encrypted field when more rows match than
 * `OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS`: the engine would decrypt the sort
 * column of every matching row for each page.
 */
async function assertEncryptedSortBounded(queryEngine: QueryEngine, entityType: Dataset['entityType'], opts: QueryOptions): Promise<void> {
  const max = readEncryptedSortCap()
  const probe = await queryEngine.query(entityType, { ...opts, fields: [KEYSET_TIEBREAKER], sort: [], page: { page: 1, pageSize: 1 } })
  const total = typeof probe.total === 'number' ? probe.total : 0
  if (total > max || probe.meta?.listCountCapWarning) {
    throw new DatasetNotAggregatableError(
      'encrypted_sort_too_large',
      `Sorting by an encrypted field is limited to ${max} rows (${total}${probe.meta?.listCountCapWarning ? '+' : ''} match). Add filters or sort by another field.`,
    )
  }
}

/**
 * Whether a sort field (the `id` tiebreaker aside) is stored encrypted. An
 * encrypted sort (also assumed when the encryption map cannot be read) is
 * sorted in memory by the engine and cannot page by keyset: a range predicate
 * on ciphertext does not narrow. `unknown` (no DI container to read the map)
 * only gives up keyset paging.
 */
async function sortEncryptionOf(input: ExecutionInput, order: readonly KeysetSort[]): Promise<'plain' | 'encrypted' | 'unknown'> {
  const leading = order.slice(0, -1).map((entry) => entry.field)
  if (!leading.length) return 'plain'
  const declared = new Map(input.dataset.fields.map((field) => [field.key, field]))
  if (leading.some((field) => declared.get(field)?.encrypted === true)) return 'encrypted'
  if (!isTenantDataEncryptionEnabled()) return 'plain'
  const container = input.aggregateDeps?.container
  if (!container) return 'unknown'
  const encrypted = await readEncryptedFieldSet(container, input.dataset.entityType, input.tenantId)
  if (!encrypted) return 'encrypted'
  return leading.some((field) => isEncryptedLikeField(encrypted, field)) ? 'encrypted' : 'plain'
}

/**
 * Flat list over a snapshot dataset (spec 8): rows are read decrypted and
 * filtered / sorted / paged in memory (bounded by `OM_REPORTS_SNAPSHOT_READ_CAP`).
 */
async function executeSnapshotFlatList(
  input: ExecutionInput,
  definition: Extract<ReportDefinition, { type: 'flat_list' }>,
): Promise<ExecutionResult> {
  await assertRunnable(input)
  if (definition.crossFilters?.length || definition.buckets?.length || definition.formulas?.length) {
    throw new DatasetNotAggregatableError('snapshot_unsupported', 'Buckets, row formulas and cross filters are not supported on snapshot datasets')
  }
  const now = input.now ?? new Date()
  const started = Date.now()
  const filters = bindDefinitionFilters(input, now)
  const all = await readSnapshotDatasetRows(input.aggregateDeps?.em, input.dataset, { tenantId: input.tenantId, organizationId: input.organizationId })
  const cap = Math.max(1, input.inMemoryCap ?? readEnvCap())
  const pageSize = input.readAllPages ? cap : Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 100)))
  const offset = input.readAllPages ? 0 : (Math.max(1, input.page ?? 1) - 1) * pageSize
  const out = listSnapshotRows(all, {
    dataset: input.dataset,
    fields: definition.fields,
    filters,
    sort: definition.sort ?? [],
    timezone: input.timezone ?? 'UTC',
    pageSize,
    offset,
    limit: definition.limit,
  }, now)
  return {
    mode: 'sync',
    rows: out.rows,
    total: out.total,
    meta: {
      duration_ms: Date.now() - started,
      truncated: Boolean(input.readAllPages) && out.total > cap,
      cap,
      pageSize,
      columns: definition.fields.map((key) => {
        const descriptor = describeField(input.dataset, key)
        const override = definition.columnFormats?.[key]
        return override ? { ...descriptor, format: { ...(descriptor.format ?? {}), ...override } } : descriptor
      }),
    },
  }
}

/**
 * Decide if a definition should be dispatched to the async worker before any
 * query is issued. Phase 1 uses a simple heuristic: if the caller explicitly
 * requested async mode, or the dataset declares an estimated row count
 * exceeding the in-memory cap, switch to async. The full cap is then
 * authoritative; the async worker streams results into the attachments
 * module.
 */
export function shouldDispatchAsync(
  estimatedRows: number,
  requested: 'sync' | 'async' | undefined,
  cap: number = readEnvCap(),
): AsyncDispatch | null {
  if (requested === 'async') return { mode: 'async', reason: 'requested', estimatedRows, cap }
  if (estimatedRows > cap) return { mode: 'async', reason: 'over_cap', estimatedRows, cap }
  return null
}

/**
 * Row-count probe used before a sync run: a `pageSize: 1` query whose
 * `total` tells us whether the report would scan more than the in-memory
 * cap. Same filters, scope and RBAC context as the real run.
 */
export async function estimateReportRows(queryEngine: QueryEngine, input: ExecutionInput): Promise<number> {
  await assertRunnable(input)
  // Aggregates run in SQL and return at most OM_REPORTS_MAX_GROUPS rows, so
  // the source row count no longer decides sync vs async (the EXPLAIN-based
  // cost guard of spec 3 does).
  if (input.definition.type !== 'flat_list') return 0
  // SQL-paged flat lists (filter logic, joins, computed columns) are guarded by the EXPLAIN cost estimate.
  if (flatListNeedsSql(input.definition, input.dataset)) return 0
  const now = input.now ?? new Date()
  const boundFilters = bindDefinitionFilters(input, now)
  await assertEncryptedFiltersSupported({ dataset: input.dataset, tenantId: input.tenantId, filters: boundFilters, container: input.aggregateDeps?.container })
  const opts = translateFlatList(input.definition, input.dataset, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    filters: boundFilters,
    pageSize: 1,
    page: 1,
    rbac: queryRbac(input),
  })
  const probe = await queryEngine.query(input.dataset.entityType, { ...opts, page: { page: 1, pageSize: 1 } })
  if (typeof probe.total === 'number') return probe.total
  return probe.items.length
}

/**
 * Read every page (`pageSize ≤ 100`, the platform cap) until `cap` rows are
 * collected or a short page proves the result set is exhausted.
 *
 * `total` is trusted only when the engine reports it exactly: under
 * `meta.listCountCapWarning` (`OM_LIST_COUNT_CAP`) it is a floor, so paging
 * ignores it and `total` is returned as `null`. `hitCap` is true when more
 * rows exist beyond `cap` (verified with a one-row probe when the total is
 * unknown), so callers can flag the result as truncated.
 */
export async function readPagesUntilCap(
  queryEngine: QueryEngine,
  entityType: Dataset['entityType'],
  baseOpts: QueryOptions,
  cap: number,
  maxPageSize = 100,
): Promise<{ rows: Row[]; total: number | null; hitCap: boolean }> {
  const pageSize = Math.min(Math.max(1, maxPageSize), Math.max(1, cap))
  const rows: Row[] = []
  let total: number | null = null
  let totalIsFloor = false
  let exhausted = false
  for (let page = 1; rows.length < cap; page += 1) {
    const result = await queryEngine.query(entityType, { ...baseOpts, page: { page, pageSize } })
    const items = result.items as Row[]
    if (result.meta?.listCountCapWarning) totalIsFloor = true
    if (typeof result.total === 'number') total = result.total
    for (const item of items) {
      if (rows.length >= cap) break
      rows.push(item)
    }
    if (items.length < pageSize) {
      exhausted = true
      break
    }
    if (!totalIsFloor && total !== null && page * pageSize >= total) {
      exhausted = true
      break
    }
  }
  const exactTotal = totalIsFloor ? null : total
  let hitCap = false
  if (!exhausted && rows.length >= cap) {
    if (exactTotal !== null) {
      hitCap = exactTotal > rows.length
    } else {
      const probe = await queryEngine.query(entityType, { ...baseOpts, page: { page: cap + 1, pageSize: 1 } })
      hitCap = probe.items.length > 0
    }
  }
  return { rows, total: exactTotal, hitCap }
}

// ============================================================================
// Aggregated execution paths (grouped / pivot / chart / summary) — SQL
// ============================================================================

const DEFAULT_AGGREGATE_TIMEOUT_MS = 30_000

/** Statement timeout for interactive aggregate runs (`OM_REPORTS_AGGREGATE_TIMEOUT_MS`, default 30 s). */
export function readAggregateTimeoutMs(): number {
  const raw = process.env.OM_REPORTS_AGGREGATE_TIMEOUT_MS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_AGGREGATE_TIMEOUT_MS
}

/**
 * Statement timeout for worker-run aggregates: the `async` tier budget
 * (`OM_REPORTS_ASYNC_TIMEOUT_MS`, default 10 min). The legacy
 * `OM_REPORTS_BACKGROUND_TIMEOUT_MS` still wins when set.
 */
export function readBackgroundAggregateTimeoutMs(): number {
  const raw = process.env.OM_REPORTS_BACKGROUND_TIMEOUT_MS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : readTierConfig().asyncTimeoutMs
}

type AggregatedDefinition = Exclude<ReportDefinition, { type: 'flat_list' }>

/** Group keys of an aggregated definition (pivot: rows then cols). */
export function definitionGroupKeys(definition: AggregatedDefinition): string[] {
  switch (definition.type) {
    case 'grouped':
      return definition.groupBy
    case 'chart':
      return effectiveChartGroupBy(definition)
    case 'pivot':
      return [...definition.rows, ...definition.cols]
    case 'summary':
      return []
  }
}

function definitionGranularity(definition: AggregatedDefinition): Record<string, DateGranularity> {
  if (definition.type === 'summary') return {}
  return definition.granularity ?? {}
}

/** Field refs (`<joinId>.<field>`) that address a declared many-to-one join. */
function referencedJoinIds(definition: ReportDefinition, dataset: Dataset): string[] {
  const joinIds = new Set((dataset.joins ?? []).map((join) => join.id))
  const out = new Set<string>()
  const datasetKeys = new Set(dataset.fields.map((field) => field.key))
  for (const path of collectReferencedFieldPaths(definition)) {
    if (datasetKeys.has(path)) continue
    const dot = path.indexOf('.')
    if (dot > 0 && joinIds.has(path.slice(0, dot))) out.add(path.slice(0, dot))
  }
  return Array.from(out)
}

/**
 * Load the joined datasets a definition references, with the running user's
 * visibility and the joined dataset's own field ACL.
 */
async function resolveJoinedDatasets(
  definition: ReportDefinition,
  dataset: Dataset,
  userFeatures: ReadonlySet<string>,
): Promise<Record<string, Dataset>> {
  const out: Record<string, Dataset> = {}
  const denied: string[] = []
  for (const joinId of referencedJoinIds(definition, dataset)) {
    const join = dataset.joins?.find((entry) => entry.id === joinId)
    if (!join) continue
    const target = out[join.dataset] ?? (await loadDataset(join.dataset, userFeatures))
    if (!target) {
      denied.push(joinId)
      continue
    }
    out[join.dataset] = target
    for (const path of collectReferencedFieldPaths(definition)) {
      if (!path.startsWith(`${joinId}.`)) continue
      const field = path.slice(joinId.length + 1)
      if (!isFieldVisible(field, target.fieldAcl, userFeatures).allowed) denied.push(path)
    }
  }
  if (denied.length) throw new FieldAclDeniedError(denied)
  return out
}

/**
 * Checks every executor entry runs before touching data (run, preview,
 * export, tiles, embeds, schedules): the save-time authoring checks
 * (`assertAuthoringValid`: aliases, formulas, buckets, measures, filter
 * values) and the field ACL of the running user, so an ad-hoc definition is
 * held to the same rules as a saved one. Returns the joined datasets.
 */
async function assertRunnable(input: Pick<ExecutionInput, 'definition' | 'dataset' | 'userFeatures'>): Promise<Record<string, Dataset>> {
  const joinedDatasets = await resolveJoinedDatasets(input.definition, input.dataset, input.userFeatures)
  assertAuthoringValid(input.definition, input.dataset, joinedDatasets)
  assertKnownFieldRefs(input.definition, input.dataset, joinedDatasets)
  validateDefinitionAgainstAcl(input.definition, input.dataset, input.userFeatures)
  return joinedDatasets
}

/**
 * Builder warnings for `large` datasets: grouping or range-filtering a field
 * that is not in `indexedFields` likely scans the table.
 */
export function indexWarnings(definition: AggregatedDefinition, dataset: Dataset): ReportWarning[] {
  if (!dataset.large) return []
  const indexed = new Set(dataset.indexedFields ?? [])
  const fields = new Set<string>()
  for (const key of definitionGroupKeys(definition)) fields.add(key)
  const walk = (filters: FilterExpr[] | undefined) => {
    for (const filter of filters ?? []) {
      if (filter.kind === 'group') walk(filter.children)
      else if (filter.kind === 'date_range') fields.add(filter.field)
      else if (filter.op === 'gt' || filter.op === 'gte' || filter.op === 'lt' || filter.op === 'lte' || filter.op === 'between') fields.add(filter.field)
    }
  }
  walk(definition.filters)
  return Array.from(fields)
    .filter((field) => !indexed.has(field))
    .map((field) => ({ code: 'non_indexed_field' as const, field }))
}

export type ReportWarning = { code: 'non_indexed_field'; field: string }

/**
 * Build an enum-aware comparator map for the supplied dataset. Each entry
 * maps a field key → enum option index lookup, so a value declared first
 * in the dataset's `options` array sorts before later ones (default enum
 * order). Fields that aren't enums, or enums without inline `options`,
 * are absent from the map and fall back to `compareValues`.
 */
function buildEnumOrderMap(dataset: Dataset): Map<string, (v: unknown) => number> {
  const map = new Map<string, (v: unknown) => number>()
  for (const f of dataset.fields) {
    if (f.kind !== 'enum') continue
    const enumField = f as { options?: Array<string | number | { value: string | number }> }
    const opts = Array.isArray(enumField.options) ? enumField.options : []
    if (opts.length === 0) continue
    const order = new Map<string, number>()
    opts.forEach((opt, i) => {
      const v = typeof opt === 'object' && opt !== null ? String((opt as { value: unknown }).value) : String(opt)
      order.set(v, i)
    })
    map.set(f.key, (value) => {
      if (value == null) return Number.MAX_SAFE_INTEGER
      const idx = order.get(String(value))
      return idx == null ? Number.MAX_SAFE_INTEGER : idx
    })
  }
  return map
}

/**
 * Default ascending sort over the leading enum keys (declared option order),
 * used when a report does not specify its own sort. Non-enum keys keep the
 * aggregator's first-seen order.
 */
function naturalEnumSort(
  keys: readonly string[],
  enumOrder: Map<string, (v: unknown) => number>,
): DslSort[] | undefined {
  const sort: DslSort[] = []
  for (const key of keys) {
    if (!enumOrder.has(key)) break
    sort.push({ field: key, dir: 'asc' })
  }
  return sort.length ? sort : undefined
}

function sortRows(
  rows: Row[],
  sort: DslSort[] | undefined,
  enumOrder?: Map<string, (v: unknown) => number>,
): Row[] {
  if (!sort?.length) return rows
  const sorted = [...rows]
  sorted.sort((a, b) => {
    for (const s of sort) {
      const av = readFieldValue(a, s.field)
      const bv = readFieldValue(b, s.field)
      const enumIdx = enumOrder?.get(s.field)
      let cmp: number
      if (enumIdx) {
        const ai = enumIdx(av)
        const bi = enumIdx(bv)
        cmp = ai === bi ? 0 : ai < bi ? -1 : 1
      } else {
        cmp = compareValues(av, bv)
      }
      if (cmp !== 0) return s.dir === 'desc' ? -cmp : cmp
    }
    return 0
  })
  return sorted
}

function comparable(value: unknown): number | string {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  const text = String(value)
  const numeric = text.trim() === '' ? NaN : Number(text)
  return Number.isFinite(numeric) ? numeric : text
}

/** Ascending order of two display values: numbers and dates by value, text by locale, NULL last. */
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a == null && b == null) return 0
  if (a == null) return 1
  if (b == null) return -1
  const av = comparable(a)
  const bv = comparable(b)
  if (typeof av === 'number' && typeof bv === 'number') return av < bv ? -1 : av > bv ? 1 : 0
  return String(av).localeCompare(String(bv))
}

/** Every key ascending (enum keys in declared option order, NULL last). */
function ascendingSort(keys: readonly string[]): DslSort[] {
  return keys.map((field) => ({ field, dir: 'asc' as const }))
}

/**
 * Generic dispatcher — pick the right execution path for the definition
 * type. flat_list delegates to `executeFlatList`. Aggregated types run one
 * SQL aggregate (`lib/sql/aggregate.ts`) in Postgres; there is no in-memory
 * fallback (decision D3).
 *
 * Returned shape is always `{ mode: 'sync', rows, total, meta }`. For
 * pivot, `rows` is wide-format (one row per row-key combination with
 * one column per col-key combination); for summary it's a single row;
 * for grouped/chart it's one row per group.
 */
export async function executeReport(
  queryEngine: QueryEngine,
  input: ExecutionInput,
): Promise<ExecutionResult> {
  const dictionaries = createDictionarySourceReader(queryEngine, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    userId: input.userId,
    userFeatures: input.userFeatures,
  })
  const out = await executeReportRows(queryEngine, input, dictionaries)
  if (input.resolveFkLabels === false) return out
  const labelContext = {
    dataset: input.dataset,
    columns: out.meta.columns,
    rows: out.rows,
    userFeatures: input.userFeatures,
    userId: input.userId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  }
  const detailContext = out.details?.rows.length ? { ...labelContext, columns: out.details.columns, rows: out.details.rows } : null
  const fkLabels = {
    ...(await resolveFkLabels(queryEngine, labelContext)),
    ...(await resolveEnumLabels(queryEngine, labelContext, dictionaries)),
    ...(detailContext ? await resolveFkLabels(queryEngine, detailContext) : {}),
    ...(detailContext ? await resolveEnumLabels(queryEngine, detailContext, dictionaries) : {}),
  }
  return Object.keys(fkLabels).length ? { ...out, meta: { ...out.meta, fkLabels } } : out
}

function toAggregateFunction(aggregation: MeasureExpr['aggregation']): AggregateFunction {
  return aggregation
}

function buildAggregateMeasures(measures: readonly MeasureExpr[]): AggregateMeasure[] {
  const seen = new Set<string>()
  const out: AggregateMeasure[] = []
  for (const measure of measures) {
    const alias = measureAlias(measure)
    if (seen.has(alias)) continue
    seen.add(alias)
    out.push({ fn: toAggregateFunction(measure.aggregation), field: measure.field, alias })
  }
  return out
}

/** Map the definition to an aggregate request (without scope / runtime knobs). */
export function buildAggregateShape(definition: AggregatedDefinition): Pick<
  AggregateRequest,
  'dimensions' | 'measures' | 'rollup' | 'having' | 'sort' | 'limit' | 'otherBucket'
> {
  const granularity = definitionGranularity(definition)
  const dimensions = definitionGroupKeys(definition).map((field) => ({
    field,
    alias: field,
    ...(granularity[field] ? { granularity: granularity[field] } : {}),
  }))
  switch (definition.type) {
    case 'grouped':
      return {
        dimensions,
        measures: buildAggregateMeasures(definition.measures),
        rollup: effectiveRollup(definition),
        having: definition.having,
        sort: (definition.sort ?? []).map((entry) => ({ alias: entry.field, dir: entry.dir })),
        limit: definition.limit,
        otherBucket: definition.otherBucket === true && typeof definition.limit === 'number',
      }
    case 'chart': {
      const measures = buildAggregateMeasures(definition.measures ?? [])
      // Top N (+ Other) keeps the largest groups by the first plotted measure.
      const rankBy = definition.chart.yFields.find((alias) => measures.some((measure) => measure.alias === alias))
      return {
        dimensions,
        measures,
        having: definition.having,
        ...(typeof definition.limit === 'number' && rankBy ? { sort: [{ alias: rankBy, dir: 'desc' as const }] } : {}),
        limit: definition.limit,
        otherBucket: definition.otherBucket === true && typeof definition.limit === 'number',
      }
    }
    case 'pivot':
      return { dimensions, measures: definition.value ? buildAggregateMeasures([definition.value]) : [] }
    case 'summary':
      return { dimensions: [], measures: buildAggregateMeasures(definition.measures) }
  }
}

function applyCurrencyInfo(
  columns: ReportColumnDescriptor[],
  currencies: AggregateResponse['currencies'],
  groupKeys: readonly string[],
  pivotValueAlias?: string,
): string[] {
  const mixed: string[] = []
  for (const column of columns) {
    if (column.kind !== 'money' || !column.aggregation || !column.currencyField) continue
    const alias = pivotValueAlias ?? column.key
    const info = currencies?.[alias]
    if (groupKeys.includes(column.currencyField)) {
      // Each detail row carries its own currency (the group key); ROLLUP
      // totals over that key add currencies and are flagged.
      if (info?.mixed) mixed.push(column.key)
      continue
    }
    if (!info) {
      delete column.currencyField
      continue
    }
    delete column.currencyField
    if (info.mixed) {
      mixed.push(column.key)
      delete column.currency
    } else if (info.codes.length === 1) {
      column.currency = info.codes[0]
    }
  }
  return mixed
}

async function executeReportRows(
  queryEngine: QueryEngine,
  input: ExecutionInput,
  dictionaries: DictionarySourceReader,
): Promise<ExecutionResult> {
  if (input.definition.type === 'flat_list') {
    const out = await executeFlatList(queryEngine, input)
    return { ...out, meta: { ...out.meta, fields: input.definition.fields } }
  }

  // Details fields the running user may not see are left out, not refused.
  const redacted = await redactDetailFieldsForRun(input.definition, input.dataset, input.userFeatures)
  if (redacted.hidden.length) input = { ...input, definition: redacted.definition }
  const profiler = createReportsProfiler(input.definition, input.dataset)
  const definition = input.definition
  if (definition.type === 'flat_list') throw new Error('[internal] executeReportRows: flat lists run through executeFlatList')
  try {
    const joinedDatasets = await profiler.measure('field-acl', () => assertRunnable(input))
    const now = input.now ?? new Date()
    const boundFilters = await profiler.measure('parameters', () => bindDefinitionFilters(input, now))
    const crossFilters = await resolveCrossFilters(input, now)
    if (!input.aggregateDeps) {
      throw new Error('[internal] executeReport: aggregated reports require aggregateDeps ({ em, container })')
    }

    const shape = buildAggregateShape(definition)
    const snapshotRun = isSnapshotDatasetId(input.dataset.id)
    if (!snapshotRun) {
      const ordered = shape.dimensions.filter((dimension) => !dimension.granularity).map((dimension) => dimension.field)
      const orders = ordered.length
        ? await profiler.measure('enum-order', () => resolveEnumOrders(queryEngine, input.dataset, ordered, {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          userId: input.userId,
          userFeatures: input.userFeatures,
        }, dictionaries))
        : new Map()
      shape.dimensions = shape.dimensions.map((dimension) => {
        const order = dimension.granularity ? undefined : orders.get(dimension.field)
        return order ? { ...dimension, order } : dimension
      })
    }
    const started = Date.now()
    const aggregateRun = snapshotRun
      ? (req: AggregateRequest) => runSnapshotAggregate((input.aggregateDeps as AggregateDeps).em, req, readMaxGroups(), now)
      : (req: AggregateRequest) => runAggregate(input.aggregateDeps as AggregateDeps, req)
    const aggregate = await profiler.measure('sql.aggregate', () =>
      aggregateRun({
        dataset: input.dataset,
        joinedDatasets,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
        userFeatures: [...input.userFeatures],
        filters: boundFilters,
        computed: computedFieldsOf(definition),
        crossFilters,
        ...shape,
        timezone: input.timezone ?? 'UTC',
        timeoutMs: input.timeoutMs ?? readAggregateTimeoutMs(),
        signal: input.signal,
        sampleRows: input.sampleRows,
      }),
    )

    const enumOrder = buildEnumOrderMap(input.dataset)
    const orderedAliases = shape.dimensions.filter((dimension) => dimension.order).map((dimension) => dimension.alias)
    if (orderedAliases.length) {
      for (const [alias, lookup] of rankLookupsFromRows(aggregate.rows, orderedAliases, groupOrderRankKey)) enumOrder.set(alias, lookup)
      const stripRanks = (row: Row): Row => {
        const out: Row = { ...row }
        for (const alias of orderedAliases) delete out[groupOrderRankKey(alias)]
        return out
      }
      aggregate.rows = aggregate.rows.map(stripRanks)
      if (aggregate.otherRow) aggregate.otherRow = stripRanks(aggregate.otherRow)
    }
    let rows: Row[] = aggregate.rows
    let outFields: string[] = []
    let pivotValueAlias: string | undefined
    let pivotHasOther = false

    if (definition.type === 'grouped') {
      if (!definition.sort?.length && !effectiveRollup(definition)) {
        rows = sortRows(rows, naturalEnumSort(definition.groupBy, enumOrder), enumOrder)
      }
      rows = applyRollupVisibility(rows, definition)
      if (aggregate.otherRow) rows = [...rows, aggregate.otherRow]
      outFields = [...definition.groupBy, ...shape.measures.map((m) => m.alias)]
    } else if (definition.type === 'chart') {
      const keys = effectiveChartGroupBy(definition)
      // Top N ranks by the plotted measure in SQL; the axis keeps the dimension order.
      rows = shape.sort?.length ? sortRows(rows, ascendingSort(keys), enumOrder) : sortRows(rows, naturalEnumSort(keys, enumOrder), enumOrder)
      if (aggregate.otherRow) rows = [...rows, aggregate.otherRow]
      outFields = [...keys, ...shape.measures.map((m) => m.alias)]
    } else if (definition.type === 'summary') {
      outFields = shape.measures.map((m) => m.alias)
    } else {
      const value = definition.value
      pivotValueAlias = value ? measureAlias(value) : undefined
      if (!value || !pivotValueAlias) {
        rows = []
        outFields = [...definition.rows]
      } else {
        const pivot = pivotGroupRows({
          groups: rows,
          rowKeys: definition.rows,
          colKeys: definition.cols,
          valueAlias: pivotValueAlias,
          aggregation: value.aggregation,
          maxCols: readPivotMaxCols(),
          sortRowHeaders: (headers) => sortRows(headers, naturalEnumSort(definition.rows, enumOrder), enumOrder),
          sortColHeaders: (headers) => sortRows(headers, ascendingSort(definition.cols), enumOrder),
        })
        rows = pivot.rows
        pivotHasOther = pivot.hasOtherColumn
        outFields = [...definition.rows, ...pivot.columns]
      }
    }

    const summaryFormulas = summaryFormulasOf(definition)
    if (summaryFormulas.length) {
      rows = applySummaryFormulas(rows, summaryFormulas, now)
      outFields = [...outFields, ...summaryFormulas.map((formula) => formula.alias)]
    }

    const columns = refineColumns(buildColumnDescriptors(definition, input.dataset, outFields), definition, input.dataset, joinedDatasets)
    const granularity = definitionGranularity(definition)
    for (const column of columns) {
      const unit = granularity[column.key]
      if (unit && definitionGroupKeys(definition).includes(column.key)) {
        column.kind = 'date'
        column.granularity = unit
      }
      if (pivotHasOther && column.key === PIVOT_OTHER_COLUMN) column.labelKey = 'reports.pivot.otherColumn'
    }
    const seriesField = definition.type === 'chart' ? definition.chart.seriesField : undefined
    const seriesRank = seriesField ? enumOrder.get(seriesField) : undefined
    const seriesColumn = seriesField ? columns.find((column) => column.key === seriesField) : undefined
    if (seriesField && seriesRank && seriesColumn) seriesColumn.definedOrder = definedOrderValues(rows, seriesField, seriesRank)
    const mixedCurrencyColumns = applyCurrencyInfo(columns, aggregate.currencies, definitionGroupKeys(definition), pivotValueAlias)
    applySummaryFormulaCurrency(columns, summaryFormulas)
    const warnings = indexWarnings(definition, input.dataset)
    const duration_ms = Date.now() - started
    const cap = readMaxGroups()
    // Only the max-groups cap cuts a result short. A limit the report asks for
    // (top N) or the preview adds (first rows) is the shape asked for, not a cut.
    const ownLimit = typeof shape.limit === 'number' && shape.limit > 0 ? shape.limit : undefined
    const truncated = aggregate.truncatedGroups && (ownLimit === undefined || ownLimit >= cap)
    const details = definition.type === 'grouped' && input.details && !snapshotRun && detailFieldsOf(definition).length
      ? await profiler.measure('sql.details', () => runGroupDetails(queryEngine, {
        dataset: input.dataset,
        definition,
        joinedDatasets,
        filters: boundFilters,
        crossFilters,
        dimensions: shape.dimensions,
        groupRows: rows,
        maxRows: (input.details as { maxRows: number }).maxRows,
        hiddenFields: redacted.hidden,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
        userFeatures: input.userFeatures,
        timezone: input.timezone ?? 'UTC',
        timeoutMs: input.timeoutMs ?? readAggregateTimeoutMs(),
        signal: input.signal,
        deps: input.aggregateDeps as AggregateDeps,
      }))
      : undefined
    profiler.end({ rows: rows.length, groups: aggregate.groupCount, truncated })
    return {
      ...(details ? { details } : {}),
      mode: 'sync',
      rows,
      total: rows.length,
      meta: {
        duration_ms,
        truncated,
        cap,
        fields: outFields,
        columns,
        groupCount: aggregate.groupCount,
        ...(aggregate.mode === 'sample' ? { sample: true } : {}),
        ...(mixedCurrencyColumns.length > 0 ? { mixedCurrencyColumns } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    }
  } catch (err) {
    profiler.end({ error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

// ============================================================================
// Cost estimate + exact count (execution tiers)
// ============================================================================

async function bindForSql(input: ExecutionInput): Promise<Pick<AggregateRequest, 'filters' | 'computed' | 'crossFilters'> & { joinedDatasets: Record<string, Dataset> }> {
  const joinedDatasets = await assertRunnable(input)
  const now = input.now ?? new Date()
  return {
    filters: bindDefinitionFilters(input, now),
    computed: computedFieldsOf(input.definition),
    crossFilters: await resolveCrossFilters(input, now),
    joinedDatasets,
  }
}

function requireAggregateDeps(input: ExecutionInput): AggregateDeps {
  if (!input.aggregateDeps) throw new Error('[internal] reports: SQL estimates require aggregateDeps ({ em, container })')
  return input.aggregateDeps
}

const DEFAULT_EXPLAIN_TIMEOUT_MS = 2_000

/**
 * Planner estimate (`EXPLAIN`) of the statement a run would issue. Flat lists
 * are estimated as a `count(*)` over the same filters and scope. Returns
 * `null` when the statement cannot be explained (dataset not aggregatable in
 * SQL, e.g. a row-dropping `*.queried` subscriber): the tier's
 * `statement_timeout` is then the only guard.
 */
export async function estimateReportCost(input: ExecutionInput): Promise<CostEstimate | null> {
  if (isSnapshotDatasetId(input.dataset.id)) return null
  const deps = requireAggregateDeps(input)
  const redacted = await redactDetailFieldsForRun(input.definition, input.dataset, input.userFeatures)
  if (redacted.hidden.length) input = { ...input, definition: redacted.definition }
  const { filters, computed, crossFilters, joinedDatasets } = await bindForSql(input)
  const shape =
    input.definition.type === 'flat_list'
      ? { dimensions: [], measures: [{ fn: 'count' as const, alias: 'count' }] }
      : buildAggregateShape(input.definition)
  try {
    const out = await runAggregate(deps, {
      dataset: input.dataset,
      joinedDatasets,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
      userFeatures: [...input.userFeatures],
      filters,
      computed,
      crossFilters,
      ...shape,
      timezone: input.timezone ?? 'UTC',
      timeoutMs: Math.min(input.timeoutMs ?? DEFAULT_EXPLAIN_TIMEOUT_MS, DEFAULT_EXPLAIN_TIMEOUT_MS),
      signal: input.signal,
      explainOnly: true,
    })
    if (!out.estimate) return null
    return { scanRows: out.estimate.scanRows, seqScans: out.estimate.seqScans }
  } catch (err) {
    if (err instanceof FieldAclDeniedError) throw err
    if (err instanceof Error && 'code' in err && (err as { code?: string }).code === 'report_cancelled') throw err
    return null
  }
}

/**
 * Exact row count of a flat list ("Count all"), one SQL `count(*)` with the
 * same filters, scope and row-level RBAC as the list. Bounded by `timeoutMs`.
 */
export async function countFlatList(input: ExecutionInput): Promise<{ total: number; durationMs: number }> {
  if (input.definition.type !== 'flat_list') throw new Error('[internal] countFlatList only supports flat_list')
  if (isSnapshotDatasetId(input.dataset.id)) {
    const started = Date.now()
    const out = await executeSnapshotFlatList({ ...input, readAllPages: true, inMemoryCap: Number.MAX_SAFE_INTEGER }, input.definition)
    return { total: out.total, durationMs: Date.now() - started }
  }
  const deps = requireAggregateDeps(input)
  const { filters, computed, crossFilters, joinedDatasets } = await bindForSql(input)
  const started = Date.now()
  const out = await runAggregate(deps, {
    dataset: input.dataset,
    joinedDatasets,
    computed,
    crossFilters,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    userId: input.userId,
    userFeatures: [...input.userFeatures],
    filters,
    dimensions: [],
    measures: [{ fn: 'count', alias: 'count' }],
    timezone: input.timezone ?? 'UTC',
    timeoutMs: input.timeoutMs ?? readAggregateTimeoutMs(),
    signal: input.signal,
  })
  const raw = Number(out.rows[0]?.count ?? 0)
  const limit = input.definition.limit
  const total = typeof limit === 'number' && limit > 0 ? Math.min(raw, limit) : raw
  return { total: Number.isFinite(total) ? total : 0, durationMs: Date.now() - started }
}

/**
 * Soft time budget for statements that cannot carry `statement_timeout`
 * (flat lists run through the QueryEngine). Rejects with
 * `ReportTimeoutError` when `timeoutMs` elapses; the statement itself is not
 * cancelled.
 */
export async function withSoftTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReportTimeoutError(timeoutMs)), Math.max(1, timeoutMs))
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ============================================================================
// Authoring parity: column descriptors and SQL-paged flat lists (spec 7)
// ============================================================================

/**
 * Descriptors for computed group keys (buckets, formulas), joined fields and
 * summary formula columns; measures over a money formula stay money.
 */
function refineColumns(
  columns: ReportColumnDescriptor[],
  definition: ReportDefinition,
  dataset: Dataset,
  joinedDatasets: Readonly<Record<string, Dataset>>,
): ReportColumnDescriptor[] {
  const summary = new Map(summaryFormulasOf(definition).map((formula) => [formula.alias, formula]))
  const overrides = definition.columnFormats ?? {}
  const withOverride = (descriptor: ReportColumnDescriptor): ReportColumnDescriptor => {
    const override = overrides[descriptor.key]
    return override ? { ...descriptor, format: { ...(descriptor.format ?? {}), ...override } } : descriptor
  }
  return columns.map((column) => {
    const formula = summary.get(column.key)
    if (formula) return withOverride(describeSummaryFormula(formula))
    if (column.aggregation) {
      const source = column.sourceField ? findFormula(definition, column.sourceField) : undefined
      if (source?.kind === 'money' && column.aggregation !== 'count' && column.aggregation !== 'count_distinct' && column.aggregation !== 'avg') {
        const money = rowFormulaCurrency(source, dataset, joinedDatasets)
        return { ...column, kind: 'money', ...(money.status === 'single' ? money.currency : {}) }
      }
      return column
    }
    if (isComputedRef(definition, column.key) || (!dataset.fields.some((field) => field.key === column.key) && column.key.includes('.'))) {
      return withOverride(describeRef(dataset, column.key, definition, joinedDatasets))
    }
    return column
  })
}

type FlatListDefinition = Extract<ReportDefinition, { type: 'flat_list' }>

/**
 * Flat lists with filter logic, cross filters, joined or computed columns page
 * through SQL (`runDetail`): ids, computed and joined values come from one
 * statement in report order; base fields are then read through the
 * QueryEngine by id (decryption, custom fields) and merged in that order.
 * Offset paging; the cursor carries the offset.
 */
async function executeFlatListSql(
  queryEngine: QueryEngine,
  input: ExecutionInput,
  definition: FlatListDefinition,
): Promise<ExecutionResult> {
  const profiler = createReportsProfiler(definition, input.dataset)
  if (!input.aggregateDeps) throw new Error('[internal] executeReport: SQL-paged flat lists require aggregateDeps ({ em, container })')
  const deps = input.aggregateDeps
  try {
    const joinedDatasets = await assertRunnable(input)
    const now = input.now ?? new Date()
    const filters = bindDefinitionFilters(input, now)
    const crossFilters = await resolveCrossFilters(input, now)
    const baseKeys = new Set(input.dataset.fields.map((field) => field.key))
    // Computed columns win over a dataset field of the same name (authoring
    // checks reject such aliases); never hydrate them from the QueryEngine.
    const isBase = (field: string) => baseKeys.has(field) && !isComputedRef(definition, field)
    const sqlColumns = definition.fields.filter((field) => !isBase(field))
    const baseFields = definition.fields.filter(isBase)
    const currencyKeys = Array.from(new Set([
      ...currencyCompanionFields(input, baseFields),
      ...formulaCurrencyCompanions(input, definition, joinedDatasets, baseFields),
    ]))
    const sort = (definition.sort?.length ? definition.sort : input.dataset.defaultSort ?? []).map((entry) => ({ field: entry.field, dir: entry.dir === 'desc' ? 'desc' as const : 'asc' as const }))

    const cap = Math.max(1, input.inMemoryCap ?? readEnvCap())
    const limit = typeof definition.limit === 'number' && definition.limit > 0 ? definition.limit : undefined
    const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 100)), limit ?? 100)
    const startOffset = input.readAllPages ? 0 : decodeCursor(input.cursor)?.o ?? (Math.max(1, input.page ?? 1) - 1) * pageSize
    const maxRows = input.readAllPages ? Math.min(cap, limit ?? cap) : limit ?? Number.POSITIVE_INFINITY

    const hydrate = async (ids: string[]): Promise<Map<string, Record<string, unknown>>> => {
      if ((!baseFields.length && !currencyKeys.length) || !ids.length) return new Map()
      const result = await queryEngine.query(input.dataset.entityType, {
        fields: Array.from(new Set([...baseFields, ...currencyKeys, KEYSET_TIEBREAKER])),
        filters: [{ field: KEYSET_TIEBREAKER, op: 'in', value: ids }],
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        page: { page: 1, pageSize: Math.min(100, ids.length) },
        includeCustomFields: baseFields.some((field) => field.startsWith('cf:')) ? baseFields.filter((field) => field.startsWith('cf:')).map((field) => field.slice(3)) : false,
        extensions: queryRbac(input),
      })
      const map = new Map<string, Record<string, unknown>>()
      for (const item of result.items as Record<string, unknown>[]) map.set(String(item[KEYSET_TIEBREAKER]), item)
      return map
    }

    const started = Date.now()
    const rows: Record<string, unknown>[] = []
    let offset = startOffset
    let hasMore = false
    let total: number | undefined
    while (rows.length < maxRows && (input.readAllPages || rows.length === 0)) {
      const take = Math.min(pageSize, Number.isFinite(maxRows) ? maxRows - rows.length : pageSize, limit !== undefined ? Math.max(0, limit - offset) : pageSize)
      if (take <= 0) break
      const page = await profiler.measure('sql.detail', () =>
        runDetail(deps, {
          dataset: input.dataset,
          joinedDatasets,
          computed: computedFieldsOf(definition),
          crossFilters,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          userId: input.userId,
          userFeatures: [...input.userFeatures],
          filters,
          columns: sqlColumns,
          sort,
          pageSize: take,
          offset,
          withTotal: total === undefined && !input.readAllPages,
          timezone: input.timezone ?? 'UTC',
          timeoutMs: input.timeoutMs ?? readAggregateTimeoutMs(),
          signal: input.signal,
        }),
      )
      if (page.total !== undefined) total = page.total
      if (page.deferredJoinColumns?.length) {
        const deferred = page.deferredJoinColumns
        await profiler.measure('query.hydrate_joins', () => readDeferredJoinColumns(queryEngine, page.rows, deferred, {
          tenantId: input.tenantId,
          organizationId: input.organizationId,
          extensions: queryRbac(input),
        }))
      }
      const base = await profiler.measure('query.hydrate', () => hydrate(page.rows.map((row) => row.id)))
      for (const entry of page.rows) {
        const source = baseFields.length || currencyKeys.length ? base.get(entry.id) : {}
        if (!source) continue
        const row: Record<string, unknown> = {}
        for (const field of definition.fields) row[field] = field in entry.values ? entry.values[field] : source[field] ?? null
        for (const field of currencyKeys) row[field] = source[field] ?? null
        rows.push(row)
      }
      offset += page.rows.length
      hasMore = page.hasMore && (limit === undefined || offset < limit)
      if (!page.hasMore || !page.rows.length) break
    }
    const absoluteTotal = total ?? startOffset + rows.length + (hasMore ? 1 : 0)
    const cappedTotal = limit !== undefined ? Math.min(absoluteTotal, limit) : absoluteTotal
    const truncated = input.readAllPages ? hasMore && rows.length >= maxRows : false
    profiler.end({ rows: rows.length, total: cappedTotal, truncated, cap })
    return {
      mode: 'sync',
      rows,
      total: input.readAllPages ? rows.length : cappedTotal,
      meta: {
        duration_ms: Date.now() - started,
        truncated,
        cap,
        pageSize,
        ...(hasMore && !input.readAllPages ? { nextCursor: encodeCursor({ v: [], id: 'offset', o: offset }) } : {}),
        columns: definition.fields.map((key) => {
          const descriptor = describeRef(input.dataset, key, definition, joinedDatasets)
          const override = definition.columnFormats?.[key]
          return override ? { ...descriptor, format: { ...(descriptor.format ?? {}), ...override } } : descriptor
        }),
      },
    }
  } catch (err) {
    profiler.end({ error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}
