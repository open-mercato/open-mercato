import { crudSectionOperationMethods, rememberCrudRouteSectionSource, type CrudRouteSectionSource } from './form-sections/factory-route-source'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { buildScopedWhere } from '@open-mercato/shared/lib/api/crud'
import { getAuthFromCookies, getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { SELECTED_ORGANIZATION_COOKIE, parseSelectedOrganizationCookie } from '@open-mercato/shared/lib/scope/cookies'
import type { QueryEngine, Where, Sort, Page, QueryCustomFieldSource, QueryJoinEdge, EncryptedSortRowCapWarning } from '@open-mercato/shared/lib/query/types'
import { SortDir, readPreferredIdOrder, readPreferredSearchOrder } from '@open-mercato/shared/lib/query/types'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { createKyselyIdQueryRunner, getRecordAccess, type RecordAccessEntityManager } from '@open-mercato/shared/lib/access/facade'
import { compileRowAccessTermsFilter, narrowRowAccessDecision } from '@open-mercato/shared/lib/access/terms'
import { fieldHookAppliesTo, RECORD_ACCESS_META_KEY, type AccessScopeFieldHook, type PrincipalAccessSubject, type RowAccessDecision, type RowAccessTerm } from '@open-mercato/shared/lib/access/types'
import { AccessSubjectRequiredError, isAccessFieldQueryDeniedError, resolveAccessFieldQueryDeniedCode } from '@open-mercato/shared/lib/access/errors'
import { ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE, isEncryptedNegationUnsupportedError } from '../query/not-ilike'
import { collectQueryFieldUse } from '@open-mercato/shared/lib/query/field-access'
import { queryExportContinuation } from '../query/export-continuation'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveOrganizationScopeForRequest, type OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isRecord } from '../utils'
import { readJsonSafe } from '../http/readJsonSafe'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
} from '@open-mercato/shared/lib/commands/scope'
import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getZodIssueTranslation, type TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import {
  runMutationGuards,
  bridgeLegacyGuard,
  type MutationGuard,
  type MutationGuardAfterInput,
} from './mutation-guard-registry'
import { recordCrudConflict } from './conflict-metrics'
import { getAllMutationGuardInstances } from './mutation-guard-store'
import { getAllOptimisticLockReaders } from './optimistic-lock-store'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from './optimistic-lock-headers'
import { getAllSyncSubscribers } from './sync-subscriber-store'
import { getApiInterceptorsForRoute } from './interceptor-registry'
import { collectSyncSubscribers, runSyncBeforeEvent, runSyncAfterEvent } from './sync-event-runner'
import type { SyncCrudEventPayload } from './sync-event-types'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import type {
  CrudEventAction,
  CrudEventsConfig,
  CrudIndexerConfig,
  CrudIdentifierResolver,
} from './types'
import {
  extractCustomFieldValuesFromPayload,
  extractAllCustomFieldEntries,
  decorateRecordWithCustomFields,
  applyCustomFieldsNormalization,
  loadCustomFieldDefinitionIndex,
} from './custom-fields'
import {
  canReuseCustomFieldDefinitions,
  resolveCfDefIndexOrgCandidates,
  stripCustomFieldKeysInvisibleToRecord,
  type CustomFieldDefinitionIndex,
  type ResolvedCustomFieldDefinitions,
} from './custom-field-definition-index'
import { serializeExport, normalizeExportFormat, defaultExportFilename, ensureColumns, disambiguateExportColumns, type CrudExportFormat, type PreparedExport } from './exporters'
import { hasCrudExportFilters, logDataExport } from './export-audit'
import { CrudHttpError, forbidden, isCrudHttpError, translateCrudErrorBody } from './errors'
import { tryResolve } from '../di/tryResolve'
import { isTenantDataEncryptionEnabled } from '../encryption/toggles'
import { resolveEncryptionWriteHttpError } from '../encryption/encryptionWriteHttpError'
import { requireServiceWriteDek, type WriteKeyService } from '../encryption/serviceKeys'
import { guardWriteBody, withIgnoredFieldsReport, type CrudWriteGuardConfig } from './write-payload'
export type { CrudWriteGuardConfig } from './write-payload'
import type { CommandBus, CommandLogMetadata } from '@open-mercato/shared/lib/commands'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  buildCollectionTags,
  buildTranslationOverlayTag,
  buildRecordTag,
  canonicalizeResourceTag,
  debugCrudCache,
  deriveResourceFromCommandId,
  expandResourceAliases,
  invalidateCrudCache,
  isCrudCacheDebugEnabled,
  isCrudCacheEnabled,
  normalizeIdentifierValue,
  normalizeTagSegment,
  pickFirstIdentifier,
  resolveCrudCache,
} from './cache'
import { deriveCrudSegmentTag } from './cache-stats'
import { createProfiler, shouldEnableProfiler, type Profiler } from '@open-mercato/shared/lib/profiler'
import { getTranslationOverlayPlugin } from '@open-mercato/shared/lib/localization/overlay-plugin'
import { applyResponseEnrichers, applyResponseEnricherToRecord, resolveListCacheEnricherPlan, type ListCacheEnricherPlan } from './enricher-runner'
import { applyOrganizationScopedEnrichers, createEnricherRecordScope } from './enricher-scope'
import type { EnricherContext } from './response-enricher'
import type { ApiInterceptorMethod, InterceptorRequest, InterceptorResponse } from './api-interceptor'
import { runApiInterceptorsAfter, runApiInterceptorsBefore } from './interceptor-runner'
import { resolveApiInterceptorRoutePath } from '../modules/api-route-identity'
import { mergeIdFilter, parseIdsParam, isIdsParamProvided, isUuid } from './ids'
import { buildQueryParams } from './query-params'
import { isAddressCustomFieldHost } from '../../modules/entities/address-field-hosts'
import { buildAdvancedFilterFieldResolver, hasDisallowedAdvancedFilterField, isAdvancedFilterFieldParameter, mergeAdvancedFilters, readCustomFilterField, resolveLegacyCustomFieldFilter, type CrudListFieldPolicy } from './advanced-filter-integration'
import { parseExtensionHeaders } from '../umes/extension-headers'
import { createGenericOptimisticLockReader } from './optimistic-lock'
import { registerOptimisticLockReaderIfAbsent } from './optimistic-lock-store'
import { createLogger } from '../logger'
import {
  getForeignKeyViolationConstraint,
  getUniqueViolationConstraint,
  isForeignKeyViolation,
  isTransientDbError,
  isUniqueViolation,
  readPgSqlState,
} from '../db/pg-errors'
import { isDatabaseRuntimeEnabled } from '../db/runtime'
import { hasRoutedReadsInScope, runOnPrimary, runOutsideReadRouting, withReadReplica } from '../db/read-routing'
import { getTelemetryRuntime } from '../telemetry/runtime'
import {
  createBoundedPendingOperationTracker,
  parsePendingOperationCapacity,
  type BoundedPendingOperationTracker,
} from '../telemetry/pending'
import { createHash } from 'node:crypto'
import { buildTransientDbErrorResponse, resolveRequestId } from './route-error-response'
import {
  NotFoundError as MikroOrmNotFoundError,
  Utils as MikroOrmUtils,
  ValidationError as MikroOrmValidationError,
  wrap as mikroOrmWrap,
} from '@mikro-orm/core'

/**
 * The write-guard config as the CREATE path should see it.
 *
 * Everything carries over except `immutableFields`. Those name fields that cannot
 * change after creation, which by definition are fields creation must accept, so
 * enforcing them on POST would reject the request that sets them.
 */
function createWriteGuardConfig(config: CrudWriteGuardConfig | undefined): CrudWriteGuardConfig | undefined {
  if (!config?.immutableFields) return config
  const { immutableFields: _ignored, ...rest } = config
  return rest
}

/**
 * Attach the guard report to a command action's resolved response.
 *
 * Command routes parse their body through `parseScopedCommandInput`, which rides
 * the report on the parsed input under a Symbol. Without this the route's own
 * `response` callback could return a bare `{ ok: true }` and the caller would
 * never learn which keys the write dropped — the exact failure mode the guard
 * removes. A payload that carries no report is returned unchanged.
 */
function withCommandResponseReport(payload: unknown, input: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  return withIgnoredFieldsReport(payload as Record<string, unknown>, input)
}

type RbacServiceLike = {
  getGrantedFeatures: (userId: string, opts: { tenantId: string | null; organizationId: string | null }) => Promise<string[]>
}

const logger = createLogger('shared').child({ component: 'crud' })

function resolveSortParams(queryParams: Record<string, unknown>, defaultSort?: CrudDefaultSort) {
  const rawSortField = queryParams.sortField ?? queryParams.sort
  const requestedSortField =
    typeof rawSortField === 'string' && rawSortField.trim().length > 0 ? rawSortField.trim() : null
  const sortField = requestedSortField ?? defaultSort?.field ?? 'id'
  const rawSortDir =
    queryParams.sortDir ?? queryParams.order ?? (requestedSortField ? 'asc' : defaultSort?.dir ?? 'asc')
  const normalizedDir = typeof rawSortDir === 'string' ? rawSortDir.trim().toLowerCase() : 'asc'
  const sortDir = normalizedDir === 'desc' ? SortDir.Desc : SortDir.Asc
  return { sortField, sortDir }
}

function normalizeSortFieldSelector(sortField: string): string {
  if (sortField.startsWith('cf_')) return `cf:${sortField.slice(3)}`
  return sortField
}
/**
 * Translates column-name filter keys to MikroORM property names so the ORM
 * fallback path can apply buildFilters correctly.  Without this, filters like
 * `{ entity_id: { $eq: uuid } }` are silently ignored by MikroORM when the
 * underlying property is a @ManyToOne relation named `entity`.
 *
 * Uses em.getMetadata() to build a fieldName -> propertyName map at runtime.
 */
function translateFiltersForOrm(
  filters: Record<string, unknown>,
  em: any,
  entityClass: any,
): Record<string, unknown> {
  if (!filters || typeof filters !== 'object') return filters
  try {
    const metadata = em?.getMetadata?.()
    if (!metadata) return filters
    const meta = metadata.find?.(entityClass.name ?? entityClass)
    if (!meta?.properties) return filters
    const columnToProperty = new Map<string, string>()
    for (const [propName, propMeta] of Object.entries<any>(meta.properties)) {
      const fieldNames: string[] = propMeta.fieldNames ?? []
      for (const fn of fieldNames) {
        if (fn !== propName) {
          columnToProperty.set(fn, propName)
        }
      }
    }
    if (columnToProperty.size === 0) return filters
    const translateNode = (node: unknown): unknown => {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) return node
      return translateWhere(node as Record<string, unknown>)
    }
    const translateWhere = (where: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(Object.entries(where).map(([key, value]) => {
        if ((key === '$and' || key === '$or') && Array.isArray(value)) {
          return [key, value.map(translateNode)]
        }
        if (key === '$not') return [key, translateNode(value)]
        return [columnToProperty.get(key) ?? key, value]
      }))

    return translateWhere(filters)
  } catch {
    return filters
  }
}

export type CrudHooks<TCreate, TUpdate, TList> = {
  beforeList?: (q: TList, ctx: CrudCtx) => Promise<void> | void
  afterList?: (res: any, ctx: CrudCtx & { query: TList; exportFormat?: CrudExportFormat }) => Promise<void> | void
  aroundCreate?: (request: Request, ctx: CrudCtx, next: () => Promise<Response>) => Promise<Response>
  beforeCreate?: (input: TCreate, ctx: CrudCtx) => Promise<TCreate | void> | TCreate | void
  afterCreate?: (entity: any, ctx: CrudCtx & { input: TCreate }) => Promise<void> | void
  beforeUpdate?: (input: TUpdate, ctx: CrudCtx) => Promise<TUpdate | void> | TUpdate | void
  afterUpdate?: (entity: any, ctx: CrudCtx & { input: TUpdate }) => Promise<void> | void
  beforeDelete?: (id: string, ctx: CrudCtx) => Promise<void> | void
  afterDelete?: (id: string, ctx: CrudCtx) => Promise<void> | void
}

export type CrudMethodMetadata = {
  requireAuth?: boolean
  /** @deprecated Use `requireFeatures` instead — role names are mutable and can be spoofed */
  requireRoles?: string[]
  requireFeatures?: string[]
  /** @deprecated Scoped alternatives for migrating to requireFeatures. earliest-removal=0.13.0 */
  legacyRequireFeatures?: string[][]
  rateLimit?: RateLimitConfig
}

export type CrudMetadata = {
  GET?: CrudMethodMetadata
  POST?: CrudMethodMetadata
  PUT?: CrudMethodMetadata
  DELETE?: CrudMethodMetadata
}

export type OrmEntityConfig = {
  entity: any // MikroORM entity class
  idField?: string // default: 'id'
  orgField?: string | null // default: 'organizationId'; pass null to disable automatic org scoping
  tenantField?: string | null // default: 'tenantId'; pass null to disable automatic tenant scoping
  softDeleteField?: string | null // default: 'deletedAt'; pass null to disable implicit soft delete filter
}

export type CustomFieldsConfig =
  | false
  | {
      enabled: true
      entityId: any // datamodel entity id, e.g. E.example.todo
      // If true, picks body keys starting with `cf_` and maps `cf_<name>` -> `<name>`
      pickPrefixed?: boolean
      // Optional custom mapper; if provided, used instead of pickPrefixed
      map?: (data: Record<string, any>) => Record<string, any>
    }

export type CrudListCustomFieldDecorator = {
  entityIds: EntityId | EntityId[]
  resolveContext?: (item: any, ctx: CrudCtx) => { organizationId?: string | null; tenantId?: string | null }
  /**
   * When true, the factory removes raw `cf_*` and `cf:*` keys from each list
   * item after extracting them into `customValues` / `customFields`. Recommended
   * for new modules — produces the single canonical response shape requested in
   * #1769. Defaults to `false` so existing callers that read `cf_*` from the
   * top level keep working until they migrate.
   */
  stripPrefixedKeys?: boolean
}

export type CrudDefaultSort = { field: string; dir?: 'asc' | 'desc' }

export type ListConfig<TList> = {
  schema: z.ZodType<TList>
  // Optional: use the QueryEngine when entityId + fields are provided.
  // A function form lets a route narrow the projection per request — e.g. drop
  // large detail-only JSONB columns from grid listings while still selecting
  // them for single-document fetches (`?id=`). Returning fewer columns avoids
  // fetching and decrypting blobs the list never renders (#2233).
  entityId?: any
  fields?: any[] | ((query: TList, ctx: CrudCtx) => any[])
  advancedFilterFields?: readonly string[] | ((query: TList, ctx: CrudCtx) => readonly string[])
  /**
   * Map ordinary sort keys to a column or a selector with fallback columns.
   * Requested keys must be own keys; dynamic custom-field selectors remain supported.
   */
  sortFieldMap?: Record<string, any>
  /**
   * Sort used when the request carries no `sortField` / `sort` param. The field is
   * resolved through `sortFieldMap`, so a name the map defines is translated to its
   * column and an unmapped name is used as the column directly. `dir` only applies
   * together with the default field — an explicit `sortField` without `sortDir`
   * still defaults to ascending. Defaults to `{ field: 'id', dir: 'asc' }`, which is
   * only a meaningful order for sequential ids, never for random UUIDs.
   *
   * Applies to the Query Engine list path only (the route must set both `entityId`
   * and `fields`). The plain-ORM fallback list issues an unordered `find` and
   * already ignores `sortField` today, so it ignores this too.
   *
   * The list schema must keep `sortField` optional for this to take effect — a zod
   * `.default()` on `sortField` reaches the sort resolver as an explicit request and
   * pins the order itself.
   */
  defaultSort?: CrudDefaultSort
  /**
   * Appended as a secondary ascending sort whenever it differs from the resolved
   * primary sort, so rows sharing a primary value keep a stable order across pages
   * and re-fetches instead of falling back to the database's arbitrary row order.
   * Applies to explicit sorts too, and is resolved through `sortFieldMap` and gated
   * on the Query Engine path exactly like `defaultSort`.
   */
  tiebreakSortField?: string
  buildFilters?: (query: TList, ctx: CrudCtx) => Where<any> | Promise<Where<any>>
  /**
   * Synchronous per-row projection for Query Engine reads. The factory supplies
   * `{ ...ctx, query }`. Use `cacheScope` for dependencies outside the default list cache key.
   */
  transformItem?: (item: any, ctx?: CrudCtx & { query: TList }) => any
  allowCsv?: boolean
  /** Permit an explicit `withDeleted` query flag. Defaults to false. */
  allowWithDeleted?: boolean
  // The function forms mirror `fields` above: a route whose export columns depend
  // on per-request state (for example custom-field definitions discovered in
  // `beforeList`) MUST resolve them from `ctx` rather than from module-level
  // mutable state, which would bleed one tenant's columns into another's export.
  csv?: {
    headers: string[] | ((query: TList, ctx: CrudCtx) => string[])
    row: (item: any, ctx: CrudCtx) => (string | number | boolean | null | undefined)[]
    filename?: string
  }
  export?: CrudExportOptions
  customFieldSources?: QueryCustomFieldSource[]
  joins?: QueryJoinEdge[]
  decorateCustomFields?: CrudListCustomFieldDecorator
  /**
   * When true, LIST queries skip the default organization_id / tenant_id guards in both the
   * query-engine path and the ORM-fallback path (including the empty-`organizationIds`
   * short-circuit and the automatic scope injection into `buildScopedWhere`).
   *
   * `buildFilters` MUST fully encode row visibility (typically as `$or` of scoped branches) and
   * MUST fail closed when the principal lacks a resolvable tenant/org.
   *
   * Scope: this flag only affects GET/list reads. Update and delete operations always keep
   * their automatic tenant/org scoping in `buildScopedWhere` as a write-side safety guard, so
   * callers cannot accidentally mutate rows outside the caller's tenant/org.
   *
   * With this flag, `HybridQueryEngine` delegates to the basic engine, so custom-field (`cf:*`)
   * filters/sorts, `search_tokens` fulltext filtering, and vector-search branches are bypassed.
   */
  omitAutomaticTenantOrgScope?: boolean
  /**
   * When false, the query engine returns encrypted fields as stored (ciphertext) and performs no
   * DEK lookup. Defaults to true — today's behaviour. Set it on generic, entity-agnostic list
   * surfaces that select every column and do not need plaintext.
   *
   * Caveat: declining also disables the plaintext-sort path, so a sort on an encrypted field
   * degrades to SQL `ORDER BY` over ciphertext. The query engine logs one warning when that
   * combination is requested.
   */
  decryptEncryptedFields?: boolean
  /** When true, skip server-side CRUD GET cache for this list (avoids stale empty payloads after mutations). */
  disableListCache?: boolean
  /** Request the bounded total in the page statement when supported. */
  inlineListCount?: boolean
  /** When true for a validated query, serve the response without reading or storing the CRUD cache. */
  disableListCacheForQuery?: (query: TList, ctx: CrudCtx) => boolean
  /**
   * Per-request list-cache partition for scope that `buildFilters` derives from state the
   * cache key cannot see (memberships, dates, the caller's features). Return a string to add
   * it to the cache key, `undefined` to keep the default key, or `null` to bypass the cache
   * for this request. Runs only when the list cache is enabled for the request.
   */
  cacheScope?: (query: TList, ctx: CrudCtx) => string | null | undefined | Promise<string | null | undefined>
}

export type CrudExportColumnConfig = {
  field: string
  header?: string
  resolve?: (item: any) => unknown
}

export type CrudExportOptions = {
  enabled?: boolean
  formats?: CrudExportFormat[]
  filename?: string | ((format: CrudExportFormat) => string)
  columns?: CrudExportColumnConfig[]
  batchSize?: number
}

const DEFAULT_EXPORT_FORMATS: CrudExportFormat[] = ['csv', 'json', 'xml', 'markdown']
const DEFAULT_EXPORT_BATCH_SIZE = 1000
const MIN_EXPORT_BATCH_SIZE = 100
const MAX_EXPORT_BATCH_SIZE = 10000
const EXPORT_MAX_PAGES = 1000

type ColumnResolver = {
  field: string
  header: string
  resolve: (item: any) => unknown
}

function resolveAvailableExportFormats(list?: ListConfig<any>): CrudExportFormat[] {
  if (!list) return []
  if (list.export?.enabled === false) return []
  const formats = list.export?.formats && list.export.formats.length > 0
    ? [...list.export.formats]
    : [...DEFAULT_EXPORT_FORMATS]
  if (!list.export?.formats && list.allowCsv && !formats.includes('csv')) formats.push('csv')
  return Array.from(new Set(formats))
}

function resolveExportBatchSize(list: ListConfig<any> | undefined, requestedPageSize: number): number {
  const fallback = Math.max(requestedPageSize, DEFAULT_EXPORT_BATCH_SIZE)
  const raw = list?.export?.batchSize ?? fallback
  return Math.min(Math.max(raw, MIN_EXPORT_BATCH_SIZE), MAX_EXPORT_BATCH_SIZE)
}

function sanitizeFieldName(base: string, used: Set<string>, fallbackIndex: number): string {
  const trimmed = base.trim()
  const sanitized = trimmed.replace(/[^a-zA-Z0-9_\-]/g, '_') || `field_${fallbackIndex}`
  const normalized = /^[A-Za-z_]/.test(sanitized) ? sanitized : `f_${sanitized}`
  let candidate = normalized
  let counter = 1
  while (used.has(candidate)) {
    candidate = `${normalized}_${counter++}`
  }
  used.add(candidate)
  return candidate
}

function buildExportFromColumns(items: any[], columnsConfig: CrudExportColumnConfig[]): PreparedExport {
  const used = new Set<string>()
  const columns: ColumnResolver[] = columnsConfig.map((col, idx) => {
    const fieldName = sanitizeFieldName(col.field || `field_${idx}`, used, idx)
    const header = col.header?.trim().length ? col.header!.trim() : col.field || `Field ${idx + 1}`
    const resolver = col.resolve
      ? col.resolve
      : ((item: any) => (item != null ? (item as any)[col.field] : undefined))
    return { field: fieldName, header, resolve: resolver }
  })
  const rows = items.map((item) => {
    const row: Record<string, unknown> = {}
    columns.forEach((column) => {
      try {
        row[column.field] = column.resolve(item)
      } catch {
        row[column.field] = undefined
      }
    })
    return row
  })
  return {
    columns: disambiguateExportColumns(columns.map(({ field, header }) => ({ field, header }))),
    rows,
  }
}

function buildExportFromCsv(
  items: any[],
  csv: NonNullable<ListConfig<any>['csv']>,
  query: unknown,
  ctx: CrudCtx,
): PreparedExport {
  const used = new Set<string>()
  const resolvedHeaders = typeof csv.headers === 'function' ? csv.headers(query as any, ctx) : csv.headers
  const columns = disambiguateExportColumns(resolvedHeaders.map((header, idx) => ({
    field: sanitizeFieldName(header || `column_${idx + 1}`, used, idx),
    header: header || `Column ${idx + 1}`,
  })))
  const rows = items.map((item) => {
    const values = csv.row(item, ctx) || []
    const row: Record<string, unknown> = {}
    columns.forEach((column, idx) => {
      row[column.field] = values[idx]
    })
    return row
  })
  return { columns, rows }
}

function buildDefaultExport(items: any[]): PreparedExport {
  const rows = items.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return { ...(item as Record<string, unknown>) }
    }
    return { value: item }
  })
  return {
    columns: ensureColumns(rows),
    rows,
  }
}

function prepareExportData(items: any[], list: ListConfig<any>, query: unknown, ctx: CrudCtx): PreparedExport {
  if (list.export?.columns && list.export.columns.length > 0) {
    return buildExportFromColumns(items, list.export.columns)
  }
  if (list.csv) {
    return buildExportFromCsv(items, list.csv, query, ctx)
  }
  const prepared = buildDefaultExport(items)
  return {
    columns: ensureColumns(prepared.rows, prepared.columns),
    rows: prepared.rows,
  }
}

function finalizeExportFilename(list: ListConfig<any>, format: CrudExportFormat, fallbackBase: string): string {
  const extension = format === 'markdown' ? 'md' : format
  const fromExport = list.export?.filename
  const apply = (value: string | null | undefined): string | null => {
    if (!value) return null
    const trimmed = value.trim()
    if (!trimmed) return null
    const sanitized = trimmed.replace(/[^a-z0-9_\-\.]/gi, '_')
    const lower = sanitized.toLowerCase()
    if (lower.endsWith(`.${extension}`)) return sanitized
    const withoutExtension = sanitized.includes('.') ? sanitized.replace(/\.[^.]+$/, '') : sanitized
    const base = withoutExtension.trim().length > 0 ? withoutExtension : sanitized
    return `${base}.${extension}`
  }
  if (typeof fromExport === 'function') {
    const computed = apply(fromExport(format))
    if (computed) return computed
  } else {
    const computed = apply(fromExport)
    if (computed) return computed
  }
  if (format === 'csv' && list.csv?.filename) {
    const csvName = apply(list.csv.filename)
    if (csvName) return csvName
  }
  return defaultExportFilename(fallbackBase, format)
}

function omitRecordAccessMeta<TItem>(items: TItem[]): TItem[] {
  return items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || !(RECORD_ACCESS_META_KEY in item)) return item
    const { [RECORD_ACCESS_META_KEY]: _omitted, ...rest } = item as Record<string, unknown>
    return rest as TItem
  })
}

function normalizeFullRecordForExport(
  input: any,
  options?: { preserveAccessMeta?: boolean },
): any {
  if (!input || typeof input !== 'object') return input
  if (Array.isArray(input)) return input.map((item) => normalizeFullRecordForExport(item, options))
  const record: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(input)) {
    if (key.startsWith('cf_') || key.startsWith('cf:')) continue
    if (options?.preserveAccessMeta && key === RECORD_ACCESS_META_KEY) {
      record[key] = value
      continue
    }
    // Strip enricher namespaced fields and metadata from exports
    if (key === '_meta') continue
    if (key.startsWith('_') && key.length > 1) continue
    record[key] = value
  }
  const custom = extractAllCustomFieldEntries(input)
  for (const [rawKey, value] of Object.entries(custom)) {
    record[rawKey] = value
  }
  return record
}

type ExportMaskedSnapshot = {
  byRef: WeakMap<object, Map<string, unknown>>
  byIndex: Array<Map<string, unknown>>
  length: number
}

function readMaskableValue(record: Record<string, unknown>, key: string): { present: boolean; value: unknown } {
  if (!key.startsWith('cf:') && !key.startsWith('cf_')) {
    return { present: Object.prototype.hasOwnProperty.call(record, key), value: record[key] }
  }
  const bareKey = key.slice(3)
  const locations: Array<[string, unknown]> = []
  for (const prefixedKey of [`cf_${bareKey}`, `cf:${bareKey}`]) {
    if (Object.prototype.hasOwnProperty.call(record, prefixedKey)) locations.push([prefixedKey, record[prefixedKey]])
  }
  for (const containerKey of ['customValues', 'customFields']) {
    const container = record[containerKey]
    if (!container || typeof container !== 'object') continue
    const entries: Array<[unknown, unknown]> = Array.isArray(container)
      ? container.map((entry) => [entry?.key, entry?.value])
      : Object.entries(container)
    for (const [entryKey, value] of entries) {
      if (typeof entryKey === 'string' && entryKey.trim() === bareKey) locations.push([containerKey, value])
    }
  }
  return { present: locations.length > 0, value: locations }
}

function readMaskedSnapshotForRow(row: unknown): Map<string, unknown> {
  const masked = new Map<string, unknown>()
  if (!row || typeof row !== 'object' || Array.isArray(row)) return masked
  const record = row as Record<string, unknown>
  const access = record[RECORD_ACCESS_META_KEY]
  if (!access || typeof access !== 'object' || Array.isArray(access)) return masked
  const fields = (access as { fields?: unknown }).fields
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return masked
  for (const [key, level] of Object.entries(fields as Record<string, unknown>)) {
    if (level !== 'masked') continue
    const current = readMaskableValue(record, key)
    if (current.present) masked.set(key, current.value)
  }
  return masked
}

function snapshotMaskedExportValues(items: unknown[]): ExportMaskedSnapshot {
  const byRef = new WeakMap<object, Map<string, unknown>>()
  const byIndex: Array<Map<string, unknown>> = []
  for (const item of items) {
    const masked = readMaskedSnapshotForRow(item)
    byIndex.push(masked)
    if (item && typeof item === 'object') byRef.set(item, masked)
  }
  return { byRef, byIndex, length: items.length }
}

function valuesMatchForMaskCarryover(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    try {
      return JSON.stringify(left) === JSON.stringify(right)
    } catch {
      return false
    }
  }
  return false
}

function pruneUnmatchedMaskedAccessMeta<T>(
  normalizedItems: T[],
  rawHookItems: unknown[],
  snapshot: ExportMaskedSnapshot,
): T[] {
  return normalizedItems.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const record = item as Record<string, unknown>
    const access = record[RECORD_ACCESS_META_KEY]
    if (!access || typeof access !== 'object' || Array.isArray(access)) return item
    const fields = (access as { fields?: unknown }).fields
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return item
    const rawItem = rawHookItems[index]
    const priorMasked = (rawItem && typeof rawItem === 'object' ? snapshot.byRef.get(rawItem) : undefined)
      ?? (normalizedItems.length === snapshot.length ? snapshot.byIndex[index] : undefined)
    let changed = false
    const nextFields: Record<string, unknown> = {}
    for (const [key, level] of Object.entries(fields as Record<string, unknown>)) {
      if (level === 'masked') {
        const current = readMaskableValue(record, key)
        const hadSameValue = priorMasked?.has(key) === true
          && current.present
          && valuesMatchForMaskCarryover(current.value, priorMasked.get(key))
        if (!hadSameValue) {
          changed = true
          continue
        }
      }
      nextFields[key] = level
    }
    if (!changed) return item
    return {
      ...record,
      [RECORD_ACCESS_META_KEY]: {
        ...(access as Record<string, unknown>),
        fields: nextFields,
      },
    } as T
  })
}
export type CreateConfig<TCreate> = {
  schema: z.ZodType<TCreate>
  mapToEntity: (input: TCreate, ctx: CrudCtx) => Record<string, any>
  customFields?: CustomFieldsConfig
  response?: (entity: any) => any
}

export type UpdateConfig<TUpdate> = {
  schema: z.ZodType<TUpdate>
  // Must contain a string uuid `id` field
  getId?: (input: TUpdate) => string
  applyToEntity: (entity: any, input: TUpdate, ctx: CrudCtx) => void | Promise<void>
  customFields?: CustomFieldsConfig
  response?: (entity: any) => any
}

export type DeleteConfig = {
  // Where to take id from; default: query param `id`
  idFrom?: 'query' | 'body'
  softDelete?: boolean // default true
  response?: (id: string) => any
}

export type CrudCommandActionConfig = {
  commandId: string
  schema?: z.ZodTypeAny
  mapInput?: (args: { parsed: any; raw: any; ctx: CrudCtx }) => Promise<any> | any
  metadata?: (args: { input: any; parsed: any; raw: any; ctx: CrudCtx }) => Promise<CommandLogMetadata | null> | CommandLogMetadata | null
  // `input` is the mapped command input. It carries `ignoredFields` when the write
  // guard found keys it will not apply, so a response can tell the caller what was
  // dropped instead of answering a bare `{ ok: true }`.
  response?: (args: { result: any; logEntry: any | null; ctx: CrudCtx; input?: unknown }) => any
  status?: number
}

export type CrudCtx = {
  container: AwilixContainer
  auth: AuthContext | null
  organizationScope: OrganizationScope | null
  selectedOrganizationId: string | null
  organizationIds: string[] | null
  request?: Request
  listFieldPolicy?: CrudListFieldPolicy
}

export type CrudFactoryOptions<TCreate, TUpdate, TList> = {
  metadata?: CrudMetadata
  /**
   * How writes handle keys they will not apply. Defaults to aliasing snake_case
   * onto the declared camelCase name and reporting the rest as `ignoredFields`.
   */
  writeGuard?: CrudWriteGuardConfig
  orm: OrmEntityConfig
  list?: ListConfig<TList>
  create?: CreateConfig<TCreate>
  update?: UpdateConfig<TUpdate>
  del?: DeleteConfig
  events?: CrudEventsConfig<any>
  indexer?: CrudIndexerConfig<any>
  resolveIdentifiers?: CrudIdentifierResolver
  hooks?: CrudHooks<TCreate, TUpdate, TList>
  actions?: {
    create?: CrudCommandActionConfig
    update?: CrudCommandActionConfig
    delete?: CrudCommandActionConfig
  }
  /** Response enricher configuration. When set, enrichers targeting this entity run after afterList hook. */
  enrichers?: {
    /** Entity ID for enricher matching (e.g., 'customers.person') */
    entityId: string
    /** Opt in to fresh detail enrichment for a one-record list request. */
    detailRequest?: (query: TList) => boolean
  }
}

function deriveResourceFromActions(actions: CrudFactoryOptions<any, any, any>['actions']): string | null {
  if (!actions) return null
  const ids: Array<string | null | undefined> = [actions.create?.commandId, actions.update?.commandId, actions.delete?.commandId]
  for (const id of ids) {
    const resolved = deriveResourceFromCommandId(id)
    if (resolved) return resolved
  }
  return null
}

const MODULE_ID_SEGMENT = /^[a-z][a-z0-9_]*$/

/**
 * The module a CRUD route belongs to, for per-module read replicas
 * (`DATABASE_READ_URL__<MODULE_ID>`): the events module, else the entity id's
 * `<module>:` prefix, else the command id's `<module>.` prefix.
 */
type CrudRouteModuleHints = Readonly<{
  events?: Readonly<{ module?: string }>
  list?: Readonly<{ entityId?: unknown }>
  actions?: Readonly<Partial<Record<'create' | 'update' | 'delete', Readonly<{ commandId?: string }> | undefined>>>
}>

export function resolveCrudRouteModuleId(opts: CrudRouteModuleHints): string | undefined {
  const candidates = [
    opts.events?.module,
    typeof opts.list?.entityId === 'string' ? opts.list.entityId.split(':')[0] : undefined,
    opts.actions?.create?.commandId?.split('.')[0],
    opts.actions?.update?.commandId?.split('.')[0],
    opts.actions?.delete?.commandId?.split('.')[0],
  ]
  return candidates.find((candidate): candidate is string => typeof candidate === 'string' && MODULE_ID_SEGMENT.test(candidate))
}

function resolveResourceAliasesList(
  opts: CrudFactoryOptions<any, any, any>,
  ormEntityName: string | undefined
): { primary: string; aliases: string[] } {
  const eventsResource =
    opts.events?.module && opts.events?.entity ? `${opts.events.module}.${opts.events.entity}` : null
  const commandResource = deriveResourceFromActions(opts.actions)
  const rawCandidate = eventsResource ?? commandResource ?? ormEntityName ?? 'resource'
  const primary = canonicalizeResourceTag(rawCandidate) ?? 'resource'
  return { primary, aliases: [] }
}

function mergeCommandMetadata(base: CommandLogMetadata, override: CommandLogMetadata | null | undefined): CommandLogMetadata {
  if (!override) return base
  const mergedContext = {
    ...(base.context ?? {}),
    ...(override.context ?? {}),
  }
  const merged: CommandLogMetadata = {
    ...base,
    ...override,
  }
  if (Object.keys(mergedContext).length > 0) merged.context = mergedContext
  else if ('context' in merged) delete merged.context
  return merged
}

function json(data: any, init?: ResponseInit) {
  return new Response(JSON.stringify(data), {
    ...(init || {}),
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
  })
}

// Set-Cookie value that expires the stale selection so the next request falls
// back to the caller's home org. Attributes mirror how the directory module's
// OrganizationSwitcher sets it (`om_selected_org=...; path=/; samesite=lax`).
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

function attachOperationHeader(res: Response, logEntry: unknown) {
  if (!res || !(res instanceof Response)) return res
  if (!isRecord(logEntry)) return res
  const undoToken = typeof logEntry.undoToken === 'string' ? logEntry.undoToken : null
  const id = typeof logEntry.id === 'string' ? logEntry.id : null
  const commandId = typeof logEntry.commandId === 'string' ? logEntry.commandId : null
  if (!undoToken || !id || !commandId) return res
  const actionLabel = typeof logEntry.actionLabel === 'string' ? logEntry.actionLabel : null
  const resourceKind = typeof logEntry.resourceKind === 'string' ? logEntry.resourceKind : null
  const resourceId = typeof logEntry.resourceId === 'string' ? logEntry.resourceId : null
  const createdAt = logEntry.createdAt instanceof Date
    ? logEntry.createdAt.toISOString()
    : (typeof logEntry.createdAt === 'string' ? logEntry.createdAt : new Date().toISOString())
  const headerValue = serializeOperationMetadata({
    id,
    undoToken,
    commandId,
    actionLabel,
    resourceKind,
    resourceId,
    executedAt: createdAt,
  })
  try {
    res.headers.set('x-om-operation', headerValue)
  } catch {
    // no-op if headers already sent
  }
  return res
}

async function attachOptimisticLockResponseHeader(
  response: Response,
  input: {
    request: Request
    container: AwilixContainer
    tenantId: string | null | undefined
    organizationId: string | null
    resourceKind: string
    resourceId: string | null | undefined
    entity?: unknown
  },
): Promise<void> {
  if (!input.request.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)) return
  if (!input.tenantId || !input.resourceId) return
  try {
    let nextUpdatedAt: string | null = null
    if (input.entity && typeof input.entity === 'object') {
      const candidate = (input.entity as Record<string, unknown>).updatedAt ?? (input.entity as Record<string, unknown>).updated_at
      if (candidate instanceof Date && !Number.isNaN(candidate.getTime())) {
        nextUpdatedAt = candidate.toISOString()
      } else if (typeof candidate === 'string' && candidate.trim().length > 0) {
        nextUpdatedAt = candidate.trim()
      }
    }
    if (!nextUpdatedAt) {
      const reader = getAllOptimisticLockReaders()[input.resourceKind]
      if (reader) {
        const em = input.container.resolve('em') as EntityManager
        const freshEm = typeof em?.fork === 'function' ? em.fork() : em
        nextUpdatedAt = await reader(freshEm, {
          resourceKind: input.resourceKind,
          resourceId: input.resourceId,
          tenantId: input.tenantId,
          organizationId: input.organizationId,
        })
      }
    }
    if (nextUpdatedAt) {
      response.headers.set(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME, nextUpdatedAt)
    }
  } catch {
    // Non-fatal: never break a committed PUT response if reading the post-commit timestamp fails
  }
}
/**
 * Stable, UPPER_SNAKE classification codes for the generic 500/503 fallback
 * bodies below. See `apps/docs/docs/framework/runtime/request-lifecycle.mdx`
 * for the full contract.
 *
 * - `DATABASE_UNAVAILABLE` — `isTransientDbError` matched (503 branch).
 * - `DATABASE_ERROR` — a Postgres SQLSTATE is present (via `readPgSqlState`)
 *   but was not already classified as transient (503), foreign-key (409), or
 *   unique-constraint (409) violation.
 * - `PERSISTENCE_ERROR` — a MikroORM `ValidationError`/`NotFoundError` that
 *   was not already handled by a more specific branch.
 * - `INTERNAL_ERROR` — default fallback for anything else.
 */
type CrudErrorCode = 'INTERNAL_ERROR' | 'DATABASE_ERROR' | 'PERSISTENCE_ERROR' | 'DATABASE_UNAVAILABLE'

function classifyCrudError(err: unknown): { code: CrudErrorCode; pgSqlState: string | null } {
  const pgSqlState = readPgSqlState(err)
  if (pgSqlState) return { code: 'DATABASE_ERROR', pgSqlState }
  if (err instanceof MikroOrmValidationError || err instanceof MikroOrmNotFoundError) {
    return { code: 'PERSISTENCE_ERROR', pgSqlState: null }
  }
  return { code: 'INTERNAL_ERROR', pgSqlState: null }
}

/**
 * Translates a `z.ZodError`'s `issues` before they reach the client. Every other error path
 * in this factory (CrudHttpError, the interceptor rejection, the DB-error branches below)
 * already routes its message through `translate()` — this covers a `.refine()`/`superRefine`
 * issue whose `params` opts in via `i18nKey`/`i18nFallback`. An issue with no `i18nKey` (zod's
 * own built-in messages included) is left exactly as it was. See "Zod .refine()/superRefine
 * messages" in `packages/shared/AGENTS.md` for the full convention and rationale.
 */
function translateZodIssues(issues: z.ZodIssue[], translate: TranslateWithFallbackFn): z.ZodIssue[] {
  return issues.map((issue) => {
    const message = getZodIssueTranslation(issue)
    return message ? { ...issue, message: translate(message.key, message.fallback) } : issue
  })
}

async function handleError(err: unknown, request?: Request, resourceKind?: string): Promise<Response> {
  if (err instanceof Response) return err
  const httpError = resolveEncryptionWriteHttpError(err, request?.method) ?? err
  if (isCrudHttpError(httpError)) {
    const { translate } = await resolveTranslations()
    return json(translateCrudErrorBody(httpError.body, translate), {
      status: httpError.status,
      ...(httpError.headers ? { headers: httpError.headers } : {}),
    })
  }
  // A command interceptor that blocked with an explicit status is a deliberate business
  // rejection, not a server fault — surface its status and message instead of a generic 500.
  // Without a usable status the error falls through to the historical handling below (issue #5045).
  const interceptorRejection = getCommandInterceptorHttpRejection(err)
  if (interceptorRejection) {
    return json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  const { translate } = await resolveTranslations()
  if (isAccessFieldQueryDeniedError(err)) {
    return json({
      error: translate('api.errors.fieldQueryDenied', 'You are not allowed to filter, sort or search by this field'),
      code: resolveAccessFieldQueryDeniedCode(err),
    }, { status: 403 })
  }
  if (isEncryptedNegationUnsupportedError(err)) {
    return json({
      error: translate(
        'api.errors.encryptedNegationUnsupported',
        'Negated text filtering on encrypted fields requires an indexable search term and enabled search tokens',
      ),
      code: ENCRYPTED_NEGATION_UNSUPPORTED_ERROR_CODE,
    }, { status: 400 })
  }
  if (err instanceof z.ZodError) {
    return json({ error: translate('errors.invalid_input', 'Invalid input'), details: translateZodIssues(err.issues, translate) }, { status: 400 })
  }
  if (isTransientDbError(err)) {
    // Transient DB unavailability (pool exhausted, `max_connections` reached, DB
    // restarting) is retryable — surface a 503 with a Retry-After hint instead of
    // a generic 500 so clients back off and retry once the DB recovers. Carries
    // the same requestId correlation contract as the other branches below.
    const requestId = resolveRequestId(request)
    logger.warn('Transient DB failure during CRUD handler', {
      message: err instanceof Error ? err.message : undefined,
      requestId,
    })
    return buildTransientDbErrorResponse(requestId, translate)
  }

  if (isForeignKeyViolation(err)) {
    // SQLSTATE 23503 covers both directions: a DELETE blocked by a dependent row
    // and an INSERT/UPDATE pointing at a missing parent. Either way it is a
    // data-state conflict the caller can act on, so answer 409 instead of 500.
    // The constraint name stays in the log only: it maps internal table/column
    // names and has no business in a client-facing body. The missing-parent
    // direction is often a server-side defect, so the error is still reported to
    // telemetry and carries a requestId exactly like the generic 500 below.
    const requestId = resolveRequestId(request)
    const constraint = getForeignKeyViolationConstraint(err)
    logger.warn('Foreign key violation during CRUD handler', {
      message: err instanceof Error ? err.message : undefined,
      constraint,
      requestId,
    })
    getTelemetryRuntime()?.reportError(err, {
      module: 'crud',
      code: 'crud.foreign_key_violation',
      attributes: { requestId, errorName: 'ForeignKeyViolation', constraint: constraint ?? undefined },
    })
    recordCrudConflict('foreign_key_violation', resourceKind, 'crud')
    return json(
      {
        error: translate(
          'api.errors.foreignKeyViolation',
          'The record is still referenced by other data, or references a record that does not exist',
        ),
        code: 'FOREIGN_KEY_VIOLATION',
        requestId,
      },
      { status: 409, headers: { 'x-request-id': requestId } },
    )
  }

  if (isUniqueViolation(err)) {
    // SQLSTATE 23505: insert/update collided with an existing unique key (or
    // partial unique index). Same data-state conflict shape as FK — answer 409
    // instead of a raw 500 (issue #6467: relocating an email interaction onto a
    // CRM record that already has the same external_message_id). Constraint
    // names stay in the log/telemetry only.
    const requestId = resolveRequestId(request)
    const constraint = getUniqueViolationConstraint(err)
    logger.warn('Unique constraint violation during CRUD handler', {
      message: err instanceof Error ? err.message : undefined,
      constraint,
      requestId,
    })
    getTelemetryRuntime()?.reportError(err, {
      module: 'crud',
      code: 'crud.unique_violation',
      attributes: { requestId, errorName: 'UniqueViolation', constraint: constraint ?? undefined },
    })
    recordCrudConflict('unique_violation', resourceKind, 'crud')
    const { translate } = await resolveTranslations()
    return json(
      {
        error: translate('errors.unique_violation', 'A record with the same unique values already exists'),
        code: 'UNIQUE_VIOLATION',
        requestId,
      },
      { status: 409, headers: { 'x-request-id': requestId } },
    )
  }

  // Unexpected exceptions still collapse into a generic 500 for the client (no internal
  // detail leaked), but a requestId ties that response to this log line and to whatever
  // reaches APM, so a client/support ticket citing it can be correlated with server-side
  // detail (issue #5608).
  const message = err instanceof Error ? err.message : undefined
  const stack = err instanceof Error ? err.stack : undefined
  const errorName = err instanceof Error ? err.name : undefined
  const requestId = resolveRequestId(request)
  const { code, pgSqlState } = classifyCrudError(err)
  logger.error('Unexpected CRUD error', { message, stack, err, requestId, code })
  getTelemetryRuntime()?.reportError(err, {
    module: 'crud',
    code: `crud.${code.toLowerCase()}`,
    attributes: { requestId, errorName, code, pgCode: pgSqlState ?? undefined },
  })
  const body: Record<string, unknown> = {
    error: translate('api.errors.internal', 'Internal server error'),
    message: translate('api.errors.internalMessage', 'Something went wrong. Please try again later.'),
    requestId,
    code,
  }
  return json(body, { status: 500, headers: { 'x-request-id': requestId } })
}

const LIFECYCLE_ACTION_MAP: Record<string, { before: string; after: string }> = {
  created: { before: 'creating', after: 'created' },
  updated: { before: 'updating', after: 'updated' },
  deleted: { before: 'deleting', after: 'deleted' },
}

function deriveLifecycleEventIds(events: CrudEventsConfig | undefined, action: 'created' | 'updated' | 'deleted'): { beforeEventId: string | null; afterEventId: string | null; entity: string | null } {
  if (!events?.module || !events?.entity) return { beforeEventId: null, afterEventId: null, entity: null }
  const mapping = LIFECYCLE_ACTION_MAP[action]
  if (!mapping) return { beforeEventId: null, afterEventId: null, entity: null }
  const entity = `${events.module}.${events.entity}`
  return {
    beforeEventId: `${entity}.${mapping.before}`,
    afterEventId: `${entity}.${mapping.after}`,
    entity,
  }
}

function buildSyncPayload(
  base: {
    eventId: string
    entity: string
    operation: 'create' | 'update' | 'delete'
    timing: 'before' | 'after'
    resourceId: string | null
    userId: string
    organizationId: string | null
    tenantId: string
    em: EntityManager
    request: Request
    crudFormSectionPolicy?: true
  },
  extra?: {
    payload?: Record<string, unknown>
    previousData?: Record<string, unknown>
    entityData?: Record<string, unknown>
  },
): SyncCrudEventPayload {
  return {
    ...base,
    payload: extra?.payload,
    previousData: extra?.previousData,
    entityData: extra?.entityData,
  }
}

function collectAndRunGuards(
  container: AwilixContainer,
  organizationScope: OrganizationScope | null,
): { allGuards: MutationGuard[] } {
  const allGuards = [...getAllMutationGuardInstances()]
  const legacyGuard = bridgeLegacyGuard(container, organizationScope)
  if (legacyGuard) allGuards.push(legacyGuard)
  return { allGuards }
}

async function runGuardAfterSuccessCallbacks(
  callbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }>,
  base: Omit<MutationGuardAfterInput, 'metadata'>,
): Promise<void> {
  for (const { guard, metadata: guardMeta } of callbacks) {
    try {
      await guard.afterSuccess!({ ...base, metadata: guardMeta })
    } catch (error) {
      logger.error('Mutation guard afterSuccess failed', { guardId: guard.id, err: error })
    }
  }
}

function snapshotEntity(entity: unknown): Record<string, unknown> | undefined {
  if (!entity || typeof entity !== 'object') return undefined
  return safeClone(entity) as Record<string, unknown>
}

function toInterceptorHeaders(headers: Headers): Record<string, string> {
  const output: Record<string, string> = {}
  headers.forEach((value, key) => {
    output[key] = value
  })
  return output
}

function cleanInterceptorObject(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined
  return Object.fromEntries(Object.entries(value).filter(([, current]) => current !== undefined))
}

function cloneInterceptorQuery(value: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(value)
  } catch {
    // Values that cannot be cloned stay shared; the pre-run snapshot still
    // detects an in-place rewrite of them.
    return value
  }
}

type AccessLogServiceLike = {
  log: (input: any) => Promise<unknown> | unknown
  logMany?: (inputs: any[]) => Promise<unknown> | unknown
  flush?: () => Promise<void> | void
}

function resolveAccessLogService(container: AwilixContainer): AccessLogServiceLike | null {
  const registrations = (container as { registrations?: Record<string, unknown> }).registrations
  if (registrations && !Object.prototype.hasOwnProperty.call(registrations, 'accessLogService')) {
    return null
  }

  try {
    const service = container.resolve?.('accessLogService') as AccessLogServiceLike | undefined
    if (service && typeof service.log === 'function') return service
  } catch {
    return null
  }
  return null
}

function shouldBlockAccessLogWrites(): boolean {
  return isDatabaseRuntimeEnabled() || process.env.OM_CRUD_ACCESS_LOG_BLOCKING === '1'
}

const CRUD_ACCESS_LOG_TRACKER_KEY = Symbol.for('@open-mercato/shared.crudAccessLogPendingTracker')

type CrudAccessLogTrackerStore = {
  tracker?: BoundedPendingOperationTracker
}

function crudAccessLogTrackerStore(): CrudAccessLogTrackerStore {
  const globalStore = globalThis as unknown as Record<symbol, CrudAccessLogTrackerStore | undefined>
  globalStore[CRUD_ACCESS_LOG_TRACKER_KEY] ??= {}
  return globalStore[CRUD_ACCESS_LOG_TRACKER_KEY]
}

function getCrudAccessLogTracker(): BoundedPendingOperationTracker {
  const current = crudAccessLogTrackerStore()
  const configuredCapacity = parsePendingOperationCapacity(process.env.AUDIT_LOGS_MAX_PENDING)
  const capacity = configuredCapacity >= 2 ? configuredCapacity : parsePendingOperationCapacity(undefined)
  if (current.tracker && (current.tracker.capacity === capacity || current.tracker.pending > 0)) {
    return current.tracker
  }
  current.tracker?.dispose()
  current.tracker = createBoundedPendingOperationTracker({
    capacity,
    scopeCapacity: Math.floor(capacity / 2),
    stage: 'crud_dispatch',
    onDrop: ({ dropped, totalDropped, backlogDrained }) => {
      logger.warn('Dropped access-log dispatches because pending capacity was full', {
        backlogDrained,
        capacity,
        dropped,
        totalDropped,
        stage: 'crud_dispatch',
      })
    },
    onError: (err) => {
      logger.warn('Access-log dispatch tracker callback failed', { err, stage: 'crud_dispatch' })
    },
  })
  return current.tracker
}

function pendingCrudAccessLogCount(): number {
  return crudAccessLogTrackerStore().tracker?.pending ?? 0
}

export async function flushPendingCrudAccessLogs(): Promise<void> {
  await crudAccessLogTrackerStore().tracker?.flush()
}

function logForbidden(details: Record<string, unknown>) {
  try {
    logger.warn('Forbidden request', details)
  } catch {}
}

function collectFieldNames(items: any[]): string[] {
  const set = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    for (const key of Object.keys(item)) {
      if (typeof key === 'string' && key.length > 0) set.add(key)
    }
  }
  return Array.from(set)
}

function determineAccessType(query: unknown, total: number, idField: string): string {
  if (query && typeof query === 'object' && query !== null && idField in (query as Record<string, unknown>)) {
    const value = (query as Record<string, unknown>)[idField]
    if (value !== undefined && value !== null && String(value).length > 0) return 'read:item'
  }
  return total > 1 ? 'read:list' : 'read'
}

function createCrudProfiler(resource: string, operation: string): Profiler {
  const enabled = shouldEnableProfiler(resource)
  return createProfiler({
    scope: `crud:${operation}`,
    target: resource,
    label: `${resource}:${operation}`,
    loggerLabel: '[crud:profile]',
    enabled,
  })
}

export type LogCrudAccessOptions = {
  container: AwilixContainer
  auth: AuthContext | null
  request?: Request
  items: any[]
  idField?: string
  resourceKind: string
  organizationId?: string | null
  tenantId?: string | null
  query?: unknown
  accessType?: string
  fields?: string[]
}

export type LogCrudAccessResult = {
  mode: 'batch' | 'fanout' | 'blocking' | 'skipped'
  count: number
  pending: number
  /** `true` only when a `skipped` result rejected loggable work because the dispatch backlog was full. */
  dropped?: boolean
}

async function requireAccessLogWriteKey(container: LogCrudAccessOptions['container'], tenantId: string | null): Promise<void> {
  if (!tenantId || !isTenantDataEncryptionEnabled()) return
  const service = tryResolve<WriteKeyService>(container, 'tenantEncryptionService')
  if (!service) return
  await requireServiceWriteDek(service, tenantId)
}

export async function logCrudAccess(options: LogCrudAccessOptions): Promise<LogCrudAccessResult> {
  const { container, auth, request, items, resourceKind } = options
  if (!auth) return { mode: 'skipped', count: 0, pending: pendingCrudAccessLogCount() }
  if (!Array.isArray(items) || items.length === 0) return { mode: 'skipped', count: 0, pending: pendingCrudAccessLogCount() }
  const service = resolveAccessLogService(container)
  if (!service) return { mode: 'skipped', count: 0, pending: pendingCrudAccessLogCount() }

  const idField = options.idField || 'id'
  const tenantId = options.tenantId ?? auth.tenantId ?? null
  const organizationId = options.organizationId ?? auth.orgId ?? null
  const actorUserId = (auth.keyId ?? auth.sub) ?? null
  const fields = options.fields && options.fields.length ? options.fields : collectFieldNames(items)
  const accessType = options.accessType ?? determineAccessType(options.query, items.length, idField)

  const context: Record<string, unknown> = {
    resultCount: items.length,
    accessType,
  }
  if (options.query && typeof options.query === 'object' && options.query !== null) {
    context.queryKeys = Object.keys(options.query as Record<string, unknown>)
  }
  try {
    if (request) {
      const url = new URL(request.url)
      context.path = url.pathname
    }
  } catch {
    // ignore url parsing issues
  }

  const uniqueIds = new Set<string>()
  const payloads: Record<string, unknown>[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rawId = (item as any)[idField]
    const resourceId = normalizeIdentifierValue(rawId)
    if (!resourceId || uniqueIds.has(resourceId)) continue
    uniqueIds.add(resourceId)
    const payload: Record<string, unknown> = {
      tenantId,
      organizationId,
      actorUserId,
      resourceKind,
      resourceId,
      accessType,
    }
    if (fields.length > 0) payload.fields = fields
    if (Object.keys(context).length > 0) payload.context = context
    payloads.push(payload)
  }
  if (!payloads.length) return { mode: 'skipped', count: 0, pending: pendingCrudAccessLogCount() }
  await requireAccessLogWriteKey(container, tenantId)

  const blocking = shouldBlockAccessLogWrites()
  const dispatchMode: 'batch' | 'fanout' = typeof service.logMany === 'function' ? 'batch' : 'fanout'
  const tracker = getCrudAccessLogTracker()
  const admission = tracker.tryStart(async () => {
    try {
      if (typeof service.logMany === 'function') {
        await service.logMany(payloads)
      } else {
        // Legacy fallback for service mocks/implementations without logMany.
        await Promise.all(
          payloads.map((payload) =>
            Promise.resolve(service.log(payload)).catch((err) => {
              try {
                logger.error('Failed to record access log', { err, payload })
                getTelemetryRuntime()?.reportError(err, { module: 'shared', code: 'shared.crud_access_log_failed' })
              } catch {}
              return undefined
            }),
          ),
        )
      }
    } catch (err) {
      try {
        logger.error('Failed to record access logs (batch)', { err, count: payloads.length })
        getTelemetryRuntime()?.reportError(err, { module: 'shared', code: 'shared.crud_access_log_batch_failed' })
      } catch {}
    }
  }, [tenantId?.toLowerCase() ?? ''])
  if (!admission.accepted) {
    return { mode: 'skipped', count: 0, pending: admission.pending, dropped: true }
  }
  const writePromise = admission.promise
  if (blocking) {
    await writePromise
    return { mode: 'blocking', count: payloads.length, pending: tracker.pending }
  }
  return { mode: dispatchMode, count: payloads.length, pending: tracker.pending }
}

type CrudCacheStoredValue = {
  payload: any
  generatedAt: number
  enricherOrganizations?: Array<string | null>
}

function isMikroOrmEntity(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && MikroOrmUtils.isEntity(value))
}

function isMikroOrmCollection(value: unknown): value is { isInitialized: () => boolean; getItems: (check?: boolean) => unknown[] } {
  return Boolean(value && typeof value === 'object' && MikroOrmUtils.isCollection(value))
}

function serializeFallbackOrmValue(value: unknown, seen: WeakSet<object>): unknown {
  if (!value || typeof value !== 'object') return value
  if (isMikroOrmEntity(value)) {
    return mikroOrmWrap(value as object).toObject()
  }
  if (isMikroOrmCollection(value)) {
    if (!value.isInitialized()) return undefined
    return value.getItems(false).map((entry) => serializeFallbackOrmValue(entry, seen))
  }
  if (seen.has(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
  const needsNormalization = entries.some(([, propValue]) => (
    propValue !== null &&
    typeof propValue === 'object' &&
    (seen.has(propValue) || isMikroOrmEntity(propValue) || isMikroOrmCollection(propValue))
  ))
  if (!needsNormalization) return value
  seen.add(value)
  const plain: Record<string, unknown> = {}
  for (const [key, propValue] of entries) {
    const serialized = serializeFallbackOrmValue(propValue, seen)
    if (serialized !== undefined) {
      plain[key] = serialized
    }
  }
  return plain
}

function serializeFallbackOrmItem(item: unknown): unknown {
  return serializeFallbackOrmValue(item, new WeakSet<object>())
}

function safeClone<T>(value: T): T {
  try {
    const structuredCloneFn = (globalThis as any).structuredClone
    if (typeof structuredCloneFn === 'function') {
      return structuredCloneFn(value)
    }
  } catch {}
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return value
  }
}

function collectScopeOrganizationIds(ctx: CrudCtx): Array<string | null> {
  if (Array.isArray(ctx.organizationIds)) {
    return Array.from(new Set(ctx.organizationIds))
  }
  const fallback = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  return [fallback]
}

function serializeSearchParams(params: URLSearchParams): string {
  if (!params || params.keys().next().done) return ''
  const grouped = new Map<string, string[]>()
  params.forEach((value, key) => {
    const existing = grouped.get(key) ?? []
    existing.push(value)
    grouped.set(key, existing)
  })
  const normalized: Array<[string, string[]]> = Array.from(grouped.entries()).map(([key, values]) => [key, values.sort((a, b) => a.localeCompare(b))])
  normalized.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify(normalized)
}

function resolveOverlayLocale(request: Request): string | null {
  try {
    const { overlay, resolveLocale } = getTranslationOverlayPlugin()
    if (!overlay || !resolveLocale) return null
    return resolveLocale(request) ?? null
  } catch {
    return null
  }
}

function toCacheSearchParams(query: Record<string, unknown>): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    const values = Array.isArray(value) ? value : [value]
    for (const entry of values) {
      params.append(key, typeof entry === 'object' ? JSON.stringify(entry) : String(entry))
    }
  }
  return params
}

type CrudCacheKeyOptions = {
  enricherSignature?: string
  recordScopedEnrichment?: 'bounded' | 'all'
  allowWithDeleted?: boolean
  localizesEntities?: boolean
  locale?: string | null
  interceptorQuery?: Record<string, unknown> | null
  routeScope?: string
  accessFingerprint?: string
}

const ROW_ACCESS_ID_QUERY_CHUNK = 500

type ListRowAccess = {
  entityId: string | null
  subject: PrincipalAccessSubject | null
  decision: RowAccessDecision | null
}

type FallbackRowAccess = {
  denied: boolean
  filter: Record<string, unknown> | null
  idQueryDecision: Extract<RowAccessDecision, { kind: 'terms' }> | null
}

const UNRESTRICTED_FALLBACK_ROW_ACCESS: FallbackRowAccess = { denied: false, filter: null, idQueryDecision: null }

function rowAccessCacheFingerprint(decision: RowAccessDecision | null): string {
  if (!decision || decision.kind === 'unrestricted') return ''
  if (decision.kind === 'deny') return 'deny'
  return `terms:${decision.fingerprint}`
}

function buildCrudCacheKey(
  resource: string,
  request: Request,
  ctx: CrudCtx,
  options: CrudCacheKeyOptions = {},
): string {
  const {
    enricherSignature = '',
    recordScopedEnrichment,
    allowWithDeleted = false,
    localizesEntities = false,
    locale = null,
    interceptorQuery = null,
    routeScope = '',
    accessFingerprint = '',
  } = options
  const url = new URL(request.url)
  const scopeIds = collectScopeOrganizationIds(ctx)
  const scopeSegment = scopeIds.length
    ? scopeIds.map((id) => normalizeTagSegment(id)).sort((a, b) => a.localeCompare(b)).join(',')
    : 'empty'
  const segments = [
    'crud',
    normalizeTagSegment(resource),
    'GET',
    url.pathname,
    `tenant:${normalizeTagSegment(ctx.auth?.tenantId ?? null)}`,
    `selectedOrg:${normalizeTagSegment(ctx.selectedOrganizationId ?? null)}`,
    `scope:${scopeSegment}`,
    // List payloads can vary per caller identity beyond tenant/org scope:
    // buildFilters may narrow by ctx.auth (e.g. ?mine=true), before-interceptor
    // query rewrites are feature-gated per user, and afterList/after-interceptor
    // output is embedded in the stored payload — so entries MUST be partitioned
    // per actor (API key or user), never shared across identities.
    `user:${normalizeTagSegment((ctx.auth?.keyId ?? ctx.auth?.sub) ?? null)}`,
    `query:${serializeSearchParams(url.searchParams)}`,
    `deletedPolicy:${allowWithDeleted ? 'allowed' : 'hidden'}`,
    'listFieldPolicy:v2',
  ]
  if (Array.from(url.searchParams.keys()).some((key) => key.startsWith('filter['))) {
    segments.push('advancedFilters:intersection-v3')
  }
  // The cached list payload already embeds enricher output (enrichment runs before
  // the cache store), so the cache key MUST partition by the set of enrichers a
  // request's entitlements actually select. Two callers in the same tenant/org
  // scope but with different active enrichers (e.g. one holding the enricher's
  // gating feature and one not) get distinct entries, which lets the cache-hit
  // path skip re-running enrichers without leaking ACL-gated fields across
  // feature cohorts. Routes without enrichers pass '' and keep their key shape.
  if (enricherSignature) {
    segments.push(`enrichers:${normalizeTagSegment(enricherSignature)}`)
  }
  if (recordScopedEnrichment) segments.push(`enricherScope:record-v1:${recordScopedEnrichment}`)
  if (localizesEntities) {
    segments.push('localization:registered-fields-v1')
    segments.push(`locale:${locale ? normalizeTagSegment(locale) : 'none'}`)
  }
  if (interceptorQuery) {
    segments.push(`interceptorQuery:${serializeSearchParams(toCacheSearchParams(interceptorQuery))}`)
  }
  if (routeScope) segments.push(`routeScope:${createHash('sha256').update(routeScope).digest('hex').slice(0, 32)}`)
  if (accessFingerprint) segments.push(`access:${createHash('sha256').update(accessFingerprint).digest('hex').slice(0, 32)}`)
  return segments.join('|')
}

function extractRecordIds(items: any[], idField: string): string[] {
  if (!Array.isArray(items) || !items.length) return []
  const ids = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rawId = (item as any)[idField]
    const id = normalizeIdentifierValue(rawId)
    if (id) ids.add(id)
  }
  return Array.from(ids)
}

export function makeCrudRoute<TCreate = any, TUpdate = any, TList = any>(opts: CrudFactoryOptions<TCreate, TUpdate, TList>) {
  const metadata = opts.metadata || {}
  const ormCfg = {
    entity: opts.orm.entity,
    idField: opts.orm.idField ?? 'id',
    orgField: opts.orm.orgField === null ? null : opts.orm.orgField ?? 'organizationId',
    tenantField: opts.orm.tenantField === null ? null : opts.orm.tenantField ?? 'tenantId',
    softDeleteField: opts.orm.softDeleteField === null ? null : opts.orm.softDeleteField ?? 'deletedAt',
  }
  const entityName = typeof ormCfg.entity?.name === 'string' && ormCfg.entity.name.length > 0 ? ormCfg.entity.name : undefined
  const resourceInfo = resolveResourceAliasesList(opts, entityName)
  const resourceKind = resourceInfo.primary
  const metricResourceKind = resourceKind && resourceKind !== 'resource' ? resourceKind : undefined
  const resourceAliases = resourceInfo.aliases
  const resourceTargets = expandResourceAliases(resourceKind, resourceAliases)

  // OSS opt-in optimistic locking — auto-register a generic reader for every
  // CRUD entity using the factory's own ORM config (Step 13.3 of the spec at
  // .ai/specs/implemented/2026-05-25-oss-optimistic-locking.md). Hand-wired readers
  // registered earlier via module DI (customers/sales) always win because we
  // use the `IfAbsent` variant. Skipped silently when the route has no
  // resolvable resourceKind or no ORM entity class (e.g. virtual routes).
  if (ormCfg.entity && resourceKind && resourceKind !== 'resource') {
    const genericReader = createGenericOptimisticLockReader({
      entity: ormCfg.entity,
      idField: ormCfg.idField ?? 'id',
      tenantField: ormCfg.tenantField,
      orgField: ormCfg.orgField,
      softDeleteField: ormCfg.softDeleteField,
    })
    const keysToRegister: Record<string, typeof genericReader> = { [resourceKind]: genericReader }
    for (const alias of resourceAliases) {
      if (alias && alias !== resourceKind) keysToRegister[alias] = genericReader
    }
    registerOptimisticLockReaderIfAbsent(keysToRegister)
  }
  const defaultIdentifierResolver: CrudIdentifierResolver = (entity, _action) => {
    const id = normalizeIdentifierValue((entity as any)[ormCfg.idField!])
    const orgId = ormCfg.orgField ? normalizeIdentifierValue((entity as any)[ormCfg.orgField]) : null
    const tenantId = ormCfg.tenantField ? normalizeIdentifierValue((entity as any)[ormCfg.tenantField]) : null
    return {
      id: id ?? '',
      organizationId: orgId ?? null,
      tenantId: tenantId ?? null,
    }
  }
  const identifierResolver: CrudIdentifierResolver = opts.resolveIdentifiers
    ? (entity, action) => {
        const raw = opts.resolveIdentifiers!(entity, action)
        const id = normalizeIdentifierValue(raw?.id)
        const organizationId = normalizeIdentifierValue(raw?.organizationId)
        const tenantId = normalizeIdentifierValue(raw?.tenantId)
        return {
          id: id ?? '',
          organizationId: organizationId ?? null,
          tenantId: tenantId ?? null,
        }
      }
    : defaultIdentifierResolver

  const listCustomFieldDecorator = opts.list?.decorateCustomFields
  const indexerConfig = opts.indexer as CrudIndexerConfig | undefined
  const eventsConfig = opts.events as CrudEventsConfig | undefined

  // Command-backed verbs (`actions.*`) never reach the built-in `markOrmEntityChange` calls
  // below — the handler owns the mark and the command bus owns the flush. Hand the route's
  // declared `indexer:` to the data engine for the duration of the command so a handler that
  // marks `events:` only still writes the projection the route promised, using the handler's
  // own entity and identifiers. Without this the declaration reaches no code at all (#5741).
  const withRouteIndexerDeclaration = async <TResult>(
    ctx: CrudCtx,
    operation: CrudEventAction,
    commandId: string,
    run: () => Promise<TResult>,
  ): Promise<TResult> => {
    if (!indexerConfig || !ormCfg.entity) return run()
    let de: DataEngine | null = null
    try {
      de = ctx.container.resolve('dataEngine') as DataEngine
    } catch {
      de = null
    }
    if (!de || typeof de.setDefaultIndexerConfig !== 'function') return run()
    de.setDefaultIndexerConfig({ indexer: indexerConfig, entityClass: ormCfg.entity })
    try {
      const result = await run()
      if (de.hasIndexedDefaultEntityClass?.() === false) {
        // The one genuinely undiagnosable case: a handler that marks no side effect at all,
        // so neither the route nor the command maintains the projection. One line per dropped
        // write — far narrower than warning at construction time, though not literally false-
        // positive-free: the flag tracks the route's own entity class, so a handler that
        // discharges the projection through a different class (marking a parent aggregate with
        // its own explicit `indexer:`) would also be warned about. No route in this repository
        // does that today; widen the flag to "any indexer discharged" if one ever needs to.
        logger.warn('CRUD route declares an indexer that its command handler did not discharge; the query index was not updated for this write', {
          resourceKind,
          operation,
          commandId,
          entityType: indexerConfig.entityType,
        })
      }
      return result
    } finally {
      de.setDefaultIndexerConfig(null)
    }
  }

  const inferFieldValue = (item: Record<string, unknown>, keys: string[]): string | null => {
    for (const key of keys) {
      const value = item[key]
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (trimmed.length) return trimmed
      }
    }
    return null
  }

  type CustomFieldRecordScope = {
    organizationId: string | null
    hasOrganizationId: boolean
    tenantId: string | null
    hasTenantId: boolean
  }

  const resolveOrmFieldColumn = (
    ctx: CrudCtx,
    field: string | null | undefined,
  ): { property: string; column: string } | null => {
    if (!field) return null
    const em = tryResolve<EntityManager>(ctx.container, 'em')
    const metadataName = typeof ormCfg.entity === 'string' ? ormCfg.entity : entityName
    const properties = metadataName ? em?.getMetadata?.()?.find?.(metadataName)?.properties : undefined
    if (!properties) {
      return { property: field, column: field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`) }
    }
    const property = properties[field] ?? Object.values(properties).find((entry) => entry.fieldNames?.includes(field))
    return property?.fieldNames?.[0] ? { property: property.name, column: property.fieldNames[0] } : null
  }

  const resolveListRowAccess = async (request: Request, ctx: CrudCtx): Promise<ListRowAccess | null> => {
    const recordAccess = getRecordAccess(ctx.container)
    const queryHook = recordAccess.queryHook
    if (!queryHook && !recordAccess.fieldHook) return null
    const routeContext = getRouteFeatureContext(request)
    const subject = buildAccessSubject({
      auth: ctx.auth ?? undefined,
      requiredFeatures: metadata.GET?.requireFeatures ?? [],
      effectiveOrganizationId: routeContext?.effectiveOrganizationId ?? ctx.selectedOrganizationId ?? null,
    })
    const entityId = opts.list?.entityId ? String(opts.list.entityId) : null
    const decision = entityId && queryHook?.governs(entityId)
      ? await recordAccess.decide(entityId, subject)
      : null
    return { entityId, subject, decision }
  }

  const withContributedAccessTerms = (
    listRowAccess: ListRowAccess | null,
    accessTerms: RowAccessTerm[] | undefined,
  ): ListRowAccess | null => {
    if (!accessTerms || accessTerms.length === 0) return listRowAccess
    if (!listRowAccess) {
      const entityId = opts.list?.entityId ? String(opts.list.entityId) : null
      return { entityId, subject: null, decision: narrowRowAccessDecision(null, accessTerms) }
    }
    return { ...listRowAccess, decision: narrowRowAccessDecision(listRowAccess.decision, accessTerms) }
  }

  const resolveFieldAccessEntityId = (): string | null => {
    const entityId = opts.list?.entityId ?? opts.indexer?.entityType
    return entityId ? String(entityId) : null
  }

  const buildFieldProjector = (
    fieldHook: AccessScopeFieldHook | null,
    listRowAccess: ListRowAccess | null,
  ): (<TItem>(items: TItem[]) => Promise<TItem[]>) | null => {
    const entityId = resolveFieldAccessEntityId()
    const subject = listRowAccess?.subject
    if (!fieldHook || !entityId || !fieldHookAppliesTo(fieldHook, entityId)) return null
    return async <TItem,>(items: TItem[]): Promise<TItem[]> => {
      if (items.length === 0) return items
      if (!subject) throw new AccessSubjectRequiredError(entityId)
      const plainItems = items.map((item) => JSON.parse(JSON.stringify(item)) as Record<string, unknown>)
      const projected = await fieldHook.projectRows(entityId, subject, plainItems)
      return projected as unknown as TItem[]
    }
  }

  const dropUnchangedMaskedFields = <TBody,>(ctx: CrudCtx, body: TBody): TBody => {
    const fieldHook = getRecordAccess(ctx.container).fieldHook
    const entityId = resolveFieldAccessEntityId()
    if (!fieldHook?.maskValue || !entityId || !isRecord(body) || !fieldHookAppliesTo(fieldHook, entityId)) return body
    const kept = Object.entries(body).filter(([field, value]) => {
      const mask = fieldHook.maskValue?.(entityId, field)
      return mask === undefined || value !== mask
    })
    return kept.length === Object.keys(body).length ? body : Object.fromEntries(kept) as TBody
  }

  const stripUnchangedFieldsForWrite = async <TBody,>(
    request: Request,
    ctx: CrudCtx,
    method: 'POST' | 'PUT',
    body: TBody,
  ): Promise<TBody> => {
    const fieldHook = getRecordAccess(ctx.container).fieldHook
    const entityId = resolveFieldAccessEntityId()
    if (!fieldHook?.stripUnchangedFields || !entityId || !isRecord(body) || !fieldHookAppliesTo(fieldHook, entityId)) return body
    const subject = buildAccessSubject({
      auth: ctx.auth ?? undefined,
      requiredFeatures: metadata[method]?.requireFeatures ?? [],
      effectiveOrganizationId: getRouteFeatureContext(request)?.effectiveOrganizationId ?? ctx.selectedOrganizationId ?? null,
    })
    if (!subject) return body
    const recordId = method === 'PUT' ? normalizeIdentifierValue(body.id) ?? null : null
    const stripped = await fieldHook.stripUnchangedFields(entityId, subject, recordId, body)
    return isRecord(stripped) ? stripped as TBody : body
  }

  const resolveOrmProperties = (em: EntityManager | undefined) => {
    const metadataName = typeof ormCfg.entity === 'string' ? ormCfg.entity : entityName
    return metadataName ? em?.getMetadata?.()?.find?.(metadataName)?.properties : undefined
  }

  const resolveFallbackRowAccess = (
    listRowAccess: ListRowAccess | null,
    em: EntityManager | undefined,
  ): FallbackRowAccess => {
    const decision = listRowAccess?.decision
    if (!decision || decision.kind === 'unrestricted') return UNRESTRICTED_FALLBACK_ROW_ACCESS
    if (decision.kind === 'deny') return { denied: true, filter: null, idQueryDecision: null }
    const properties = resolveOrmProperties(em)
    const filter = properties
      ? compileRowAccessTermsFilter(decision.terms, {
        resolveProperty: (column) => Object.values(properties).find((entry) => entry.fieldNames?.includes(column))?.name ?? null,
        primaryKey: ormCfg.idField,
      })
      : null
    if (filter) return { denied: false, filter, idQueryDecision: null }
    return { denied: false, filter: null, idQueryDecision: decision }
  }

  const filterFallbackListByAccessTerms = async <TItem,>(
    list: TItem[],
    entityId: string | null,
    decision: Extract<RowAccessDecision, { kind: 'terms' }>,
    em: EntityManager | undefined,
  ): Promise<TItem[]> => {
    if (!entityId || !em || list.length === 0) return []
    const { resolveRegisteredEntityTableName } = await import('../query/engine')
    if (!resolveRegisteredEntityTableName(em, entityId)) return []
    const idColumn = resolveOrmProperties(em)?.[ormCfg.idField]?.fieldNames?.[0] ?? 'id'
    const runIdQuery = createKyselyIdQueryRunner(() => em as unknown as RecordAccessEntityManager, idColumn)
    const ids = Array.from(new Set(list
      .map((item) => normalizeIdentifierValue((item as Record<string, unknown>)[ormCfg.idField]))
      .filter((id): id is string => id !== null)))
    const readable = new Set<string>()
    for (let offset = 0; offset < ids.length; offset += ROW_ACCESS_ID_QUERY_CHUNK) {
      const chunk = ids.slice(offset, offset + ROW_ACCESS_ID_QUERY_CHUNK)
      const allowed = await runIdQuery({ entityId, ids: chunk, decision })
      allowed.forEach((id) => readable.add(id))
    }
    return list.filter((item) => {
      const id = normalizeIdentifierValue((item as Record<string, unknown>)[ormCfg.idField])
      return id !== null && readable.has(id)
    })
  }

  const captureCustomFieldRecordScopes = (
    items: unknown[],
    orgField: { property: string; column: string } | null,
    tenantField: { property: string; column: string } | null,
  ): Array<CustomFieldRecordScope | null> => {
    const orgKeys = Array.from(new Set([
      ...(orgField ? [orgField.column, orgField.property] : []),
      'organization_id',
      'organizationId',
    ]))
    const tenantKeys = Array.from(new Set([
      ...(tenantField ? [tenantField.column, tenantField.property] : []),
      'tenant_id',
      'tenantId',
    ]))
    return items.map((raw) => {
      if (!isRecord(raw)) return null
      return {
        organizationId: inferFieldValue(raw, orgKeys),
        hasOrganizationId: orgKeys.some((key) => Object.prototype.hasOwnProperty.call(raw, key)),
        tenantId: inferFieldValue(raw, tenantKeys),
        hasTenantId: tenantKeys.some((key) => Object.prototype.hasOwnProperty.call(raw, key)),
      }
    })
  }

  const stripScopeOnlyColumns = (items: unknown[], scopeOnlyColumns: string[]): unknown[] => {
    if (!scopeOnlyColumns.length) return items
    return items.map((item) => {
      if (!isRecord(item)) return item
      const projected = { ...item }
      for (const column of scopeOnlyColumns) delete projected[column]
      return projected
    })
  }

  const decorateItemsWithCustomFields = async (
    items: any[],
    ctx: CrudCtx,
    precomputedDefinitions?: ResolvedCustomFieldDefinitions,
    recordScopes?: Array<CustomFieldRecordScope | null>,
  ): Promise<any[]> => {
    if (!listCustomFieldDecorator || !Array.isArray(items) || items.length === 0) return items
    const entityIds = Array.isArray(listCustomFieldDecorator.entityIds)
      ? listCustomFieldDecorator.entityIds
      : [listCustomFieldDecorator.entityIds]
    if (!entityIds.length) return items
    const cfProfiler = createCrudProfiler(resourceKind, 'custom_fields')
    cfProfiler.mark('prepare')
    let profileClosed = false
    const endProfile = (extra?: Record<string, unknown>) => {
      if (!cfProfiler.enabled || profileClosed) return
      profileClosed = true
      cfProfiler.end(extra)
    }
    try {
      const em = (ctx.container.resolve('em') as EntityManager)
      const organizationIds =
        Array.isArray(ctx.organizationIds) && ctx.organizationIds.length
          ? ctx.organizationIds
          : [ctx.selectedOrganizationId ?? null]
      const tenantId = ctx.auth?.tenantId ?? null
      // Reuse the index the query engine already resolved for this same scope
      // (#2133) instead of issuing a second `custom_field_defs` round-trip.
      const reusable = canReuseCustomFieldDefinitions(precomputedDefinitions, {
        entityIds: entityIds.map(String),
        tenantId,
        organizationIds: resolveCfDefIndexOrgCandidates(ctx.organizationIds, ctx.selectedOrganizationId ?? null),
      })
      let definitionIndex: CustomFieldDefinitionIndex
      if (reusable && precomputedDefinitions) {
        definitionIndex = precomputedDefinitions.index
        cfProfiler.mark('definitions_reused', { definitionCount: definitionIndex.size })
      } else {
        let cfDefCache: CacheStrategy | null = null
        try {
          cfDefCache = ctx.container.resolve('cache') as CacheStrategy
        } catch {}
        definitionIndex = await loadCustomFieldDefinitionIndex({
          em,
          entityIds,
          tenantId,
          organizationIds,
          cache: cfDefCache ?? null,
          requestScope: ctx,
        })
        cfProfiler.mark('definitions_loaded', { definitionCount: definitionIndex.size })
      }
      const singleScopeOrganizationId =
        ctx.selectedOrganizationId ??
        (Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 1
          ? ctx.organizationIds[0]
          : null)
      const decoratedItems = items.map((raw, index) => {
        if (!raw || typeof raw !== 'object') return raw
        const item = raw as Record<string, unknown>
        const context = listCustomFieldDecorator.resolveContext
          ? listCustomFieldDecorator.resolveContext(raw, ctx) ?? {}
          : {}
        const capturedScope = recordScopes?.[index] ?? null
        const organizationId =
          context.organizationId ??
          inferFieldValue(item, ['organization_id', 'organizationId']) ??
          (capturedScope?.hasOrganizationId
            ? capturedScope.organizationId
            : singleScopeOrganizationId) ??
          null
        const tenantId =
          context.tenantId ??
          inferFieldValue(item, ['tenant_id', 'tenantId']) ??
          capturedScope?.tenantId ??
          ctx.auth?.tenantId ??
          null
        const decorated = decorateRecordWithCustomFields(item, definitionIndex, {
          organizationId: organizationId ?? null,
          tenantId: tenantId ?? null,
        })
        const normalized = applyCustomFieldsNormalization(item, decorated, {
          stripPrefixedKeys: listCustomFieldDecorator.stripPrefixedKeys === true,
        })
        stripCustomFieldKeysInvisibleToRecord(
          normalized,
          definitionIndex,
          organizationId ?? null,
          tenantId ?? null,
        )
        return normalized
      })
      cfProfiler.mark('decorate_complete', { itemCount: decoratedItems.length })
      endProfile({
        entityIds: entityIds.length,
        itemCount: decoratedItems.length,
      })
      return decoratedItems
    } catch (err) {
      logger.warn('Failed to decorate custom fields', { err })
      endProfile({
        result: 'error',
        entityIds: entityIds.length,
        itemCount: items.length,
      })
      return items
    }
  }

  // Interceptors and enrichers share one feature lookup per organization per request.
  const userFeaturesPromiseCache = new WeakMap<CrudCtx, Map<string | null, Promise<string[] | undefined>>>()

  function resolveRbacService(ctx: CrudCtx): RbacServiceLike | undefined {
    try {
      const rbac = ctx.container.resolve<RbacServiceLike>('rbacService')
      if (typeof rbac?.getGrantedFeatures === 'function') return rbac
    } catch {
      return undefined
    }
  }

  function resolveUserFeaturesOnce(
    ctx: CrudCtx,
    organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  ): Promise<string[] | undefined> {
    const { auth } = ctx
    if (!auth) return Promise.resolve(undefined)
    const byOrganization = userFeaturesPromiseCache.get(ctx) ?? new Map()
    const cached = byOrganization.get(organizationId)
    if (cached) return cached
    const promise = (async () => {
      try {
        return await resolveRbacService(ctx)?.getGrantedFeatures(auth.sub, {
          tenantId: auth.tenantId,
          organizationId,
        })
      } catch {
        // rbacService not available — enrichers without feature requirements still run
      }
      return undefined
    })()
    byOrganization.set(organizationId, promise)
    userFeaturesPromiseCache.set(ctx, byOrganization)
    return promise
  }

  /**
   * Scope handed to response enrichers and API interceptors. Their context types keep
   * `organizationId: string` / `tenantId: string`, so a caller without one (an API key
   * created for all organizations) gets the documented `''` sentinel and never a
   * fallback organization the request did not select (#10188).
   */
  function resolveExtensionContextScope(
    ctx: CrudCtx,
    auth: NonNullable<CrudCtx['auth']>,
  ): { organizationId: string; tenantId: string } {
    return {
      organizationId: ctx.selectedOrganizationId ?? auth.orgId ?? '',
      tenantId: auth.tenantId ?? '',
    }
  }

  /**
   * Build enricher context from CRUD context and resolve user features for ACL gating.
   * Returns null if enrichers are not configured or auth is missing.
   */
  async function buildEnricherContext(
    ctx: CrudCtx,
    organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  ): Promise<EnricherContext | null> {
    if (!opts.enrichers?.entityId) return null
    if (!ctx.auth) return null

    const userFeatures = await resolveUserFeaturesOnce(ctx, organizationId)

    return {
      ...resolveExtensionContextScope(ctx, ctx.auth),
      organizationId: organizationId ?? '',
      userId: ctx.auth.sub,
      em: ctx.container.resolve('em') as EntityManager,
      container: ctx.container,
      userFeatures,
    }
  }

  async function resolveUserFeatures(ctx: CrudCtx): Promise<string[] | undefined> {
    return resolveUserFeaturesOnce(ctx)
  }

  function buildListEnricherRecordScope(ctx: CrudCtx) {
    const { idField, orgField, tenantField } = ormCfg
    if (!opts.enrichers?.entityId || !orgField || !tenantField || opts.list?.omitAutomaticTenantOrgScope) return null
    const em = ctx.container.resolve<EntityManager>('em')
    const metadataName = typeof ormCfg.entity === 'string' ? ormCfg.entity : entityName
    const properties = metadataName ? em?.getMetadata?.()?.find?.(metadataName)?.properties : undefined
    const key = (field: string) => {
      if (!properties) return { property: field, column: field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`) }
      const property = properties[field] ?? Object.values(properties).find((entry) => entry.fieldNames?.includes(field))
      return property?.fieldNames?.[0] ? { property: property.name, column: property.fieldNames[0] } : null
    }
    const id = key(idField)
    const organization = key(orgField)
    const tenant = key(tenantField)
    if (!id || !organization || !tenant) return null
    return createEnricherRecordScope({
      id,
      organization,
      tenant,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationIds: ctx.organizationIds,
      allOrganizations: ctx.organizationIds === null
        && ctx.organizationScope?.allowedIds === null
        && ctx.organizationScope.filterIds === null
        && ctx.selectedOrganizationId === null
        && Boolean(resolveRbacService(ctx)),
    })
  }

  const NO_ENRICHER_CACHE_PLAN: ListCacheEnricherPlan = { signature: '', skipEnrichersOnCacheHit: false }

  /**
   * Resolve whether this request's CRUD list cache may embed enricher output and
   * the cache-key signature to partition by. Returns the no-op plan when no
   * enrichers are configured or active — keeping the cache key identical to the
   * pre-enricher shape and forcing enrichers (if any) to run on every request.
   */
  async function resolveListCachePlan(ctx: CrudCtx, recordScoped: boolean): Promise<ListCacheEnricherPlan> {
    if (!opts.enrichers?.entityId) return NO_ENRICHER_CACHE_PLAN
    // A multi-org list has a different entitlement cohort per record organization.
    const organizationIds = ctx.organizationIds
    if (recordScoped && organizationIds?.length !== 1) return NO_ENRICHER_CACHE_PLAN
    const enricherCtx = await buildEnricherContext(ctx, recordScoped ? organizationIds?.[0] : undefined)
    if (!enricherCtx) return NO_ENRICHER_CACHE_PLAN
    return resolveListCacheEnricherPlan(opts.enrichers.entityId, enricherCtx)
  }

  const interceptorContextCache = new WeakMap<object, ReturnType<typeof buildInterceptorContextInner>>()

  async function buildInterceptorContextInner(ctx: CrudCtx) {
    if (!ctx.auth) return null
    return {
      userId: ctx.auth.sub,
      ...resolveExtensionContextScope(ctx, ctx.auth),
      em: ctx.container.resolve('em') as EntityManager,
      container: ctx.container,
      userFeatures: await resolveUserFeatures(ctx),
    }
  }

  function buildInterceptorContext(ctx: CrudCtx) {
    const cached = interceptorContextCache.get(ctx)
    if (cached) return cached
    const promise = buildInterceptorContextInner(ctx)
    interceptorContextCache.set(ctx, promise)
    return promise
  }

  async function applyInterceptorsBefore(args: {
    ctx: CrudCtx
    request: Request
    method: ApiInterceptorMethod
    body?: Record<string, unknown>
    query?: Record<string, unknown>
  }): Promise<{ errorResponse: Response | null; requestPayload: InterceptorRequest; metadataByInterceptor: Record<string, Record<string, unknown> | undefined>; accessTerms?: RowAccessTerm[] }> {
    const interceptorContext = await buildInterceptorContext(args.ctx)
    const requestPayload: InterceptorRequest = {
      method: args.method,
      url: args.request.url,
      body: cleanInterceptorObject(args.body),
      query: cleanInterceptorObject(args.query),
      headers: toInterceptorHeaders(args.request.headers),
    }
    if (!interceptorContext) {
      return { errorResponse: null, requestPayload, metadataByInterceptor: {} }
    }
    const routePath = resolveApiInterceptorRoutePath(args.request)
    if (routePath === null) {
      return {
        errorResponse: json({ error: 'Bad request' }, { status: 400 }),
        requestPayload,
        metadataByInterceptor: {},
      }
    }
    const contextWithHeaders = {
      ...interceptorContext,
      extensionHeaders: parseExtensionHeaders(requestPayload.headers),
    }
    const result = await runApiInterceptorsBefore({
      routePath,
      method: args.method,
      request: requestPayload,
      context: contextWithHeaders,
    })
    if (!result.ok) {
      return { errorResponse: json(result.body, { status: result.statusCode }), requestPayload, metadataByInterceptor: {} }
    }
    return {
      errorResponse: null,
      requestPayload: result.request,
      metadataByInterceptor: result.metadataByInterceptor,
      accessTerms: result.accessTerms,
    }
  }

  async function applyInterceptorsAfter(args: {
    ctx: CrudCtx
    request: Request
    method: ApiInterceptorMethod
    requestPayload: InterceptorRequest
    metadataByInterceptor: Record<string, Record<string, unknown> | undefined>
    statusCode: number
    body: Record<string, unknown>
    headers?: Record<string, string>
  }): Promise<{ ok: boolean; statusCode: number; body: Record<string, unknown>; headers: Record<string, string> } | null> {
    const interceptorContext = await buildInterceptorContext(args.ctx)
    if (!interceptorContext) return { ok: true, statusCode: args.statusCode, body: args.body, headers: args.headers ?? {} }
    const routePath = resolveApiInterceptorRoutePath(args.request)
    if (routePath === null) {
      return { ok: false, statusCode: 400, body: { error: 'Bad request' }, headers: {} }
    }
    const result = await runApiInterceptorsAfter({
      routePath,
      method: args.method,
      request: args.requestPayload,
      response: {
        statusCode: args.statusCode,
        body: args.body,
        headers: args.headers ?? {},
      } satisfies InterceptorResponse,
      context: interceptorContext,
      metadataByInterceptor: args.metadataByInterceptor,
    })
    return result
  }

  /**
   * Apply response enrichers to list payload items.
   * Mutates payload.items and adds payload._meta.
   * No-op if enrichers are not configured.
   */
  async function enrichListPayload(
    payload: { items: Record<string, unknown>[]; _meta?: Record<string, unknown> },
    ctx: CrudCtx,
    profiler: Profiler,
    recordScope: ReturnType<typeof createEnricherRecordScope> | null,
  ): Promise<void> {
    if (!opts.enrichers?.entityId) return
    const { entityId } = opts.enrichers
    profiler.mark('enrichers_start')
    const result = recordScope
      ? await applyOrganizationScopedEnrichers(payload.items, entityId, recordScope, (orgId) => buildEnricherContext(ctx, orgId || null))
      : await buildEnricherContext(ctx).then((context) => context && applyResponseEnrichers(payload.items, entityId, context))
    if (!result) return
    payload.items = result.items
    if (result._meta.enrichedBy.length > 0 || result._meta.enricherErrors?.length) {
      payload._meta = { ...(payload._meta || {}), ...result._meta }
    }
    profiler.mark('enrichers_complete', { enricherCount: result._meta.enrichedBy.length })
  }

  /**
   * Apply response enrichers to a single record.
   * Returns the enriched record with _meta merged.
   */
  async function enrichSingleRecord<T extends Record<string, unknown>>(
    record: T,
    ctx: CrudCtx,
    recordScope?: ReturnType<typeof createEnricherRecordScope> | null,
  ): Promise<T> {
    if (!opts.enrichers?.entityId) return record
    const organizationId = recordScope?.organizationFor(record)
    if (recordScope && organizationId === undefined) return record
    const enricherCtx = await buildEnricherContext(ctx, organizationId === '' ? null : organizationId)
    if (!enricherCtx) return record
    const result = await applyResponseEnricherToRecord(record, opts.enrichers.entityId, enricherCtx)
    if (result._meta.enrichedBy.length > 0 || result._meta.enricherErrors?.length) {
      return { ...result.record, _meta: result._meta }
    }
    return result.record
  }

  async function ensureAuth(request?: Request | null) {
    const auth = request ? await getAuthFromRequest(request) : await getAuthFromCookies()
    if (!auth) return null
    if (auth.tenantId && !isUuid(auth.tenantId)) return null
    return auth
  }

  function collectExplicitScopeValues(
    payload: unknown,
    primaryField: string | null | undefined,
    camelKey: string,
    snakeKey: string,
  ): string[] {
    if (!isRecord(payload)) return []
    const values = new Set<string>()
    const inspect = (target: Record<string, unknown>) => {
      const primary = primaryField ? target[primaryField] : undefined
      for (const candidate of [primary, target[camelKey], target[snakeKey]]) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          values.add(candidate.trim())
        }
      }
    }
    inspect(payload)
    if (isRecord(payload.body)) {
      inspect(payload.body)
    }
    return Array.from(values)
  }

  function explicitlyNullsScopeField(
    payload: unknown,
    primaryField: string | null | undefined,
    camelKey: string,
    snakeKey: string,
  ): boolean {
    if (!isRecord(payload)) return false
    const inspect = (target: Record<string, unknown>) => {
      const primary = primaryField ? target[primaryField] : undefined
      return primary === null || target[camelKey] === null || target[snakeKey] === null
    }
    return inspect(payload) || (isRecord(payload.body) && inspect(payload.body))
  }

  function collectExplicitOrganizationIds(payload: unknown): string[] {
    return collectExplicitScopeValues(payload, ormCfg.orgField, 'organizationId', 'organization_id')
  }

  function collectExplicitTenantIds(payload: unknown): string[] {
    return collectExplicitScopeValues(payload, ormCfg.tenantField, 'tenantId', 'tenant_id')
  }

  function bodyNamesOrganization(body: unknown): boolean {
    return collectExplicitOrganizationIds(body).length > 0
  }

  async function ensureRequestedCreateOrganizationBelongsToTenant(
    ctx: CrudCtx,
    body: unknown,
    interceptedBody: unknown,
    input: unknown,
    previouslyValidated?: Set<string> | null,
  ): Promise<Set<string> | null> {
    if (!ormCfg.orgField || !ctx.auth) return previouslyValidated ?? null
    const isSuperAdmin = ctx.auth.isSuperAdmin === true
    const scope = ctx.organizationScope

    const inputTenantIds = collectExplicitTenantIds(input)
    const explicitTenantIds = inputTenantIds.length > 0
      || explicitlyNullsScopeField(input, ormCfg.tenantField, 'tenantId', 'tenant_id')
      ? inputTenantIds
      : Array.from(new Set([
          ...collectExplicitTenantIds(interceptedBody),
          ...collectExplicitTenantIds(body),
        ]))
    const actorTenantId = scope?.tenantId ?? ctx.auth.tenantId ?? null
    let targetTenantId: string | null
    if (!isSuperAdmin) {
      if (explicitTenantIds.length > 0 && (!actorTenantId || explicitTenantIds.some((id) => id !== actorTenantId))) {
        throw forbidden()
      }
      targetTenantId = actorTenantId
    } else {
      if (explicitTenantIds.length > 1) throw forbidden()
      targetTenantId = explicitTenantIds[0] ?? actorTenantId
    }

    const inputOrganizationIds = collectExplicitOrganizationIds(input)
    const explicitNullOrganization = explicitlyNullsScopeField(input, ormCfg.orgField, 'organizationId', 'organization_id')
    const candidateOrganizationIds = inputOrganizationIds.length > 0 || explicitNullOrganization
      ? inputOrganizationIds
      : Array.from(new Set([
          ...collectExplicitOrganizationIds(interceptedBody),
          ...collectExplicitOrganizationIds(body),
        ]))

    if (candidateOrganizationIds.length === 0) {
      if (
        isSuperAdmin
        && explicitTenantIds.length === 1
        && explicitTenantIds[0] !== scope?.tenantId
        && !explicitNullOrganization
      ) {
        const implicitOrgId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
        if (implicitOrgId) {
          if (!targetTenantId) throw forbidden()
          const validated = new Set<string>(previouslyValidated ?? [])
          const pairKey = `${targetTenantId}|${implicitOrgId}`
          if (!validated.has(pairKey)) {
            const em = ctx.container.resolve('em') as EntityManager
            await ensureOrganizationBelongsToTenant(em, {
              tenantId: targetTenantId,
              organizationId: implicitOrgId,
            })
            validated.add(pairKey)
          }
          return validated
        }
      }
      return previouslyValidated ?? null
    }

    if (!targetTenantId) throw forbidden()

    if (!isUnrestrictedOrganizationScope({ isSuperAdmin, allowedOrganizationIds: scope?.allowedIds })) {
      for (const targetOrganizationId of candidateOrganizationIds) {
        ensureOrganizationScope(ctx, targetOrganizationId)
      }
      return previouslyValidated ?? null
    }

    const validated = new Set<string>(previouslyValidated ?? [])
    let resolvedEm: EntityManager | null = null
    for (const targetOrganizationId of candidateOrganizationIds) {
      const pairKey = `${targetTenantId}|${targetOrganizationId}`
      if (validated.has(pairKey)) continue
      const matchesVerifiedSelection =
        Boolean(scope?.selectedId)
        && targetOrganizationId === scope?.selectedId
        && targetTenantId === scope?.tenantId
      if (matchesVerifiedSelection) {
        validated.add(pairKey)
        continue
      }
      resolvedEm ??= ctx.container.resolve('em') as EntityManager
      await ensureOrganizationBelongsToTenant(resolvedEm, {
        tenantId: targetTenantId,
        organizationId: targetOrganizationId,
      })
      validated.add(pairKey)
    }
    return validated
  }

  async function withHomeOrganization(
    ctx: CrudCtx,
    rawAuth: AuthContext,
    request: Request,
    body: unknown,
    effectiveBody: unknown,
  ): Promise<CrudCtx> {
    const scope = ctx.organizationScope
    if (!ormCfg.orgField || !rawAuth || !scope) return ctx
    if (scope.selectedId || scope.filterIds !== null || scope.allowedIds !== null || scope.selectionRejected) return ctx
    if (parseSelectedOrganizationCookie(request.headers.get('cookie'))) return ctx
    const actorTenantId = rawAuth.actorTenantId === undefined ? rawAuth.tenantId : rawAuth.actorTenantId
    if (typeof actorTenantId !== 'string' || !actorTenantId || actorTenantId !== scope.tenantId) return ctx
    const homeOrganizationId = resolveActiveOrganizationId(rawAuth)
    if (!homeOrganizationId || bodyNamesOrganization(body) || bodyNamesOrganization(effectiveBody)) return ctx
    const homeScope = await resolveOrganizationScopeForRequest({
      container: ctx.container,
      auth: rawAuth,
      request,
      selectedId: homeOrganizationId,
    })
    if (homeScope.selectedId !== homeOrganizationId || homeScope.selectionRejected) return ctx
    return buildCrudContext(ctx.container, rawAuth, homeScope, request)
  }

  function buildCrudContext(
    container: CrudCtx['container'],
    rawAuth: AuthContext,
    scope: OrganizationScope | null,
    request: Request,
  ): CrudCtx {
    let organizationIds: string[] | null = null
    const scopedTenantId = scope?.tenantId ?? rawAuth?.tenantId ?? null
    const scopedOrgId = scope ? (scope.selectedId ?? null) : (rawAuth?.orgId ?? null)
    const scopedAuth = rawAuth
      ? {
          ...rawAuth,
          tenantId: scopedTenantId ?? null,
          orgId: scopedOrgId ?? null,
        }
      : null
    const fallbackOrgId = scope ? scopedOrgId : (rawAuth?.orgId ?? null)
    const hasExplicitEmptyScope = Boolean(scope && (
      (Array.isArray(scope.filterIds) && scope.filterIds.length === 0)
      || (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    ))
    const rawScopeIds = scope?.filterIds
    const scopedIds = Array.isArray(rawScopeIds) ? rawScopeIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : null
    if (hasExplicitEmptyScope) {
      organizationIds = []
    } else if (!scope) {
      organizationIds = fallbackOrgId ? [fallbackOrgId] : null
    } else if (scopedIds === null) {
      organizationIds = scope.allowedIds === null ? null : (fallbackOrgId ? [fallbackOrgId] : null)
    } else if (scopedIds.length > 0) {
      organizationIds = Array.from(new Set(scopedIds))
    } else if (fallbackOrgId) {
      const allowedIds = Array.isArray(scope?.allowedIds) ? scope.allowedIds : null
      let canUseFallback = false
      if (allowedIds === null) {
        canUseFallback = true
      } else if (allowedIds.includes(fallbackOrgId)) {
        canUseFallback = true
      }
      if (canUseFallback) {
        organizationIds = [fallbackOrgId]
      } else {
        organizationIds = []
      }
    } else {
      organizationIds = []
    }
    return { container, auth: scopedAuth, organizationScope: scope, selectedOrganizationId: scopedOrgId, organizationIds, request }
  }

  async function resolveCrudContext(request: Request) {
    const container = await createRequestContainer()
    const rawAuth = await ensureAuth(request)
    const scope = rawAuth
      ? await resolveOrganizationScopeForRequest({ container, auth: rawAuth, request })
      : null
    return { rawAuth, ctx: buildCrudContext(container, rawAuth, scope, request) }
  }

  async function withCtx(request: Request): Promise<CrudCtx> {
    return (await resolveCrudContext(request)).ctx
  }

  async function rejectEmptyWriteScope(ctx: CrudCtx, action: 'create' | 'update' | 'delete'): Promise<Response | null> {
    if (!ormCfg.orgField || ctx.organizationIds?.length !== 0) return null
    logForbidden({
      resourceKind,
      action,
      reason: 'organization_scope_empty',
      userId: ctx.auth?.sub ?? null,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationIds: ctx.organizationIds,
    })
    const { translate } = await resolveTranslations()
    return json(
      { error: translate('api.errors.forbidden', 'Forbidden'), code: 'organization_scope_empty' },
      { status: 403 },
    )
  }

  async function organizationRequired(): Promise<Response> {
    const { translate } = await resolveTranslations()
    return json(
      { error: translate('api.errors.organizationRequired', 'Organization context is required'), code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE },
      { status: 400 },
    )
  }

  // The caller explicitly selected an organization (selected-org cookie) that no
  // longer resolves to a real, accessible org — e.g. a stale cookie after a DB
  // reset, or after the caller lost access to that org. Rather than silently
  // acting against a fallback org the caller did not select (writes) or showing
  // a different org's data than the one selected (reads), fail loud on every
  // org-scoped record operation so the client re-selects. Recovery surfaces
  // (org switcher, nav, profile) are custom routes, not this factory, so they
  // keep working. Returns a 422 Response when rejected, otherwise null.
  async function rejectInvalidOrgSelection(ctx: CrudCtx, action: 'list' | 'create' | 'update' | 'delete'): Promise<Response | null> {
    if (!ormCfg.orgField) return null
    if (!(ctx.organizationScope as OrganizationScope | null | undefined)?.selectionRejected) return null
    logForbidden({
      resourceKind,
      action,
      reason: 'organization_selection_invalid',
      userId: ctx.auth?.sub ?? null,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationIds: ctx.organizationIds,
    })
    // Self-heal reads: expire the stale selected-org cookie so the caller's next
    // request falls back to their home org and the session recovers on its own
    // (important for single-org users, who have no org switcher to re-select
    // from). Writes intentionally do NOT clear it — a mutation must go through an
    // explicit, valid re-selection, never silently target a fallback org.
    const headers: Record<string, string> = action === 'list'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : {}
    const { translate } = await resolveTranslations()
    return json(
      {
        error: translate('api.errors.organizationSelectionInvalid', 'Your selected organization is no longer available. Please re-select an organization and try again.'),
        code: 'organization_selection_invalid',
      },
      { status: 422, headers },
    )
  }

  const readReplicaModule = resolveCrudRouteModuleId(opts)

  function GET(request: Request) {
    return handleGet(request)
  }

  async function handleGet(request: Request) {
    const profiler = createCrudProfiler(resourceKind, 'list')
    const requestMeta: Record<string, unknown> = { method: request.method }
    try {
      const urlObj = new URL(request.url)
      requestMeta.path = urlObj.pathname
      requestMeta.url = request.url
      if (urlObj.search) requestMeta.query = urlObj.search
    } catch {
      requestMeta.url = request.url
    }
    profiler.mark('request_received', requestMeta)
    let profileClosed = false
    const finishProfile = (extra?: Record<string, unknown>) => {
      if (!profiler.enabled || profileClosed) return
      profileClosed = true
      const meta = extra ? { ...requestMeta, ...extra } : { ...requestMeta }
      profiler.end(meta)
    }
    try {
      // Resolve request container, auth, and org scope BEFORE entering `withReadReplica`:
      // auth/ACL/org-scope lookups must stay on the primary, and DI container setup must
      // not pin the request's read-replica frame to the primary before list reads run.
      profiler.mark('resolve_context')
      const ctx = await withCtx(request)
      profiler.mark('context_ready')
      return await withReadReplica(async () => {
      if (!ctx.auth) {
        finishProfile({ reason: 'unauthorized' })
        return json({ error: 'Unauthorized' }, { status: 401 })
      }
      const listSelectionRejected = await rejectInvalidOrgSelection(ctx, 'list')
      if (listSelectionRejected) {
        finishProfile({ reason: 'organization_selection_invalid' })
        return listSelectionRejected
      }
      if (!opts.list) {
        finishProfile({ reason: 'list_not_configured' })
        return json({ error: 'Not implemented' }, { status: 501 })
      }
      const url = new URL(request.url)
      const rawQueryParams = buildQueryParams(url.searchParams)
      profiler.mark('query_parsed')
      let validated = opts.list.schema.parse(rawQueryParams)
      profiler.mark('query_validated')

      if (ormCfg.orgField && Array.isArray(ctx.organizationIds) && ctx.organizationIds.length === 0) {
        profiler.mark('scope_blocked')
        logForbidden({
          resourceKind,
          action: 'list',
          reason: 'organization_scope_empty',
          userId: ctx.auth?.sub ?? null,
          tenantId: ctx.auth?.tenantId ?? null,
          organizationIds: ctx.organizationIds,
        })
        const page = Number((validated as Record<string, unknown>).page ?? 1) || 1
        const pageSize = Math.min(
          Math.max(Number((validated as Record<string, unknown>).pageSize ?? 50) || 50, 1),
          100,
        )
        finishProfile({ result: 'scope_blocked', itemCount: 0, total: 0 })
        return json({ items: [], total: 0, page, pageSize, totalPages: 0 })
      }

      // Interceptors receive shallow copies, so one that edits a nested value in
      // place (an array from a repeated parameter) would also change `validated`.
      // Hand them an isolated copy and detect rewrites against a snapshot taken
      // before they run.
      const queryBeforeInterceptors = JSON.stringify(cleanInterceptorObject(validated as Record<string, unknown>))
      const beforeInterceptors = await runOnPrimary(() => applyInterceptorsBefore({
        ctx,
        request,
        method: 'GET',
        query: cloneInterceptorQuery(validated as Record<string, unknown>),
      }))
      if (beforeInterceptors.errorResponse) {
        finishProfile({ result: 'interceptor_before_blocked' })
        return beforeInterceptors.errorResponse
      }
      const interceptorRequest = beforeInterceptors.requestPayload
      const interceptorMetadata = beforeInterceptors.metadataByInterceptor
      const contributedAccessTerms = beforeInterceptors.accessTerms?.length ? beforeInterceptors.accessTerms : undefined
      const interceptorRewroteQuery = interceptorRequest.query !== undefined
        && JSON.stringify(interceptorRequest.query) !== queryBeforeInterceptors
      // `interceptorRequest.query` carries the already-parsed query even when no
      // interceptor ran. Parsing that output again fails for schemas whose
      // transforms change the value type (e.g. 'true' -> true), so re-validate
      // only a query an interceptor actually rewrote.
      if (interceptorRewroteQuery && interceptorRequest.query) {
        validated = opts.list.schema.parse(interceptorRequest.query)
      }
      const queryParams = {
        ...rawQueryParams,
        ...(interceptorRequest.query ?? {}),
      } as Record<string, unknown>
      const withDeleted = opts.list.allowWithDeleted === true
        && typeof queryParams.withDeleted === 'string'
        && parseBooleanToken(queryParams.withDeleted) === true
      const parsedIds = parseIdsParam(queryParams.ids)
      const idsParamProvided = isIdsParamProvided(queryParams.ids)

      if (opts.hooks?.beforeList) {
        await runOnPrimary(async () => {
          await opts.hooks!.beforeList!(validated as any, ctx)
        })
      }
      profiler.mark('before_list_hook')

      const availableFormats = resolveAvailableExportFormats(opts.list)
      const requestedExport = normalizeExportFormat((queryParams as any).format)
      const exportRequested = requestedExport != null && availableFormats.includes(requestedExport)
      const requestedPage = Number((queryParams as any).page ?? 1) || 1
      const requestedPageSize = Math.min(Math.max(Number((queryParams as any).pageSize ?? 50) || 50, 1), 100)
      const exportPageSize = exportRequested ? resolveExportBatchSize(opts.list, requestedPageSize) : requestedPageSize
      const exportScopeParam = (queryParams as any).exportScope ?? (queryParams as any).export_scope
      const exportScope = typeof exportScopeParam === 'string' ? exportScopeParam.toLowerCase() : null
      const exportFullRequested = exportRequested && (exportScope === 'full' || parseBooleanToken((queryParams as any).full) === true)
      const exportResourceKind = opts.list.entityId
        ? String(opts.list.entityId)
        : opts.indexer?.entityType
          ? String(opts.indexer.entityType)
          : resourceKind
      const exportFiltered = hasCrudExportFilters({
        rawQueryParams,
        exportFullRequested,
        interceptorRewroteQuery,
        interceptorQuery: interceptorRequest.query ?? null,
        idsParamProvided,
      })
      profiler.mark('export_configured', { exportRequested, exportFullRequested })
      const listRowAccess = withContributedAccessTerms(
        await runOnPrimary(() => resolveListRowAccess(request, ctx)),
        contributedAccessTerms,
      )
      const listFieldHook = getRecordAccess(ctx.container).fieldHook
      const projectFieldAccess = buildFieldProjector(listFieldHook, listRowAccess)
      const projectItems = async <TItem,>(items: TItem[]): Promise<TItem[]> => (
        projectFieldAccess ? projectFieldAccess(items) : items
      )
      const projectPayloadItems = async (payload: { items?: unknown }) => {
        if (projectFieldAccess && Array.isArray(payload.items)) payload.items = await projectFieldAccess(payload.items)
      }

      const resolvedListFields = typeof opts.list.fields === 'function'
        ? opts.list.fields(validated as TList, ctx)
        : opts.list.fields
      const explicitFilterFields = typeof opts.list.advancedFilterFields === 'function'
        ? opts.list.advancedFilterFields(validated as TList, ctx)
        : opts.list.advancedFilterFields
      const requestedSortField = resolveSortParams(queryParams, opts.list.defaultSort).sortField
      const sortFieldMap = opts.list.sortFieldMap
      const mappedSort = sortFieldMap && Object.hasOwn(sortFieldMap, requestedSortField)
        ? sortFieldMap[requestedSortField]
        : requestedSortField
      const mappedSortField = typeof mappedSort === 'string' ? mappedSort : mappedSort?.field
      const hasCustomQueryField = (typeof mappedSortField === 'string' && /^cf[:_]/i.test(mappedSortField))
        || Object.entries(queryParams).some(([key, value]) => (
          /^cf[:_]/i.test(key) || (
            typeof value === 'string' && isAdvancedFilterFieldParameter(key) && /^cf[:_]/i.test(value.trim())
          )
        ))
      const usesDefaultOrmProjection = resolvedListFields === undefined
        && !opts.list.transformItem && !opts.hooks?.afterList
      const hasAdvancedFilter = Object.keys(validated as Record<string, unknown>).some((key) => key.startsWith('filter['))
      const emForFieldPolicy = hasCustomQueryField || (usesDefaultOrmProjection && hasAdvancedFilter)
        ? tryResolve<EntityManager>(ctx.container, 'em')
        : undefined
      const metadataName = typeof ormCfg.entity === 'string' ? ormCfg.entity : entityName
      const entityProperties = metadataName ? emForFieldPolicy?.getMetadata?.()?.find?.(metadataName)?.properties : undefined
      const propertyEntries = Object.entries(entityProperties ?? {})
      const nativeFields = propertyEntries.flatMap(([name, property]) => [name, ...(property.fieldNames ?? [])])
      const defaultOrmFields = usesDefaultOrmProjection
        ? propertyEntries
          .filter(([, property]) => !property.hidden && property.persist !== false && property.kind === 'scalar')
          .flatMap(([name, property]) => [name, ...(property.fieldNames ?? [])])
        : []
      let registeredCustomFields: Readonly<Record<string, readonly string[]>> | undefined
      const includeCustomFields = !isAddressCustomFieldHost(opts.list.entityId)
      if (hasCustomQueryField && opts.list.entityId && includeCustomFields) {
        registeredCustomFields = {}
        if (emForFieldPolicy && propertyEntries.length > 0 && ctx.auth.tenantId) {
          const entityIds = new Set([opts.list.entityId as EntityId, ...(opts.list.customFieldSources ?? []).map((source) => source.entityId)])
          const organizationIds = resolveCfDefIndexOrgCandidates(ctx.organizationIds, ctx.selectedOrganizationId)
          const relevantDefinitions = await Promise.all([...entityIds].map(async (entityId) => {
            const definitions = await loadCustomFieldDefinitionIndex({
              em: emForFieldPolicy,
              entityIds: entityId,
              tenantId: ctx.auth?.tenantId,
              organizationIds,
              requestScope: ctx,
            })
            return [entityId, [...new Set([...definitions.values()].flatMap((summaries) => summaries.map(({ key }) => key)))]] as const
          }))
          registeredCustomFields = Object.fromEntries(relevantDefinitions)
        }
      }
      const resolveAllowedQueryField = buildAdvancedFilterFieldResolver(resolvedListFields ?? defaultOrmFields, explicitFilterFields, {
        allowCustomFields: Boolean(opts.list.entityId),
        nativeFields,
        registeredCustomFields: registeredCustomFields ? Object.values(registeredCustomFields).flat() : undefined,
      })
      const isAllowedQueryField = (field: string) => resolveAllowedQueryField(field) !== undefined
      ctx.listFieldPolicy = { allows: isAllowedQueryField, registeredCustomFields }
      const validatedQuery = validated as Record<string, unknown>
      const hasDisallowedCustomQueryField = Object.keys(validatedQuery).some((key) =>
        key.startsWith('cf_') && !resolveLegacyCustomFieldFilter(key, isAllowedQueryField),
      )
      if ((!exportFullRequested || interceptorRewroteQuery)
        && (hasDisallowedCustomQueryField || hasDisallowedAdvancedFilterField(validatedQuery, isAllowedQueryField))) {
        const { translate } = await resolveTranslations()
        finishProfile({ result: 'filter_field_unavailable' })
        return json({
          error: translate('errors.invalid_input', 'Invalid input'),
          code: 'CRUD_FILTER_FIELD_UNAVAILABLE',
        }, { status: 400 })
      }

      for (const [key, value] of Object.entries(validatedQuery)) {
        if (typeof value !== 'string' || !isAdvancedFilterFieldParameter(key)) continue
        const field = resolveAllowedQueryField(value)
        if (field !== undefined) validatedQuery[key] = field
      }

      // A full export still owes the route's own visibility predicate (#7806, #9015):
      // `buildFilters` carries row-level scope (own records, membership, deny-all), so it
      // always runs. It sees an empty query so only its scope branches apply, not the
      // caller's UI filters — unless a before-interceptor rewrote the query, in which case
      // that rewrite may itself be the scope and the validated query is kept.
      const resolveFullExportBaseFilters = async () => {
        if (!opts.list?.buildFilters) return {} as Where<Record<string, unknown>>
        if (interceptorRewroteQuery) return opts.list.buildFilters(validated as TList, ctx)
        return opts.list.buildFilters({} as TList, ctx)
      }

      const singleDetail = !exportRequested && opts.enrichers?.detailRequest?.(validated) === true
      const enricherRecordScope = exportRequested ? null : buildListEnricherRecordScope(ctx)
      const cacheCandidate =
        isCrudCacheEnabled() && !exportRequested && !singleDetail && !opts.list?.disableListCache
        && !opts.list?.disableListCacheForQuery?.(validated as TList, ctx)
      const routeCacheScope = cacheCandidate && opts.list.cacheScope
        ? await opts.list.cacheScope(validated as TList, ctx)
        : undefined
      const cacheEnabled = cacheCandidate && routeCacheScope !== null
      const cacheTimerStart = cacheEnabled && isCrudCacheDebugEnabled()
        ? process.hrtime.bigint()
        : null
      const cache = cacheEnabled ? resolveCrudCache(ctx.container) : null
      const enricherCachePlan = cacheEnabled ? await resolveListCachePlan(ctx, Boolean(enricherRecordScope)) : NO_ENRICHER_CACHE_PLAN
      const cacheKey = cacheEnabled
        ? buildCrudCacheKey(resourceKind, request, ctx, {
          enricherSignature: enricherCachePlan.signature,
          recordScopedEnrichment: enricherRecordScope
            ? enricherRecordScope.allOrganizations ? 'all' : 'bounded'
            : undefined,
          allowWithDeleted: opts.list.allowWithDeleted === true,
          localizesEntities: Boolean(opts.list?.entityId),
          locale: opts.list?.entityId ? resolveOverlayLocale(request) : null,
          interceptorQuery: interceptorRewroteQuery ? interceptorRequest.query ?? null : null,
          routeScope: routeCacheScope ?? '',
          accessFingerprint: listRowAccess ? rowAccessCacheFingerprint(listRowAccess.decision) : '',
        })
        : null
      let cacheStatus: 'hit' | 'miss' = 'miss'
      let cachedValue: CrudCacheStoredValue | null = null

      if (cacheEnabled && cache && cacheKey) {
        const rawCached = await cache.get(cacheKey)
        if (rawCached !== null && rawCached !== undefined) {
          if (typeof rawCached === 'object' && 'payload' in (rawCached as any)) {
            cachedValue = rawCached as CrudCacheStoredValue
          } else {
            cachedValue = { payload: rawCached, generatedAt: Date.now() }
          }
        }
      }
      profiler.mark('cache_checked', { cached: cachedValue !== null })

      const tenantForScope = ctx.auth?.tenantId ?? null
      const maybeStoreCrudCache = async (payload: any) => {
        if (!cacheEnabled || !cache || !cacheKey) return
        if (hasRoutedReadsInScope()) return
        if (!payload || typeof payload !== 'object') return
        if (Array.isArray(payload)) return
        const items = Array.isArray((payload as any).items) ? (payload as any).items : []
        const tags = new Set<string>()
        const scopeOrgIds = ormCfg.orgField ? collectScopeOrganizationIds(ctx) : [null]
        const crudSegment = deriveCrudSegmentTag(resourceKind, request)
        for (const target of resourceTargets) {
          for (const tag of buildCollectionTags(target, tenantForScope, scopeOrgIds)) {
            tags.add(tag)
          }
        }
        const recordIds = extractRecordIds(items, ormCfg.idField!)
        for (const recordId of recordIds) {
          for (const target of resourceTargets) {
            tags.add(buildRecordTag(target, tenantForScope, recordId))
          }
        }
        if (opts.list?.entityId) {
          tags.add(buildTranslationOverlayTag(String(opts.list.entityId), tenantForScope))
        }
        if (crudSegment) {
          tags.add(`crud:segment:${crudSegment}`)
        }
        if (!tags.size) return
        try {
          const storedValue: CrudCacheStoredValue = { payload: safeClone(payload), generatedAt: Date.now() }
          if (enricherRecordScope) storedValue.enricherOrganizations = enricherRecordScope.snapshot(items)
          await cache.set(cacheKey, storedValue, { tags: Array.from(tags) })
          debugCrudCache('store', {
            resource: resourceKind,
            key: cacheKey,
            tags: Array.from(tags),
            itemCount: items.length,
          })
        } catch (err) {
          debugCrudCache('store', {
            resource: resourceKind,
            key: cacheKey,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      // Enrich the (miss-path) payload and store it in the CRUD cache, honoring
      // the request's enricher cache plan:
      // - skipEnrichersOnCacheHit: every active enricher is record-pure and safe
      //   to embed, so enrich first and cache the enriched payload (a later hit
      //   serves it without re-running enrichers — the #2222 optimization).
      // - otherwise: cache the PRE-enrichment payload, then enrich only the
      //   response. A later hit re-runs enrichers against fresh data, and no live
      //   enrichment is ever embedded in the shared cache entry (avoids stale
      //   cross-module output and cross-cohort ACL leaks).
      const enrichAndStorePayload = async (payload: any) => {
        if (singleDetail && Array.isArray(payload.items) && payload.items.length === 1) {
          payload.items = [await enrichSingleRecord(payload.items[0], ctx, enricherRecordScope)]
          return
        }
        if (enricherCachePlan.skipEnrichersOnCacheHit) {
          await enrichListPayload(payload, ctx, profiler, enricherRecordScope)
          await maybeStoreCrudCache(payload)
          return
        }
        await maybeStoreCrudCache(payload)
        await enrichListPayload(payload, ctx, profiler, enricherRecordScope)
      }

      const logCacheOutcome = (event: 'hit' | 'miss', itemCount: number) => {
        if (!cacheTimerStart) return
        const elapsedMs = Number(process.hrtime.bigint() - cacheTimerStart) / 1_000_000
        debugCrudCache(event, {
          resource: resourceKind,
          key: cacheKey,
          durationMs: Math.round(elapsedMs * 1000) / 1000,
          itemCount,
        })
      }

      const respondWithPayload = (payload: any, extraHeaders?: Record<string, string>) => {
        const headers: Record<string, string> = extraHeaders ? { ...extraHeaders } : {}
        if (singleDetail) {
          headers['cache-control'] = 'private, no-store'
          headers.vary = 'Cookie, Authorization'
        }
        const warning = payload && typeof payload === 'object' && payload.meta?.partialIndexWarning
        if (warning) {
          headers['x-om-partial-index'] = JSON.stringify({
            type: 'partial_index',
            entity: warning.entity,
            entityLabel: warning.entityLabel ?? warning.entity,
            baseCount: warning.baseCount ?? null,
            indexedCount: warning.indexedCount ?? null,
            scope: warning.scope ?? 'scoped',
          })
        }
        if (cacheEnabled) {
          headers['x-om-cache'] = cacheStatus
        }
        return json(payload, Object.keys(headers).length ? { headers } : undefined)
      }

      if (cachedValue) {
        cacheStatus = 'hit'
        profiler.mark('cache_hit', { generatedAt: cachedValue.generatedAt ?? null })
        const payload = safeClone(cachedValue.payload)
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray((payload as any).items)) {
          cacheStatus = 'miss'
          profiler.mark('cache_payload_invalid', {
            payloadType: Array.isArray(payload) ? 'array' : typeof payload,
          })
          try {
            if (cache && cacheKey && typeof cache.delete === 'function') {
              await cache.delete(cacheKey)
            }
          } catch {
            // ignore cache eviction failure
          }
          cachedValue = null
        }
      }

      if (cachedValue) {
        const cachedFieldEntityId = resolveFieldAccessEntityId()
        if (listFieldHook && listRowAccess?.subject && cachedFieldEntityId && fieldHookAppliesTo(listFieldHook, cachedFieldEntityId)) {
          const cachedBaseFilters = opts.list.buildFilters
            ? await opts.list.buildFilters(validated as any, ctx)
            : ({} as Where<any>)
          const cachedFilters = mergeIdFilter(
            mergeAdvancedFilters(cachedBaseFilters as Record<string, unknown>, validated as Record<string, unknown>) as Where<any>,
            parsedIds,
            { idsParamProvided },
          )
          const cachedSortSelector = (field: string): Pick<Sort, 'field' | 'fallbackFields'> => {
            const mapped = sortFieldMap && Object.hasOwn(sortFieldMap, field) ? sortFieldMap[field] : field
            return typeof mapped === 'string' ? { field: normalizeSortFieldSelector(mapped) } : mapped
          }
          const cachedRequestedSort = resolveSortParams(queryParams as Record<string, unknown>, opts.list.defaultSort)
          const cachedHasExplicitSort = [queryParams.sortField, queryParams.sort].some(
            (value) => typeof value === 'string' && value.trim().length > 0,
          )
          const cachedNormReq = normalizeSortFieldSelector(cachedRequestedSort.sortField)
          const cachedMapped = cachedSortSelector(cachedRequestedSort.sortField).field
          const cachedMapsToCf = /^cf[:_]/i.test(cachedMapped)
          const cachedIsMapped = sortFieldMap
            ? Object.hasOwn(sortFieldMap, cachedRequestedSort.sortField) && (!cachedMapsToCf || isAllowedQueryField(cachedMapped))
            : isAllowedQueryField(cachedNormReq)
          const cachedIsCustom = readCustomFilterField(cachedNormReq) !== null && isAllowedQueryField(cachedNormReq)
          const { sortField: cachedSortFieldRaw, sortDir: cachedSortDirRaw } =
            cachedHasExplicitSort && !cachedIsMapped && !cachedIsCustom
              ? resolveSortParams({}, opts.list.defaultSort)
              : cachedRequestedSort
          const cachedPrimarySort = !sortFieldMap && cachedHasExplicitSort && cachedIsMapped
            ? { field: resolveAllowedQueryField(cachedNormReq) ?? cachedNormReq }
            : cachedSortSelector(cachedSortFieldRaw)
          const cachedSort: Sort[] = [{ ...cachedPrimarySort, dir: cachedSortDirRaw }]
          if (opts.list.tiebreakSortField) {
            const cachedTiebreakSort = cachedSortSelector(opts.list.tiebreakSortField)
            if (cachedTiebreakSort.field !== cachedPrimarySort.field || cachedTiebreakSort.fallbackFields !== cachedPrimarySort.fallbackFields) {
              cachedSort.push({ ...cachedTiebreakSort, dir: SortDir.Asc })
            }
          }
          const cachedPreferredIdOrder = !cachedHasExplicitSort && !exportFullRequested
            ? readPreferredIdOrder(cachedBaseFilters)
            : undefined
          const cachedPreferredSearchOrder = !cachedHasExplicitSort && !exportFullRequested && !cachedPreferredIdOrder
            ? readPreferredSearchOrder(cachedBaseFilters)
            : undefined
          await listFieldHook.validateQuery(
            cachedFieldEntityId,
            listRowAccess.subject,
            collectQueryFieldUse({
              filters: cachedFilters as Where<Record<string, unknown>>,
              sort: cachedSort,
              ...(cachedPreferredSearchOrder ? { preferredSearchOrder: cachedPreferredSearchOrder } : {}),
            }),
          )
        }
        const payload = safeClone(cachedValue.payload)
        const items = Array.isArray((payload as any)?.items) ? (payload as any).items : []
        if (cachedValue.enricherOrganizations) enricherRecordScope?.associate(items, cachedValue.enricherOrganizations)
        profiler.mark('cache_payload_ready', { itemCount: items.length })
        await runOutsideReadRouting(() => logCrudAccess({
          container: ctx.container,
          auth: ctx.auth,
          request,
          items,
          idField: ormCfg.idField!,
          resourceKind,
          organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
          tenantId: ctx.auth?.tenantId ?? null,
          query: validated,
        }))
        await opts.hooks?.afterList?.(payload, { ...ctx, query: validated as any })
        const cacheAfterInterceptors = await applyInterceptorsAfter({
          ctx,
          request,
          method: 'GET',
          requestPayload: interceptorRequest,
          metadataByInterceptor: interceptorMetadata,
          statusCode: 200,
          body: payload as Record<string, unknown>,
        })
        if (!cacheAfterInterceptors) {
          finishProfile({ result: 'interceptor_after_empty', cacheStatus })
          return json({ error: 'Internal interceptor error' }, { status: 500 })
        }
        if (!cacheAfterInterceptors.ok) {
          finishProfile({ result: 'interceptor_after_failed', cacheStatus })
          return json(cacheAfterInterceptors.body, { status: cacheAfterInterceptors.statusCode, headers: cacheAfterInterceptors.headers })
        }
        Object.assign(payload, cacheAfterInterceptors.body)
        if (enricherCachePlan.skipEnrichersOnCacheHit) {
          // Every active enricher is record-pure: the cached payload already
          // embeds their output and the cache key is partitioned by the active
          // enricher signature, so the cached enrichment matches this caller's
          // entitlements exactly. Skipping it removes the per-hit enricher cost
          // (the ~15ms regression reported in #2222) while staying ACL-gated.
          profiler.mark('enrichers_skipped_cache_hit', { enricherSignature: enricherCachePlan.signature || null })
        } else {
          // Live-mode enrichers (or none): the cached payload is the
          // pre-enrichment base, so re-run enrichers against current data. This
          // keeps cross-module / time-dependent enrichment (catalog images,
          // pipeline state) fresh on cache hits.
          await enrichListPayload(payload, ctx, profiler, enricherRecordScope)
        }
        await projectPayloadItems(payload as { items?: unknown })
        logCacheOutcome('hit', items.length)
        const response = respondWithPayload(payload, cacheAfterInterceptors.headers)
        finishProfile({ result: 'cache_hit', cacheStatus })
        return response
      }

      // Prefer query engine when configured
      if (opts.list.entityId && opts.list.fields) {
        profiler.mark('query_engine_prepare')
        const qe = (ctx.container.resolve('queryEngine') as QueryEngine)
        profiler.mark('query_engine_resolved')
        const sortFieldMap = opts.list.sortFieldMap
        const resolveSortSelector = (field: string): Pick<Sort, 'field' | 'fallbackFields'> => {
          const mapped = sortFieldMap && Object.hasOwn(sortFieldMap, field) ? sortFieldMap[field] : field
          return typeof mapped === 'string' ? { field: normalizeSortFieldSelector(mapped) } : mapped
        }
        const requestedSort = resolveSortParams(
          queryParams as Record<string, unknown>,
          opts.list.defaultSort,
        )
        const requestedField = requestedSort.sortField
        const hasExplicitSort = [queryParams.sortField, queryParams.sort].some(
          (value) => typeof value === 'string' && value.trim().length > 0,
        )
        const normalizedRequestedField = normalizeSortFieldSelector(requestedField)
        const mappedField = resolveSortSelector(requestedField).field
        const mapsToCustomField = /^cf[:_]/i.test(mappedField)
        const isMappedSort = sortFieldMap
          ? Object.hasOwn(sortFieldMap, requestedField) && (!mapsToCustomField || isAllowedQueryField(mappedField))
          : isAllowedQueryField(normalizedRequestedField)
        const isCustomSort = readCustomFilterField(normalizedRequestedField) !== null && isAllowedQueryField(normalizedRequestedField)
        const { sortField: sortFieldRaw, sortDir: sortDirRaw } =
          hasExplicitSort && !isMappedSort && !isCustomSort
            ? resolveSortParams({}, opts.list.defaultSort)
            : requestedSort
        const primarySort = !sortFieldMap && hasExplicitSort && isMappedSort
          ? { field: resolveAllowedQueryField(normalizedRequestedField) ?? normalizedRequestedField }
          : resolveSortSelector(sortFieldRaw)
        const sort: Sort[] = [{ ...primarySort, dir: sortDirRaw }]
        if (opts.list.tiebreakSortField) {
          const tiebreakSort = resolveSortSelector(opts.list.tiebreakSortField)
          if (tiebreakSort.field !== primarySort.field || tiebreakSort.fallbackFields !== primarySort.fallbackFields) {
            sort.push({ ...tiebreakSort, dir: SortDir.Asc })
          }
        }
        const page: Page = exportRequested
          ? { page: 1, pageSize: exportPageSize }
          : { page: requestedPage, pageSize: requestedPageSize }
        const baseFilters = exportFullRequested
          ? await resolveFullExportBaseFilters()
          : (opts.list.buildFilters ? await opts.list.buildFilters(validated as any, ctx) : ({} as Where<any>))
        const filters = exportFullRequested
          ? baseFilters
          : mergeAdvancedFilters(baseFilters as Record<string, unknown>, validated as Record<string, unknown>) as Where<any>
        const mergedFilters = exportFullRequested ? filters : mergeIdFilter(filters, parsedIds, { idsParamProvided })
        profiler.mark('filters_ready', { withDeleted })
        if (
          ormCfg.orgField &&
          ctx.organizationIds &&
          ctx.organizationIds.length === 0 &&
          !opts.list?.omitAutomaticTenantOrgScope
        ) {
          profiler.mark('scope_blocked')
          logForbidden({
            resourceKind,
            action: 'list',
            reason: 'organization_scope_empty',
            userId: ctx.auth?.sub ?? null,
            tenantId: ctx.auth?.tenantId ?? null,
            organizationIds: ctx.organizationIds,
          })
          const emptyPayload = { items: [], total: 0, page: page.page, pageSize: page.pageSize, totalPages: 0 }
          await opts.hooks?.afterList?.(emptyPayload, { ...ctx, query: validated as any })
          const emptyAfterInterceptors = await applyInterceptorsAfter({
            ctx,
            request,
            method: 'GET',
            requestPayload: interceptorRequest,
            metadataByInterceptor: interceptorMetadata,
            statusCode: 200,
            body: emptyPayload as Record<string, unknown>,
          })
          if (!emptyAfterInterceptors) {
            finishProfile({ result: 'interceptor_after_empty', cacheStatus, itemCount: 0, total: 0 })
            return json({ error: 'Internal interceptor error' }, { status: 500 })
          }
          if (!emptyAfterInterceptors.ok) {
            finishProfile({ result: 'interceptor_after_failed', cacheStatus, itemCount: 0, total: 0 })
            return json(emptyAfterInterceptors.body, { status: emptyAfterInterceptors.statusCode, headers: emptyAfterInterceptors.headers })
          }
          Object.assign(emptyPayload, emptyAfterInterceptors.body)
          await maybeStoreCrudCache(emptyPayload)
          await projectPayloadItems(emptyPayload)
          logCacheOutcome(cacheStatus, emptyPayload.items.length)
          const response = respondWithPayload(emptyPayload, emptyAfterInterceptors.headers)
          finishProfile({ result: 'empty_scope', cacheStatus, itemCount: 0, total: 0 })
          return response
        }
        const cfOrgField = listCustomFieldDecorator ? resolveOrmFieldColumn(ctx, ormCfg.orgField) : null
        const cfTenantField = listCustomFieldDecorator ? resolveOrmFieldColumn(ctx, ormCfg.tenantField) : null
        const scopeOnlyColumns: string[] = []
        if (resolvedListFields?.length) {
          const addScopeColumn = (column: string, property?: string) => {
            if (resolvedListFields.includes(column)) return
            if (property && resolvedListFields.includes(property)) return
            if (!scopeOnlyColumns.includes(column)) scopeOnlyColumns.push(column)
          }
          for (const column of enricherRecordScope?.columns ?? []) {
            addScopeColumn(column)
          }
          if (cfOrgField) addScopeColumn(cfOrgField.column, cfOrgField.property)
          if (cfTenantField) addScopeColumn(cfTenantField.column, cfTenantField.property)
        }
        const preferredIdOrder = !hasExplicitSort && !exportFullRequested
          ? readPreferredIdOrder(baseFilters)
          : undefined
        const preferredSearchOrder = !hasExplicitSort && !exportFullRequested && !preferredIdOrder
          ? readPreferredSearchOrder(baseFilters)
          : undefined
        const queryOpts: any = {
          fields: scopeOnlyColumns.length ? [...(resolvedListFields ?? []), ...scopeOnlyColumns] : resolvedListFields,
          includeCustomFields,
          sort,
          ...(preferredIdOrder ? { preferredIdOrder } : {}),
          ...(preferredSearchOrder ? { preferredSearchOrder } : {}),
          page,
          filters: mergedFilters,
          withDeleted,
          ...(registeredCustomFields ? { authorizedCustomFields: registeredCustomFields } : {}),
        }
        if (opts.list.inlineListCount) queryOpts.inlineListCount = true
        if (opts.list.customFieldSources) {
          queryOpts.customFieldSources = opts.list.customFieldSources
        }
        if (opts.list.joins) {
          queryOpts.joins = opts.list.joins
        }
        if (ormCfg.tenantField) queryOpts.tenantId = ctx.auth.tenantId!
        if (ormCfg.orgField) {
          queryOpts.organizationId = ctx.selectedOrganizationId ?? undefined
          queryOpts.organizationIds = ctx.organizationIds ?? undefined
        }
        if (opts.list.omitAutomaticTenantOrgScope) {
          queryOpts.omitAutomaticTenantOrgScope = true
        }
        if (opts.list.decryptEncryptedFields === false) {
          queryOpts.decryptEncryptedFields = false
        }
        if (listRowAccess?.subject) {
          queryOpts.accessSubject = listRowAccess.subject
        }
        if (contributedAccessTerms) {
          queryOpts.accessTerms = contributedAccessTerms
        }
        const queryEntity = String(opts.list.entityId)
        profiler.mark('query_options_ready')
        const queryProfiler = profiler.child('query_engine', { entity: queryEntity })
        const res = await qe.query(opts.list.entityId as any, { ...queryOpts, profiler: queryProfiler })

        const transformCtx = { ...ctx, query: validated as TList }
        const resolveExportTranslationOverlay = () => {
          if (!opts.list?.entityId || !request) return null
          try {
            const { overlay, resolveLocale } = getTranslationOverlayPlugin()
            if (!overlay || !resolveLocale) return null
            const locale = resolveLocale(request)
            if (!locale) return null
            return { overlay, locale }
          } catch (err) {
            logger.warn('Translation overlay locale resolution failed', { err })
            return null
          }
        }
        const resolvedTranslationOverlay = resolveExportTranslationOverlay()

        const transformListBatch = async (
          batchRawItems: any[],
          batchCustomFieldDefinitions: ResolvedCustomFieldDefinitions | undefined,
          options: { associateEnrichers: boolean; applyTranslationOverlay: boolean },
        ): Promise<any[]> => {
          const batchRecordOrganizations = options.associateEnrichers
            ? enricherRecordScope?.capture(batchRawItems)
            : undefined
          const batchCfRecordScopes = listCustomFieldDecorator
            ? captureCustomFieldRecordScopes(batchRawItems, cfOrgField, cfTenantField)
            : undefined
          const stripped = stripScopeOnlyColumns(batchRawItems, scopeOnlyColumns)
          let transformed = stripped.map(i => (opts.list!.transformItem ? opts.list!.transformItem(i, transformCtx) : i))
          transformed = await decorateItemsWithCustomFields(
            transformed,
            ctx,
            batchCustomFieldDefinitions,
            batchCfRecordScopes,
          )
          if (batchRecordOrganizations) enricherRecordScope?.associate(transformed, batchRecordOrganizations)
          if (options.applyTranslationOverlay && resolvedTranslationOverlay && transformed.length > 0) {
            try {
              transformed = await resolvedTranslationOverlay.overlay(transformed, {
                entityType: String(opts.list!.entityId),
                locale: resolvedTranslationOverlay.locale,
                tenantId: ctx.auth?.tenantId ?? null,
                organizationId: ctx.selectedOrganizationId ?? null,
                container: ctx.container,
              })
            } catch (err) {
              logger.warn('Translation overlay failed', { err })
            }
          }
          return transformed
        }

        const buildSortCapExportErrorResponse = (warning: EncryptedSortRowCapWarning): Response => {
          finishProfile({
            result: 'export_sort_cap_exceeded',
            cacheStatus,
            itemCount: 0,
            total: warning.totalMatched,
          })
          return new Response(
            JSON.stringify({
              error:
                'Export cannot be completed with the requested sort because the encrypted in-memory sort row cap was exceeded. Retry with a supported non-encrypted sort (such as id) or use a background export.',
              code: 'EXPORT_SORT_ROW_CAP_EXCEEDED',
              entity: warning.entity,
              sortFields: warning.sortFields,
              maxRows: warning.maxRows,
              totalMatched: warning.totalMatched,
              retry: {
                suggestedSortField: 'id',
                suggestedSortDir: 'asc',
                backgroundExportSupported: true,
              },
            }),
            {
              status: 422,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            },
          )
        }

        if (exportRequested && requestedExport && res.meta?.encryptedSortRowCapWarning) {
          return buildSortCapExportErrorResponse(res.meta.encryptedSortRowCapWarning)
        }

        const rawItems = res.items || []
        const strippedFirstBatch = stripScopeOnlyColumns(rawItems, scopeOnlyColumns)
        const transformedItems = await transformListBatch(rawItems, res.customFieldDefinitions, {
          associateEnrichers: true,
          applyTranslationOverlay: !exportFullRequested,
        })
        profiler.mark('transform_complete', { itemCount: transformedItems.length })
        profiler.mark('custom_fields_complete', { itemCount: transformedItems.length })
        if (opts.list?.entityId && request) {
          profiler.mark('translation_overlays_complete', { itemCount: transformedItems.length })
        }

        const accessLogResult = await runOutsideReadRouting(() => logCrudAccess({
          container: ctx.container,
          auth: ctx.auth,
          request,
          items: transformedItems,
          idField: ormCfg.idField!,
          resourceKind,
          organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
          tenantId: ctx.auth?.tenantId ?? null,
          query: validated,
        }))
        profiler.mark('access_logged', accessLogResult)

        if (exportRequested && requestedExport) {
          const total = typeof res.total === 'number' ? res.total : rawItems.length
          const initialExportItems = exportFullRequested
            ? (await projectItems(strippedFirstBatch)).map((item) => normalizeFullRecordForExport(item, { preserveAccessMeta: true }))
            : transformedItems
          const exportItems = [...initialExportItems]
          const exportPageSizeNumber = typeof page.pageSize === 'number' ? page.pageSize : exportPageSize
          // Short-page termination: `total` is a display value, not a loop bound — it can
          // under-report (capped counts) or drift while rows are inserted/deleted mid-export.
          // Keep fetching while pages come back full; fail closed at the page ceiling rather
          // than serializing a partial export.
          if (rawItems.length >= exportPageSizeNumber) {
            const queryBase: any = { ...queryOpts }
            delete queryBase.page
            let nextPage = 2
            for (;;) {
              profiler.mark('export_next_page_request', { page: nextPage })
              const nextRes = await queryExportContinuation(qe, opts.list.entityId as any, {
                ...queryBase,
                page: { page: nextPage, pageSize: exportPageSizeNumber },
                profiler: profiler.child('query_engine', { entity: queryEntity, page: nextPage, mode: 'export' }),
              })
              if (nextRes.meta?.encryptedSortRowCapWarning) {
                return buildSortCapExportErrorResponse(nextRes.meta.encryptedSortRowCapWarning)
              }
              const nextItemsRaw = nextRes.items || []
              if (!nextItemsRaw.length) break
              const nextStripped = stripScopeOnlyColumns(nextItemsRaw, scopeOnlyColumns)
              const nextTransformed = await transformListBatch(nextItemsRaw, nextRes.customFieldDefinitions, {
                associateEnrichers: false,
                applyTranslationOverlay: !exportFullRequested,
              })
              const nextExportItems = exportFullRequested
                ? (await projectItems(nextStripped)).map((item) => normalizeFullRecordForExport(item, { preserveAccessMeta: true }))
                : nextTransformed
              exportItems.push(...nextExportItems)
              if (nextItemsRaw.length < exportPageSizeNumber) break
              if (nextPage >= EXPORT_MAX_PAGES) {
                throw new Error(`[internal] export exceeded ${EXPORT_MAX_PAGES} pages; refusing to return a partial export`)
              }
              nextPage += 1
            }
          }
          const exportPayload = { items: exportItems, total, page: 1, pageSize: exportItems.length, totalPages: 1, ...(res.meta ? { meta: res.meta } : {}) }
          const preHookMaskSnapshots = snapshotMaskedExportValues(exportItems)
          // Serialize only after `afterList` has run: the hook is the documented place to
          // patch values the base query cannot compute, and an export built before it runs
          // ships a different shape than the JSON list response for the same request (#5969).
          await opts.hooks?.afterList?.(exportPayload, { ...ctx, query: validated as any, exportFormat: requestedExport })
          profiler.mark('after_list_hook')
          const hookExportItems = Array.isArray(exportPayload.items) ? exportPayload.items : exportItems
          // Re-normalize after the hook: `afterList` can add keys the full-export contract
          // strips (`_`-prefixed metadata, `cf_*`) or fail to flatten (#6019 review).
          // Idempotent on records already shaped by normalizeFullRecordForExport above.
          const normalizedPostHookItems = exportFullRequested
            ? hookExportItems.map((item: unknown) => normalizeFullRecordForExport(item, { preserveAccessMeta: true }))
            : hookExportItems
          const finalExportItems = omitRecordAccessMeta(await projectItems(
            pruneUnmatchedMaskedAccessMeta(normalizedPostHookItems, hookExportItems, preHookMaskSnapshots),
          ))
          const prepared = exportFullRequested
            ? { columns: ensureColumns(finalExportItems), rows: finalExportItems }
            : prepareExportData(finalExportItems, opts.list, validated as any, ctx)
          const fallbackBase = `${opts.events?.entity || resourceKind || 'list'}${exportFullRequested ? '_full' : ''}`
          const filename = finalizeExportFilename(opts.list, requestedExport, fallbackBase)
          const serialized = serializeExport(prepared, requestedExport)
          await logDataExport({
            container: ctx.container,
            auth: ctx.auth,
            tenantId: ctx.auth.tenantId ?? null,
            organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
            resourceKind: exportResourceKind,
            format: requestedExport,
            scope: exportFullRequested ? 'full' : 'page',
            rowCount: prepared.rows.length,
            filtered: exportFiltered,
          })
          const response = new Response(serialized.body, {
            headers: {
              'content-type': serialized.contentType,
              'content-disposition': `attachment; filename="${filename}"`,
            },
          })
          if (res.meta?.partialIndexWarning) {
            response.headers.set(
              'x-om-partial-index',
              JSON.stringify({
                type: 'partial_index',
                entity: res.meta.partialIndexWarning.entity,
                entityLabel: res.meta.partialIndexWarning.entityLabel ?? res.meta.partialIndexWarning.entity,
                baseCount: res.meta.partialIndexWarning.baseCount ?? null,
                indexedCount: res.meta.partialIndexWarning.indexedCount ?? null,
                scope: res.meta.partialIndexWarning.scope ?? 'scoped',
              }),
            )
          }
          finishProfile({
            result: 'export',
            cacheStatus,
            itemCount: finalExportItems.length,
            total,
          })
          return response
        }

        const payload = {
          items: transformedItems,
          total: res.total,
          page: page.page || requestedPage,
          pageSize: page.pageSize || requestedPageSize,
          totalPages: Math.ceil(res.total / (Number(page.pageSize) || 1)),
          ...(res.meta?.listCountCapWarning ? { totalIsCapped: true } : {}),
          ...(res.meta ? { meta: res.meta } : {}),
        }
        await opts.hooks?.afterList?.(payload, { ...ctx, query: validated as any })
        profiler.mark('after_list_hook')
        const afterInterceptors = await applyInterceptorsAfter({
          ctx,
          request,
          method: 'GET',
          requestPayload: interceptorRequest,
          metadataByInterceptor: interceptorMetadata,
          statusCode: 200,
          body: payload as Record<string, unknown>,
        })
        if (!afterInterceptors) {
          finishProfile({ result: 'interceptor_after_empty', cacheStatus })
          return json({ error: 'Internal interceptor error' }, { status: 500 })
        }
        if (!afterInterceptors.ok) {
          finishProfile({ result: 'interceptor_after_failed', cacheStatus })
          return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
        }
        Object.assign(payload, afterInterceptors.body)
        await enrichAndStorePayload(payload)
        await projectPayloadItems(payload)
        profiler.mark('cache_store_attempt', { cacheEnabled })
        logCacheOutcome(cacheStatus, payload.items.length)
        const response = respondWithPayload(payload, afterInterceptors.headers)
        finishProfile({
          result: 'ok',
          cacheStatus,
          itemCount: payload.items.length,
          total: payload.total ?? payload.items.length,
        })
        return response
      }

      // Fallback: plain ORM list
      profiler.mark('orm_fallback_prepare')
      const em = (ctx.container.resolve('em') as any)
      const repo = em.getRepository(ormCfg.entity)
      profiler.mark('orm_repo_ready')
      if (
        ormCfg.orgField &&
        ctx.organizationIds &&
        ctx.organizationIds.length === 0 &&
        !opts.list?.omitAutomaticTenantOrgScope
      ) {
        profiler.mark('fallback_scope_blocked')
        logForbidden({
          resourceKind,
          action: 'list',
          reason: 'organization_scope_empty',
          userId: ctx.auth?.sub ?? null,
          tenantId: ctx.auth?.tenantId ?? null,
          organizationIds: ctx.organizationIds,
        })
        const emptyPayload = { items: [], total: 0 }
        await opts.hooks?.afterList?.(emptyPayload, { ...ctx, query: validated as any })
        const fallbackEmptyAfterInterceptors = await applyInterceptorsAfter({
          ctx,
          request,
          method: 'GET',
          requestPayload: interceptorRequest,
          metadataByInterceptor: interceptorMetadata,
          statusCode: 200,
          body: emptyPayload as Record<string, unknown>,
        })
        if (!fallbackEmptyAfterInterceptors) {
          finishProfile({
            result: 'interceptor_after_empty',
            cacheStatus,
            itemCount: 0,
            total: 0,
            branch: 'fallback',
          })
          return json({ error: 'Internal interceptor error' }, { status: 500 })
        }
        if (!fallbackEmptyAfterInterceptors.ok) {
          finishProfile({ result: 'interceptor_after_failed', cacheStatus, itemCount: 0, total: 0, branch: 'fallback' })
          return json(fallbackEmptyAfterInterceptors.body, { status: fallbackEmptyAfterInterceptors.statusCode, headers: fallbackEmptyAfterInterceptors.headers })
        }
        Object.assign(emptyPayload, fallbackEmptyAfterInterceptors.body)
        await maybeStoreCrudCache(emptyPayload)
        await projectPayloadItems(emptyPayload)
        logCacheOutcome(cacheStatus, emptyPayload.items.length)
        const response = respondWithPayload(emptyPayload, fallbackEmptyAfterInterceptors.headers)
        finishProfile({
          result: 'empty_scope',
          cacheStatus,
          itemCount: 0,
          total: 0,
          branch: 'fallback',
        })
        return response
      }
      const fallbackBaseFilters = exportFullRequested
        ? await resolveFullExportBaseFilters()
        : (opts.list.buildFilters ? await opts.list.buildFilters(validated as any, ctx) : ({} as Where<any>))
      const fallbackFilters = exportFullRequested
        ? fallbackBaseFilters
        : mergeAdvancedFilters(fallbackBaseFilters as Record<string, unknown>, validated as Record<string, unknown>) as Where<any>
      const mergedFallbackFilters = exportFullRequested
        ? fallbackFilters
        : mergeIdFilter(fallbackFilters, parsedIds, { idsParamProvided })
      const ormFilters = translateFiltersForOrm(
        mergedFallbackFilters as Record<string, any>,
        em,
        ormCfg.entity,
      )
      const fieldAccessEntityId = resolveFieldAccessEntityId()
      if (listFieldHook && listRowAccess?.subject && fieldAccessEntityId && fieldHookAppliesTo(listFieldHook, fieldAccessEntityId)) {
        await listFieldHook.validateQuery(
          fieldAccessEntityId,
          listRowAccess.subject,
          collectQueryFieldUse({ filters: mergedFallbackFilters as Where<Record<string, unknown>> }),
        )
      }
      const omitListScope = !!opts.list?.omitAutomaticTenantOrgScope
      const fallbackAccess = resolveFallbackRowAccess(listRowAccess, tryResolve<EntityManager>(ctx.container, 'em'))
      const where: any = buildScopedWhere(
        (fallbackAccess.filter ? { $and: [ormFilters, fallbackAccess.filter] } : ormFilters) as Record<string, any>,
        {
          organizationId: !omitListScope && ormCfg.orgField ? (ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null) : undefined,
          organizationIds: !omitListScope && ormCfg.orgField ? ctx.organizationIds ?? undefined : undefined,
          tenantId: !omitListScope && ormCfg.tenantField ? ctx.auth.tenantId : undefined,
          orgField: ormCfg.orgField,
          tenantField: ormCfg.tenantField,
          softDeleteField: withDeleted ? null : ormCfg.softDeleteField,
        }
      )
      let list = fallbackAccess.denied ? [] : await repo.find(where)
      if (fallbackAccess.idQueryDecision && listRowAccess) {
        list = await filterFallbackListByAccessTerms(list, listRowAccess.entityId, fallbackAccess.idQueryDecision, tryResolve<EntityManager>(ctx.container, 'em'))
      }
      if (Array.isArray(list)) {
        list = list.map((item) => serializeFallbackOrmItem(item))
      }
      const recordOrganizations = enricherRecordScope?.capture(list)
      const fallbackCfRecordScopes = listCustomFieldDecorator
        ? captureCustomFieldRecordScopes(
          list,
          resolveOrmFieldColumn(ctx, ormCfg.orgField),
          resolveOrmFieldColumn(ctx, ormCfg.tenantField),
        )
        : undefined
      profiler.mark('orm_query_complete', { itemCount: Array.isArray(list) ? list.length : 0 })
      list = await decorateItemsWithCustomFields(list, ctx, undefined, fallbackCfRecordScopes)
      if (recordOrganizations) enricherRecordScope?.associate(list, recordOrganizations)
      profiler.mark('fallback_custom_fields_complete', { itemCount: Array.isArray(list) ? list.length : 0 })

      if (opts.list?.entityId && request) {
        try {
          const { overlay, resolveLocale } = getTranslationOverlayPlugin()
          if (overlay && resolveLocale) {
            const locale = resolveLocale(request)
            if (locale) {
              list = await overlay(list, {
                entityType: String(opts.list.entityId),
                locale,
                tenantId: ctx.auth?.tenantId ?? null,
                organizationId: ctx.selectedOrganizationId ?? null,
                container: ctx.container,
              })
            }
          }
        } catch (err) {
          logger.warn('Translation overlay (fallback) failed', { err })
        }
        profiler.mark('fallback_translation_overlays_complete', { itemCount: Array.isArray(list) ? list.length : 0 })
      }

      const accessLogResult = await runOutsideReadRouting(() => logCrudAccess({
        container: ctx.container,
        auth: ctx.auth,
        request,
        items: list,
        idField: ormCfg.idField!,
        resourceKind,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
        tenantId: ctx.auth?.tenantId ?? null,
        query: validated,
      }))
      profiler.mark('access_logged', accessLogResult)
      if (exportRequested && requestedExport) {
        const exportItems = exportFullRequested
          ? (await projectItems(list as Record<string, unknown>[])).map((item) => normalizeFullRecordForExport(item, { preserveAccessMeta: true }))
          : list
        const exportPayload = { items: exportItems, total: exportItems.length, page: 1, pageSize: exportItems.length, totalPages: 1 }
        const preHookMaskSnapshots = snapshotMaskedExportValues(exportItems)
        // Same ordering contract as the query-engine export path above (#5969).
        await opts.hooks?.afterList?.(exportPayload, { ...ctx, query: validated as any, exportFormat: requestedExport })
        profiler.mark('after_list_hook')
        const hookExportItems = Array.isArray(exportPayload.items) ? exportPayload.items : exportItems
        // Re-normalize after the hook: same full-export contract as the query-engine path
        // above (#6019 review).
        const normalizedPostHookItems = exportFullRequested
          ? hookExportItems.map((item: unknown) => normalizeFullRecordForExport(item, { preserveAccessMeta: true }))
          : hookExportItems
        const finalExportItems = omitRecordAccessMeta(await projectItems<Record<string, unknown>>(
          pruneUnmatchedMaskedAccessMeta(normalizedPostHookItems, hookExportItems, preHookMaskSnapshots) as Record<string, unknown>[],
        ))
        const prepared = exportFullRequested
          ? { columns: ensureColumns(finalExportItems), rows: finalExportItems }
          : prepareExportData(finalExportItems, opts.list, validated as any, ctx)
        const fallbackBase = `${opts.events?.entity || resourceKind || 'list'}${exportFullRequested ? '_full' : ''}`
        const filename = finalizeExportFilename(opts.list, requestedExport, fallbackBase)
        const serialized = serializeExport(prepared, requestedExport)
        await logDataExport({
          container: ctx.container,
          auth: ctx.auth,
          tenantId: ctx.auth.tenantId ?? null,
          organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
          resourceKind: exportResourceKind,
          format: requestedExport,
          scope: exportFullRequested ? 'full' : 'page',
          rowCount: prepared.rows.length,
          filtered: exportFiltered,
        })
        const response = new Response(serialized.body, {
          headers: {
            'content-type': serialized.contentType,
            'content-disposition': `attachment; filename="${filename}"`,
          },
        })
        finishProfile({
          result: 'export',
          cacheStatus,
          itemCount: finalExportItems.length,
          total: finalExportItems.length,
          branch: 'fallback',
        })
        return response
      }
      const payload = { items: list, total: list.length }
      await opts.hooks?.afterList?.(payload, { ...ctx, query: validated as any })
      profiler.mark('after_list_hook')
      const fallbackAfterInterceptors = await applyInterceptorsAfter({
        ctx,
        request,
        method: 'GET',
        requestPayload: interceptorRequest,
        metadataByInterceptor: interceptorMetadata,
        statusCode: 200,
        body: payload as Record<string, unknown>,
      })
      if (!fallbackAfterInterceptors) {
        finishProfile({
          result: 'interceptor_after_empty',
          cacheStatus,
          branch: 'fallback',
        })
        return json({ error: 'Internal interceptor error' }, { status: 500 })
      }
      if (!fallbackAfterInterceptors.ok) {
        finishProfile({ result: 'interceptor_after_failed', cacheStatus, branch: 'fallback' })
        return json(fallbackAfterInterceptors.body, { status: fallbackAfterInterceptors.statusCode, headers: fallbackAfterInterceptors.headers })
      }
      Object.assign(payload, fallbackAfterInterceptors.body)
      await enrichAndStorePayload(payload)
      await projectPayloadItems(payload)
      profiler.mark('cache_store_attempt', { cacheEnabled })
      logCacheOutcome(cacheStatus, payload.items.length)
      const response = respondWithPayload(payload, fallbackAfterInterceptors.headers)
      finishProfile({
        result: 'ok',
        cacheStatus,
        itemCount: payload.items.length,
        total: payload.total,
        branch: 'fallback',
      })
      return response
      }, { source: 'api', module: readReplicaModule })
    } catch (e) {
      finishProfile({ result: 'error' })
      return await handleError(e, request, metricResourceKind)
    }
  }

  async function POST(request: Request) {
    try {
      const useCommand = !!opts.actions?.create
      if (!opts.create && !useCommand) return json({ error: 'Not implemented' }, { status: 501 })
      const { rawAuth, ctx: requestCtx } = await resolveCrudContext(request)
      if (!rawAuth || !requestCtx.auth) return json({ error: 'Unauthorized' }, { status: 401 })
      const createSelectionRejected = await rejectInvalidOrgSelection(requestCtx, 'create')
      if (createSelectionRejected) return createSelectionRejected
      const emptyScope = await rejectEmptyWriteScope(requestCtx, 'create')
      if (emptyScope) return emptyScope
      const next = () => executeCreate(request, rawAuth, requestCtx, useCommand)
      return opts.hooks?.aroundCreate ? await opts.hooks.aroundCreate(request, requestCtx, next) : next()
    } catch (error) {
      return await handleError(error, request, metricResourceKind)
    }
  }

  async function executeCreate(request: Request, rawAuth: AuthContext, requestCtx: CrudCtx, useCommand: boolean) {
    try {
      const body = await stripUnchangedFieldsForWrite(
        request,
        requestCtx,
        'POST',
        await readJsonSafe<Record<string, unknown>>(request, {}),
      )
      let interceptorRequestPayload: InterceptorRequest | null = null
      let interceptorMetadata: Record<string, Record<string, unknown> | undefined> = {}

      if (useCommand) {
        const commandBus = (requestCtx.container.resolve('commandBus') as CommandBus)
        const action = opts.actions!.create!
        const parsed = action.schema ? action.schema.parse(body) : body
        const beforeInterceptors = await applyInterceptorsBefore({
          ctx: requestCtx,
          request,
          method: 'POST',
          body: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined,
        })
        if (beforeInterceptors.errorResponse) return beforeInterceptors.errorResponse
        interceptorRequestPayload = beforeInterceptors.requestPayload
        interceptorMetadata = beforeInterceptors.metadataByInterceptor
        const interceptedBody = interceptorRequestPayload.body ?? {}
        const reparsed = action.schema ? action.schema.parse(interceptedBody) : interceptedBody
        const ctx = await withHomeOrganization(requestCtx, rawAuth, request, body, reparsed)
        if (!ctx.auth) return json({ error: 'Unauthorized' }, { status: 401 })
        let input = action.mapInput ? await action.mapInput({ parsed: reparsed, raw: interceptedBody, ctx }) : reparsed
        const validatedCreateOrganization = await ensureRequestedCreateOrganizationBelongsToTenant(
          ctx,
          body,
          interceptedBody,
          input,
        )
        const userMetadata = action.metadata ? await action.metadata({ input, parsed: reparsed, raw: interceptedBody, ctx }) : null

        // Sync before-event (*.creating) — command path
        const createLifecycleCmd = deriveLifecycleEventIds(opts.events as CrudEventsConfig | undefined, 'created')
        if (createLifecycleCmd.beforeEventId && ctx.auth.tenantId) {
          const syncSubs = collectSyncSubscribers(getAllSyncSubscribers(), createLifecycleCmd.beforeEventId)
          if (syncSubs.length) {
            const em = ctx.container.resolve('em') as EntityManager
            const syncPayload = buildSyncPayload(
              { eventId: createLifecycleCmd.beforeEventId, entity: createLifecycleCmd.entity!, operation: 'create', timing: 'before', resourceId: null, userId: ctx.auth.sub, organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null, tenantId: ctx.auth.tenantId!, em, request },
              { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined },
            )
            const syncResult = await runSyncBeforeEvent(syncSubs, syncPayload, ctx.container)
            if (!syncResult.ok) {
              return json(syncResult.errorBody ?? { error: 'Operation blocked' }, { status: syncResult.errorStatus ?? 422 })
            }
            if (syncResult.modifiedPayload && typeof input === 'object' && input) {
              input = { ...input as Record<string, unknown>, ...syncResult.modifiedPayload }
            }
          }
        }

        // Mutation guard registry — command path (mirrors the direct create branch)
        const createCmdUserFeatures = await resolveUserFeatures(ctx)
        const { allGuards: createCmdAllGuards } = collectAndRunGuards(ctx.container, ctx.organizationScope)
        let createCmdGuardAfterCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []
        if (createCmdAllGuards.length && ctx.auth.tenantId) {
          const guardResult = await runMutationGuards(createCmdAllGuards, {
            tenantId: ctx.auth.tenantId,
            organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
            userId: ctx.auth.sub,
            resourceKind,
            resourceId: null,
            operation: 'create',
            requestMethod: request.method,
            requestHeaders: request.headers,
            mutationPayload: input && typeof input === 'object' ? (input as Record<string, unknown>) : null,
          }, { userFeatures: createCmdUserFeatures ?? [] })
          if (!guardResult.ok) {
            return json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
          }
          if (guardResult.modifiedPayload && typeof input === 'object' && input) {
            input = { ...input as Record<string, unknown>, ...guardResult.modifiedPayload }
          }
          createCmdGuardAfterCallbacks = guardResult.afterSuccessCallbacks
        }

        await ensureRequestedCreateOrganizationBelongsToTenant(
          ctx,
          body,
          interceptedBody,
          input,
          validatedCreateOrganization,
        )
        const baseMetadata: CommandLogMetadata = {
          tenantId: ctx.auth?.tenantId ?? null,
          organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
          resourceKind,
          context: { cacheAliases: resourceTargets },
        }
        const metadataToSend = mergeCommandMetadata(baseMetadata, userMetadata)
        const { result, logEntry } = await withRouteIndexerDeclaration(ctx, 'created', action.commandId, () =>
          commandBus.execute(action.commandId, { input, ctx, metadata: metadataToSend }),
        )

        // Sync after-event (*.created) — command path
        if (createLifecycleCmd.afterEventId && ctx.auth.tenantId) {
          const syncAfterSubs = collectSyncSubscribers(getAllSyncSubscribers(), createLifecycleCmd.afterEventId)
          if (syncAfterSubs.length) {
            const em = ctx.container.resolve('em') as EntityManager
            const syncPayload = buildSyncPayload(
              { eventId: createLifecycleCmd.afterEventId, entity: createLifecycleCmd.entity!, operation: 'create', timing: 'after', resourceId: (result as Record<string, unknown>)?.id as string ?? null, userId: ctx.auth.sub, organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null, tenantId: ctx.auth.tenantId!, em, request },
              { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined },
            )
            await runSyncAfterEvent(syncAfterSubs, syncPayload, ctx.container)
          }
        }

        const payload = action.response ? action.response({ result, logEntry, ctx, input }) : result
        let resolvedPayload = withCommandResponseReport(await Promise.resolve(payload), input)
        let afterInterceptorHeaders: Record<string, string> | undefined
        if (interceptorRequestPayload && resolvedPayload && typeof resolvedPayload === 'object' && !Array.isArray(resolvedPayload)) {
          const afterInterceptors = await applyInterceptorsAfter({
            ctx: requestCtx,
            request,
            method: 'POST',
            requestPayload: interceptorRequestPayload,
            metadataByInterceptor: interceptorMetadata,
            statusCode: action.status ?? 201,
            body: resolvedPayload as Record<string, unknown>,
          })
          if (afterInterceptors && !afterInterceptors.ok) {
            return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
          }
          if (afterInterceptors?.ok) {
            resolvedPayload = afterInterceptors.body
            afterInterceptorHeaders = afterInterceptors.headers
          }
        }
        const status = action.status ?? 201
        const response = json(resolvedPayload, { status, headers: afterInterceptorHeaders })
        attachOperationHeader(response, logEntry)
        const commandResultId = pickFirstIdentifier(
          (result as Record<string, unknown> | null | undefined)?.id,
          (resolvedPayload as Record<string, unknown> | null | undefined)?.id,
        )
        if (createCmdGuardAfterCallbacks.length && ctx.auth.tenantId && commandResultId) {
          await runGuardAfterSuccessCallbacks(createCmdGuardAfterCallbacks, {
            tenantId: ctx.auth.tenantId,
            organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
            userId: ctx.auth.sub,
            resourceKind,
            resourceId: commandResultId,
            operation: 'create',
            requestMethod: request.method,
            requestHeaders: request.headers,
          })
        }
        // Note: side effects are already flushed by CommandBus.execute() via
        // flushCrudSideEffects(). Re-marking the result here would emit a duplicate domain
        // event, so the route does not. The route's `indexer:` declaration still reaches
        // that flush: withRouteIndexerDeclaration() hands it to the data engine as the
        // default for marks the handler makes without one (#5741).
        return response
      }

      const createConfig = opts.create
      if (!createConfig) throw new Error('Create configuration missing')

      // `immutableFields` names fields that cannot change AFTER creation, so the
      // create path must accept exactly those. Passing the option through here
      // would answer 400 to the POST that sets the field in the first place.
      const { translate } = await resolveTranslations()
      const writeGuard = { ...createWriteGuardConfig(opts.writeGuard), translate: opts.writeGuard?.translate ?? translate }
      const createGuard = guardWriteBody(createConfig.schema, body, writeGuard)
      const createIgnoredFields = createGuard.ignoredFields
      let input = createConfig.schema.parse(createGuard.body)
      const beforeInterceptors = await applyInterceptorsBefore({
        ctx: requestCtx,
        request,
        method: 'POST',
        body: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined,
      })
      if (beforeInterceptors.errorResponse) return beforeInterceptors.errorResponse
      interceptorRequestPayload = beforeInterceptors.requestPayload
      interceptorMetadata = beforeInterceptors.metadataByInterceptor
      if (interceptorRequestPayload.body) {
        // See the update path: the report describes the caller's body, not the
        // post-parse one an interceptor handed back.
        const rewritten = guardWriteBody(createConfig.schema, interceptorRequestPayload.body, writeGuard)
        input = createConfig.schema.parse(rewritten.body)
      }

      const ctx = await withHomeOrganization(requestCtx, rawAuth, request, body, input)
      if (!ctx.auth) return json({ error: 'Unauthorized' }, { status: 401 })

      // Sync before-event (*.creating)
      const createLifecycle = deriveLifecycleEventIds(opts.events as CrudEventsConfig | undefined, 'created')
      const scopeOrganizationId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
      if (createLifecycle.beforeEventId && ctx.auth.tenantId) {
        const syncSubs = collectSyncSubscribers(getAllSyncSubscribers(), createLifecycle.beforeEventId)
        if (syncSubs.length) {
          const em = ctx.container.resolve('em') as EntityManager
          const syncPayload = buildSyncPayload(
            { eventId: createLifecycle.beforeEventId, entity: createLifecycle.entity!, operation: 'create', timing: 'before', resourceId: null, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
            { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined },
          )
          const syncResult = await runSyncBeforeEvent(syncSubs, syncPayload, ctx.container)
          if (!syncResult.ok) {
            return json(syncResult.errorBody ?? { error: 'Operation blocked' }, { status: syncResult.errorStatus ?? 422 })
          }
          if (syncResult.modifiedPayload && typeof input === 'object' && input) {
            input = createConfig.schema.parse({ ...input as Record<string, unknown>, ...syncResult.modifiedPayload })
          }
        }
      }

      const modified = await opts.hooks?.beforeCreate?.(input as any, ctx)
      if (modified) input = modified

      // Mutation guard registry (guards now run on create)
      const userFeatures = await resolveUserFeatures(ctx)
      const { allGuards } = collectAndRunGuards(ctx.container, ctx.organizationScope)
      let createGuardAfterCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []
      if (allGuards.length && ctx.auth.tenantId) {
        const guardResult = await runMutationGuards(allGuards, {
          tenantId: ctx.auth.tenantId,
          organizationId: scopeOrganizationId,
          userId: ctx.auth.sub,
          resourceKind,
          resourceId: null,
          operation: 'create',
          requestMethod: request.method,
          requestHeaders: request.headers,
          mutationPayload: input && typeof input === 'object' ? (input as Record<string, unknown>) : null,
        }, { userFeatures: userFeatures ?? [] })
        if (!guardResult.ok) {
          return json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
        }
        if (guardResult.modifiedPayload && typeof input === 'object' && input) {
          input = createConfig.schema.parse({ ...input as Record<string, unknown>, ...guardResult.modifiedPayload })
        }
        createGuardAfterCallbacks = guardResult.afterSuccessCallbacks
      }

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      const entityData = createConfig.mapToEntity(input as any, ctx)
      // Inject org/tenant
      const targetOrgId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
      if (ormCfg.orgField) {
        if (!targetOrgId) return await organizationRequired()
        entityData[ormCfg.orgField] = targetOrgId
      }
      if (ormCfg.tenantField) {
        if (!ctx.auth.tenantId) return json({ error: 'Tenant context is required' }, { status: 400 })
        entityData[ormCfg.tenantField] = ctx.auth.tenantId
      }
      const em = (ctx.container.resolve('em') as EntityManager)
      const writeTenantId = ctx.auth.tenantId!
      const entity = await em.transactional(async () => {
        const created = await de.createOrmEntity({ entity: ormCfg.entity, data: entityData })

        // Custom fields
        if (createConfig.customFields && (createConfig.customFields as any).enabled) {
          const cfc = createConfig.customFields as Exclude<CustomFieldsConfig, false>
          const values = cfc.map
            ? cfc.map(body ?? {})
            : (cfc.pickPrefixed ? extractCustomFieldValuesFromPayload(body as Record<string, unknown>) : {})
          if (values && Object.keys(values).length > 0) {
            const de = (ctx.container.resolve('dataEngine') as DataEngine)
            await de.setCustomFields({
              entityId: cfc.entityId as any,
              recordId: String((created as any)[ormCfg.idField!]),
              organizationId: targetOrgId,
              tenantId: writeTenantId,
              values,
              notify: false,
            })
          }
        }

        return created
      })

      await opts.hooks?.afterCreate?.(entity, { ...ctx, input: input as any })

      // Guard afterSuccess callbacks
      const createdEntityId = String((entity as any)[ormCfg.idField!])
      if (createGuardAfterCallbacks?.length && ctx.auth.tenantId) {
        await runGuardAfterSuccessCallbacks(createGuardAfterCallbacks, {
          tenantId: ctx.auth.tenantId, organizationId: scopeOrganizationId, userId: ctx.auth.sub,
          resourceKind, resourceId: createdEntityId, operation: 'create',
          requestMethod: request.method, requestHeaders: request.headers,
        })
      }

      // Sync after-event (*.created)
      if (createLifecycle.afterEventId && ctx.auth.tenantId) {
        const syncAfterSubs = collectSyncSubscribers(getAllSyncSubscribers(), createLifecycle.afterEventId)
        if (syncAfterSubs.length) {
          const em = ctx.container.resolve('em') as EntityManager
          const syncPayload = buildSyncPayload(
            { eventId: createLifecycle.afterEventId, entity: createLifecycle.entity!, operation: 'create', timing: 'after', resourceId: createdEntityId, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
            { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined, entityData: snapshotEntity(entity) },
          )
          await runSyncAfterEvent(syncAfterSubs, syncPayload, ctx.container)
        }
      }

      const identifiers = identifierResolver(entity, 'created')
      de.markOrmEntityChange({
        action: 'created',
        entity,
        identifiers,
        events: opts.events as CrudEventsConfig | undefined,
        indexer: opts.indexer as CrudIndexerConfig | undefined,
      })
      await de.flushOrmEntityChanges()
      await invalidateCrudCache(ctx.container, resourceKind, identifiers, ctx.auth.tenantId ?? null, 'created', resourceTargets)

      let payload = createConfig.response ? createConfig.response(entity) : { id: createdEntityId }
      if (createIgnoredFields.length > 0 && payload && typeof payload === 'object' && !Array.isArray(payload)) {
        payload = { ...(payload as Record<string, unknown>), ignoredFields: createIgnoredFields }
      }
      let afterInterceptorHeaders: Record<string, string> | undefined
      if (interceptorRequestPayload && payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const afterInterceptors = await applyInterceptorsAfter({
          ctx: requestCtx,
          request,
          method: 'POST',
          requestPayload: interceptorRequestPayload,
          metadataByInterceptor: interceptorMetadata,
          statusCode: 201,
          body: payload as Record<string, unknown>,
        })
        if (afterInterceptors && !afterInterceptors.ok) {
          return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
        }
        if (afterInterceptors?.ok) {
          payload = afterInterceptors.body
          afterInterceptorHeaders = afterInterceptors.headers
        }
      }
      payload = await enrichSingleRecord(payload, ctx)
      return json(payload, { status: 201, headers: afterInterceptorHeaders })
    } catch (e) {
      return await handleError(e, request, metricResourceKind)
    }
  }

  type AuthenticatedUpdateContext = CrudCtx & { auth: NonNullable<CrudCtx['auth']> }

  async function PUT(request: Request) {
    try {
      const useCommand = !!opts.actions?.update
      if (!opts.update && !useCommand) return json({ error: 'Not implemented' }, { status: 501 })
      const ctx = await withCtx(request)
      if (!ctx.auth) return json({ error: 'Unauthorized' }, { status: 401 })
      const updateSelectionRejected = await rejectInvalidOrgSelection(ctx, 'update')
      if (updateSelectionRejected) return updateSelectionRejected
      const emptyScope = await rejectEmptyWriteScope(ctx, 'update')
      if (emptyScope) return emptyScope
      const body = await stripUnchangedFieldsForWrite(
        request,
        ctx,
        'PUT',
        dropUnchangedMaskedFields(ctx, await request.json().catch(() => ({}))),
      )
      const scopeOrganizationId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
      const updateContext = ctx as AuthenticatedUpdateContext
      return useCommand
        ? await executeCommandUpdate(request, updateContext, body, scopeOrganizationId)
        : await executeOrmUpdate(request, updateContext, body, scopeOrganizationId)
    } catch (e) {
      return await handleError(e, request, metricResourceKind)
    }
  }

  async function executeCommandUpdate(
    request: Request,
    ctx: AuthenticatedUpdateContext,
    body: Record<string, unknown>,
    scopeOrganizationId: string | null,
  ) {
    const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
    const action = opts.actions!.update!
    const parsed = action.schema ? action.schema.parse(body) : body
    const beforeInterceptors = await applyInterceptorsBefore({
      ctx,
      request,
      method: 'PUT',
      body: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined,
    })
    if (beforeInterceptors.errorResponse) return beforeInterceptors.errorResponse
    const interceptorRequestPayload = beforeInterceptors.requestPayload
    const interceptorMetadata = beforeInterceptors.metadataByInterceptor
    const interceptedBody = interceptorRequestPayload.body ?? {}
    const reparsed = action.schema ? action.schema.parse(interceptedBody) : interceptedBody
    let input = action.mapInput ? await action.mapInput({ parsed: reparsed, raw: interceptedBody, ctx }) : reparsed
    const userMetadata = action.metadata ? await action.metadata({ input, parsed: reparsed, raw: interceptedBody, ctx }) : null
    const candidateId = normalizeIdentifierValue((input as Record<string, unknown> | null | undefined)?.id)

    // Sync before-event (*.updating) — command path
    const updateLifecycleCmd = deriveLifecycleEventIds(opts.events as CrudEventsConfig | undefined, 'updated')
    let cmdUpdatePreviousData: Record<string, unknown> | undefined
    if (updateLifecycleCmd.beforeEventId && ctx.auth.tenantId) {
      const syncSubs = collectSyncSubscribers(getAllSyncSubscribers(), updateLifecycleCmd.beforeEventId)
      if (syncSubs.length) {
        const em = ctx.container.resolve('em') as EntityManager
        if (candidateId) {
          const prevEntity = await em.findOne(ormCfg.entity as any, { [ormCfg.idField!]: candidateId } as any)
          if (prevEntity) cmdUpdatePreviousData = snapshotEntity(prevEntity)
        }
        const syncPayload = buildSyncPayload(
          { eventId: updateLifecycleCmd.beforeEventId, entity: updateLifecycleCmd.entity!, operation: 'update', timing: 'before', resourceId: candidateId ?? null, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
          { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined, previousData: cmdUpdatePreviousData },
        )
        const syncResult = await runSyncBeforeEvent(syncSubs, syncPayload, ctx.container)
        if (!syncResult.ok) {
          return json(syncResult.errorBody ?? { error: 'Operation blocked' }, { status: syncResult.errorStatus ?? 422 })
        }
        if (syncResult.modifiedPayload && typeof input === 'object' && input) {
          input = { ...input as Record<string, unknown>, ...syncResult.modifiedPayload }
        }
      }
    }

    const updateUserFeatures = await resolveUserFeatures(ctx)
    const { allGuards: updateAllGuards } = collectAndRunGuards(ctx.container, ctx.organizationScope)
    let cmdUpdateGuardAfterCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []
    // Commands whose mapInput wraps the payload (e.g. `{ body }`) intentionally
    // null candidateId and OPT OUT of row-level guards, leaving the command-level
    // optimistic-lock check as the sole guard — a documented contract, see
    // apps/docs/docs/framework/data-integrity/concurrency-locking.mdx.
    if (updateAllGuards.length && ctx.auth.tenantId && candidateId) {
      const guardResult = await runMutationGuards(updateAllGuards, {
        tenantId: ctx.auth.tenantId,
        organizationId: scopeOrganizationId,
        userId: ctx.auth.sub,
        resourceKind,
        resourceId: candidateId,
        operation: 'update',
        requestMethod: request.method,
        requestHeaders: request.headers,
        mutationPayload: input && typeof input === 'object'
          ? (input as Record<string, unknown>)
          : null,
      }, { userFeatures: updateUserFeatures ?? [] })
      if (!guardResult.ok) {
        return json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
      }
      if (guardResult.modifiedPayload && typeof input === 'object' && input) {
        input = { ...input as Record<string, unknown>, ...guardResult.modifiedPayload }
      }
      cmdUpdateGuardAfterCallbacks = guardResult.afterSuccessCallbacks
    }
    const baseMetadata: CommandLogMetadata = {
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
      resourceKind,
      context: { cacheAliases: resourceTargets },
    }
    if (candidateId) baseMetadata.resourceId = candidateId
    const metadataToSend = mergeCommandMetadata(baseMetadata, userMetadata)
    const { result, logEntry } = await withRouteIndexerDeclaration(ctx, 'updated', action.commandId, () =>
      commandBus.execute(action.commandId, { input, ctx, metadata: metadataToSend }),
    )
    const payload = action.response ? action.response({ result, logEntry, ctx, input }) : result
    let resolvedPayload = withCommandResponseReport(await Promise.resolve(payload), input)
    let afterInterceptorHeaders: Record<string, string> | undefined
    if (interceptorRequestPayload && resolvedPayload && typeof resolvedPayload === 'object' && !Array.isArray(resolvedPayload)) {
      const afterInterceptors = await applyInterceptorsAfter({
        ctx,
        request,
        method: 'PUT',
        requestPayload: interceptorRequestPayload,
        metadataByInterceptor: interceptorMetadata,
        statusCode: action.status ?? 200,
        body: resolvedPayload as Record<string, unknown>,
      })
      if (afterInterceptors && !afterInterceptors.ok) {
        return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
      }
      if (afterInterceptors?.ok) {
        resolvedPayload = afterInterceptors.body
        afterInterceptorHeaders = afterInterceptors.headers
      }
    }
    const status = action.status ?? 200
    const response = json(resolvedPayload, { status, headers: afterInterceptorHeaders })
    attachOperationHeader(response, logEntry)
    await attachOptimisticLockResponseHeader(response, {
      request,
      container: ctx.container,
      tenantId: ctx.auth.tenantId,
      organizationId: scopeOrganizationId,
      resourceKind,
      resourceId: candidateId,
    })
    if (cmdUpdateGuardAfterCallbacks.length && ctx.auth.tenantId && candidateId) {
      await runGuardAfterSuccessCallbacks(cmdUpdateGuardAfterCallbacks, {
        tenantId: ctx.auth.tenantId,
        organizationId: scopeOrganizationId,
        userId: ctx.auth.sub,
        resourceKind,
        resourceId: candidateId,
        operation: 'update',
        requestMethod: request.method,
        requestHeaders: request.headers,
      })
    }

    // Sync after-event (*.updated) — command path
    if (updateLifecycleCmd.afterEventId && ctx.auth.tenantId) {
      const syncAfterSubs = collectSyncSubscribers(getAllSyncSubscribers(), updateLifecycleCmd.afterEventId)
      if (syncAfterSubs.length) {
        const em = ctx.container.resolve('em') as EntityManager
        const syncPayload = buildSyncPayload(
          { eventId: updateLifecycleCmd.afterEventId, entity: updateLifecycleCmd.entity!, operation: 'update', timing: 'after', resourceId: candidateId ?? null, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
          { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined, previousData: cmdUpdatePreviousData },
        )
        await runSyncAfterEvent(syncAfterSubs, syncPayload, ctx.container)
      }
    }

    // Note: side effects are already flushed by CommandBus.execute() via
    // flushCrudSideEffects(). Re-marking the result here would emit a duplicate domain
    // event, so the route does not. The route's `indexer:` declaration still reaches
    // that flush: withRouteIndexerDeclaration() hands it to the data engine as the
    // default for marks the handler makes without one (#5741).
    return response
  }

  async function executeOrmUpdate(
    request: Request,
    ctx: AuthenticatedUpdateContext,
    body: Record<string, unknown>,
    scopeOrganizationId: string | null,
  ) {
    const updateConfig = opts.update
    if (!updateConfig) throw new Error('Update configuration missing')

    // Inspect before Zod strips: a key that is neither writable nor rejected
    // would otherwise vanish behind a 200.
    const { translate } = await resolveTranslations()
    const writeGuard = { ...opts.writeGuard, translate: opts.writeGuard?.translate ?? translate }
    const updateGuard = guardWriteBody(updateConfig.schema, body, writeGuard)
    const updateIgnoredFields = updateGuard.ignoredFields
    let input = updateConfig.schema.parse(updateGuard.body)
    const beforeInterceptors = await applyInterceptorsBefore({
      ctx,
      request,
      method: 'PUT',
      body: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined,
    })
    if (beforeInterceptors.errorResponse) return beforeInterceptors.errorResponse
    const interceptorRequestPayload = beforeInterceptors.requestPayload
    const interceptorMetadata = beforeInterceptors.metadataByInterceptor
    if (interceptorRequestPayload.body) {
      // Guard the rewritten body too, but keep the ORIGINAL report: this body has
      // already been through `schema.parse`, so Zod has stripped the caller's
      // unknown keys and re-deriving the list here would always come back empty.
      // What we report is what the caller sent, not what interceptors left.
      const rewritten = guardWriteBody(updateConfig.schema, interceptorRequestPayload.body, writeGuard)
      input = updateConfig.schema.parse(rewritten.body)
    }

    // Sync before-event (*.updating)
    const updateLifecycle = deriveLifecycleEventIds(opts.events as CrudEventsConfig | undefined, 'updated')
    let updatePreviousData: Record<string, unknown> | undefined
    if (updateLifecycle.beforeEventId && ctx.auth.tenantId) {
      const syncSubs = collectSyncSubscribers(getAllSyncSubscribers(), updateLifecycle.beforeEventId)
      if (syncSubs.length) {
        const em = ctx.container.resolve('em') as EntityManager
        const updateCandidateId = (input as Record<string, unknown>)?.id as string ?? null
        if (updateCandidateId) {
          const prevEntity = await em.findOne(ormCfg.entity as any, { [ormCfg.idField!]: updateCandidateId } as any)
          if (prevEntity) updatePreviousData = snapshotEntity(prevEntity)
        }
        const syncPayload = buildSyncPayload(
          { eventId: updateLifecycle.beforeEventId, entity: updateLifecycle.entity!, operation: 'update', timing: 'before', resourceId: updateCandidateId, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
          { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined, previousData: updatePreviousData },
        )
        const syncResult = await runSyncBeforeEvent(syncSubs, syncPayload, ctx.container)
        if (!syncResult.ok) {
          return json(syncResult.errorBody ?? { error: 'Operation blocked' }, { status: syncResult.errorStatus ?? 422 })
        }
        if (syncResult.modifiedPayload && typeof input === 'object' && input) {
          input = updateConfig.schema.parse({ ...input as Record<string, unknown>, ...syncResult.modifiedPayload })
        }
      }
    }

    const modified = await opts.hooks?.beforeUpdate?.(input as any, ctx)
    if (modified) input = modified

    const id = updateConfig.getId ? updateConfig.getId(input as any) : (input as any).id
    if (!isUuid(id)) return json({ error: 'Invalid id' }, { status: 400 })

    // Mutation guard registry (multi-guard)
    const updateUserFeatures = await resolveUserFeatures(ctx)
    const { allGuards: updateAllGuards } = collectAndRunGuards(ctx.container, ctx.organizationScope)
    let updateGuardAfterCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []
    if (updateAllGuards.length && ctx.auth.tenantId) {
      const guardResult = await runMutationGuards(updateAllGuards, {
        tenantId: ctx.auth.tenantId,
        organizationId: scopeOrganizationId,
        userId: ctx.auth.sub,
        resourceKind,
        resourceId: id,
        operation: 'update',
        requestMethod: request.method,
        requestHeaders: request.headers,
        mutationPayload: input && typeof input === 'object' ? (input as Record<string, unknown>) : null,
      }, { userFeatures: updateUserFeatures ?? [] })
      if (!guardResult.ok) {
        return json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
      }
      if (guardResult.modifiedPayload && typeof input === 'object' && input) {
        input = updateConfig.schema.parse({ ...input as Record<string, unknown>, ...guardResult.modifiedPayload })
      }
      updateGuardAfterCallbacks = guardResult.afterSuccessCallbacks
    }

    const targetOrgId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
    if (ormCfg.orgField && !targetOrgId) return await organizationRequired()

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    const where: any = buildScopedWhere(
      { [ormCfg.idField!]: id },
      {
        organizationId: ormCfg.orgField ? targetOrgId : undefined,
        organizationIds: ormCfg.orgField ? ctx.organizationIds ?? undefined : undefined,
        tenantId: ormCfg.tenantField ? ctx.auth.tenantId : undefined,
        orgField: ormCfg.orgField,
        tenantField: ormCfg.tenantField,
        softDeleteField: ormCfg.softDeleteField,
      }
    )
    const em = (ctx.container.resolve('em') as EntityManager)
    const writeTenantId = ctx.auth.tenantId!
    const entity = await em.transactional(async () => {
      const updated = await de.updateOrmEntity({
        entity: ormCfg.entity,
        where,
        apply: (e: any) => updateConfig.applyToEntity(e, input as any, ctx),
      })
      if (!updated) return null

      // Custom fields
      if (updateConfig.customFields && (updateConfig.customFields as any).enabled) {
        const cfc = updateConfig.customFields as Exclude<CustomFieldsConfig, false>
        const values = cfc.map
          ? cfc.map(body)
          : (cfc.pickPrefixed ? extractCustomFieldValuesFromPayload(body as Record<string, unknown>) : {})
        if (values && Object.keys(values).length > 0) {
          const de = (ctx.container.resolve('dataEngine') as DataEngine)
          await de.setCustomFields({
            entityId: cfc.entityId as any,
            recordId: String((updated as any)[ormCfg.idField!]),
            organizationId: targetOrgId,
            tenantId: writeTenantId,
            values,
            notify: false,
          })
        }
      }

      return updated
    })
    if (!entity) return json({ error: 'Not found' }, { status: 404 })

    await opts.hooks?.afterUpdate?.(entity, { ...ctx, input: input as any })

    // Guard afterSuccess callbacks (multi)
    if (updateGuardAfterCallbacks.length && ctx.auth.tenantId) {
      await runGuardAfterSuccessCallbacks(updateGuardAfterCallbacks, {
        tenantId: ctx.auth.tenantId, organizationId: scopeOrganizationId, userId: ctx.auth.sub,
        resourceKind, resourceId: id, operation: 'update',
        requestMethod: request.method, requestHeaders: request.headers,
      })
    }

    // Sync after-event (*.updated)
    if (updateLifecycle.afterEventId && ctx.auth.tenantId) {
      const syncAfterSubs = collectSyncSubscribers(getAllSyncSubscribers(), updateLifecycle.afterEventId)
      if (syncAfterSubs.length) {
        const em = ctx.container.resolve('em') as EntityManager
        const syncPayload = buildSyncPayload(
          { eventId: updateLifecycle.afterEventId, entity: updateLifecycle.entity!, operation: 'update', timing: 'after', resourceId: id, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
          { payload: input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined, previousData: updatePreviousData, entityData: snapshotEntity(entity) },
        )
        await runSyncAfterEvent(syncAfterSubs, syncPayload, ctx.container)
      }
    }

    const identifiers = identifierResolver(entity, 'updated')
    de.markOrmEntityChange({
      action: 'updated',
      entity,
      identifiers,
      events: opts.events as CrudEventsConfig | undefined,
      indexer: opts.indexer as CrudIndexerConfig | undefined,
    })
    await de.flushOrmEntityChanges()
    await invalidateCrudCache(ctx.container, resourceKind, identifiers, ctx.auth.tenantId ?? null, 'updated', resourceTargets)
    let payload = updateConfig.response ? updateConfig.response(entity) : { success: true }
    // Name what the request asked for and this endpoint did not write, so the
    // caller can assert on the response instead of re-reading the record.
    if (updateIgnoredFields.length > 0 && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      payload = { ...(payload as Record<string, unknown>), ignoredFields: updateIgnoredFields }
    }
    if (interceptorRequestPayload && payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const afterInterceptors = await applyInterceptorsAfter({
        ctx,
        request,
        method: 'PUT',
        requestPayload: interceptorRequestPayload,
        metadataByInterceptor: interceptorMetadata,
        statusCode: 200,
        body: payload as Record<string, unknown>,
      })
      if (afterInterceptors && !afterInterceptors.ok) {
        return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
      }
      if (afterInterceptors?.ok) {
        const response = json(afterInterceptors.body, { status: 200, headers: afterInterceptors.headers })
        await attachOptimisticLockResponseHeader(response, {
          request,
          container: ctx.container,
          tenantId: ctx.auth.tenantId,
          organizationId: scopeOrganizationId,
          resourceKind,
          resourceId: id,
          entity,
        })
        return response
      }
    }
    const response = json(payload)
    await attachOptimisticLockResponseHeader(response, {
      request,
      container: ctx.container,
      tenantId: ctx.auth.tenantId,
      organizationId: scopeOrganizationId,
      resourceKind,
      resourceId: id,
      entity,
    })
    return response
  }

  async function DELETE(request: Request) {
    try {
      const ctx = await withCtx(request)
      if (!ctx.auth) return json({ error: 'Unauthorized' }, { status: 401 })
      const deleteSelectionRejected = await rejectInvalidOrgSelection(ctx, 'delete')
      if (deleteSelectionRejected) return deleteSelectionRejected
      const emptyScope = await rejectEmptyWriteScope(ctx, 'delete')
      if (emptyScope) return emptyScope
      const useCommand = !!opts.actions?.delete
      const url = new URL(request.url)
      const scopeOrganizationId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
      let interceptorRequestPayload: InterceptorRequest | null = null
      let interceptorMetadata: Record<string, Record<string, unknown> | undefined> = {}

      if (useCommand) {
        const action = opts.actions!.delete!
        const body = await request.json().catch(() => ({}))
        const raw = { body, query: buildQueryParams(url.searchParams) }
        const parsed = action.schema ? action.schema.parse(raw) : raw
        const interceptorInput =
          parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).body && typeof (parsed as Record<string, unknown>).body === 'object'
            ? ((parsed as Record<string, unknown>).body as Record<string, unknown>)
            : body
        const beforeInterceptors = await applyInterceptorsBefore({
          ctx,
          request,
          method: 'DELETE',
          body: interceptorInput,
          query: raw.query,
        })
        if (beforeInterceptors.errorResponse) return beforeInterceptors.errorResponse
        interceptorRequestPayload = beforeInterceptors.requestPayload
        interceptorMetadata = beforeInterceptors.metadataByInterceptor
        const interceptedBody = interceptorRequestPayload.body ?? {}
        const reparsedRaw = {
          body: interceptedBody,
          query: buildQueryParams(url.searchParams),
        }
        const reparsed = action.schema ? action.schema.parse(reparsedRaw) : reparsedRaw
        const input = action.mapInput ? await action.mapInput({ parsed: reparsed, raw: reparsedRaw, ctx }) : reparsed
        const userMetadata = action.metadata ? await action.metadata({ input, parsed: reparsed, raw: reparsedRaw, ctx }) : null
        const commandBus = (ctx.container.resolve('commandBus') as CommandBus)
        const candidateId = normalizeIdentifierValue(
          (input as Record<string, unknown> | null | undefined)?.id
            ?? (raw.query as Record<string, unknown> | null | undefined)?.id
            ?? (raw.body as Record<string, unknown> | null | undefined)?.id
        )

        // Sync before-event (*.deleting) — command path
        const deleteLifecycleCmd = deriveLifecycleEventIds(opts.events as CrudEventsConfig | undefined, 'deleted')
        if (deleteLifecycleCmd.beforeEventId && ctx.auth.tenantId) {
          const syncSubs = collectSyncSubscribers(getAllSyncSubscribers(), deleteLifecycleCmd.beforeEventId)
          if (syncSubs.length) {
            const em = ctx.container.resolve('em') as EntityManager
            const syncPayload = buildSyncPayload(
              { eventId: deleteLifecycleCmd.beforeEventId, entity: deleteLifecycleCmd.entity!, operation: 'delete', timing: 'before', resourceId: candidateId ?? null, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
            )
            const syncResult = await runSyncBeforeEvent(syncSubs, syncPayload, ctx.container)
            if (!syncResult.ok) {
              return json(syncResult.errorBody ?? { error: 'Operation blocked' }, { status: syncResult.errorStatus ?? 422 })
            }
          }
        }

        const deleteUserFeatures = await resolveUserFeatures(ctx)
        const { allGuards: deleteAllGuards } = collectAndRunGuards(ctx.container, ctx.organizationScope)
        let cmdDeleteGuardAfterCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []
        if (deleteAllGuards.length && ctx.auth.tenantId && candidateId) {
          const guardResult = await runMutationGuards(deleteAllGuards, {
            tenantId: ctx.auth.tenantId,
            organizationId: scopeOrganizationId,
            userId: ctx.auth.sub,
            resourceKind,
            resourceId: candidateId,
            operation: 'delete',
            requestMethod: request.method,
            requestHeaders: request.headers,
          }, { userFeatures: deleteUserFeatures ?? [] })
          if (!guardResult.ok) {
            return json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
          }
          cmdDeleteGuardAfterCallbacks = guardResult.afterSuccessCallbacks
        }
        const baseMetadata: CommandLogMetadata = {
          tenantId: ctx.auth?.tenantId ?? null,
          organizationId: ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
          resourceKind,
          context: { cacheAliases: resourceTargets },
        }
        if (candidateId) baseMetadata.resourceId = candidateId
        const metadataToSend = mergeCommandMetadata(baseMetadata, userMetadata)
        const { result, logEntry } = await withRouteIndexerDeclaration(ctx, 'deleted', action.commandId, () =>
          commandBus.execute(action.commandId, { input, ctx, metadata: metadataToSend }),
        )
        const payload = action.response ? action.response({ result, logEntry, ctx, input }) : result
        let resolvedPayload = withCommandResponseReport(await Promise.resolve(payload), input)
        let afterInterceptorHeaders: Record<string, string> | undefined
        if (interceptorRequestPayload && resolvedPayload && typeof resolvedPayload === 'object' && !Array.isArray(resolvedPayload)) {
          const afterInterceptors = await applyInterceptorsAfter({
            ctx,
            request,
            method: 'DELETE',
            requestPayload: interceptorRequestPayload,
            metadataByInterceptor: interceptorMetadata,
            statusCode: action.status ?? 200,
            body: resolvedPayload as Record<string, unknown>,
          })
          if (afterInterceptors && !afterInterceptors.ok) {
            return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
          }
          if (afterInterceptors?.ok) {
            resolvedPayload = afterInterceptors.body
            afterInterceptorHeaders = afterInterceptors.headers
          }
        }
        const status = action.status ?? 200
        const response = json(resolvedPayload, { status, headers: afterInterceptorHeaders })
        attachOperationHeader(response, logEntry)
        if (cmdDeleteGuardAfterCallbacks.length && ctx.auth.tenantId && candidateId) {
          await runGuardAfterSuccessCallbacks(cmdDeleteGuardAfterCallbacks, {
            tenantId: ctx.auth.tenantId,
            organizationId: scopeOrganizationId,
            userId: ctx.auth.sub,
            resourceKind,
            resourceId: candidateId,
            operation: 'delete',
            requestMethod: request.method,
            requestHeaders: request.headers,
          })
        }

        // Sync after-event (*.deleted) — command path
        if (deleteLifecycleCmd.afterEventId && ctx.auth.tenantId) {
          const syncAfterSubs = collectSyncSubscribers(getAllSyncSubscribers(), deleteLifecycleCmd.afterEventId)
          if (syncAfterSubs.length) {
            const em = ctx.container.resolve('em') as EntityManager
            const syncPayload = buildSyncPayload(
              { eventId: deleteLifecycleCmd.afterEventId, entity: deleteLifecycleCmd.entity!, operation: 'delete', timing: 'after', resourceId: candidateId ?? null, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
            )
            await runSyncAfterEvent(syncAfterSubs, syncPayload, ctx.container)
          }
        }

        // Note: side effects are already flushed by CommandBus.execute() via
        // flushCrudSideEffects(). Re-marking the result here would emit a duplicate domain
        // event, so the route does not. The route's `indexer:` declaration still reaches
        // that flush: withRouteIndexerDeclaration() hands it to the data engine as the
        // default for marks the handler makes without one (#5741).
        return response
      }

      const idFrom = opts.del?.idFrom || 'query'
      const id = idFrom === 'query'
        ? url.searchParams.get('id')
        : (await request.json().catch(() => ({}))).id
      if (!isUuid(id)) return json({ error: 'ID is required' }, { status: 400 })
      const beforeInterceptors = await applyInterceptorsBefore({
        ctx,
        request,
        method: 'DELETE',
        body: idFrom === 'query' ? undefined : ({ id } as Record<string, unknown>),
        query: idFrom === 'query' ? buildQueryParams(url.searchParams) : undefined,
      })
      if (beforeInterceptors.errorResponse) return beforeInterceptors.errorResponse
      interceptorRequestPayload = beforeInterceptors.requestPayload
      interceptorMetadata = beforeInterceptors.metadataByInterceptor

      // Sync before-event (*.deleting)
      const deleteLifecycle = deriveLifecycleEventIds(opts.events as CrudEventsConfig | undefined, 'deleted')
      if (deleteLifecycle.beforeEventId && ctx.auth.tenantId) {
        const syncSubs = collectSyncSubscribers(getAllSyncSubscribers(), deleteLifecycle.beforeEventId)
        if (syncSubs.length) {
          const em = ctx.container.resolve('em') as EntityManager
          const syncPayload = buildSyncPayload(
            { eventId: deleteLifecycle.beforeEventId, entity: deleteLifecycle.entity!, operation: 'delete', timing: 'before', resourceId: id, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
          )
          const syncResult = await runSyncBeforeEvent(syncSubs, syncPayload, ctx.container)
          if (!syncResult.ok) {
            return json(syncResult.errorBody ?? { error: 'Operation blocked' }, { status: syncResult.errorStatus ?? 422 })
          }
        }
      }

      await opts.hooks?.beforeDelete?.(id!, ctx)

      // Mutation guard registry (multi-guard)
      const deleteUserFeatures = await resolveUserFeatures(ctx)
      const { allGuards: deleteAllGuards } = collectAndRunGuards(ctx.container, ctx.organizationScope)
      let deleteGuardAfterCallbacks: Array<{ guard: MutationGuard; metadata: Record<string, unknown> | null }> = []
      if (deleteAllGuards.length && ctx.auth.tenantId) {
        const guardResult = await runMutationGuards(deleteAllGuards, {
          tenantId: ctx.auth.tenantId,
          organizationId: scopeOrganizationId,
          userId: ctx.auth.sub,
          resourceKind,
          resourceId: id,
          operation: 'delete',
          requestMethod: request.method,
          requestHeaders: request.headers,
        }, { userFeatures: deleteUserFeatures ?? [] })
        if (!guardResult.ok) {
          return json(guardResult.errorBody ?? { error: 'Operation blocked by guard' }, { status: guardResult.errorStatus ?? 422 })
        }
        deleteGuardAfterCallbacks = guardResult.afterSuccessCallbacks
      }

      const targetOrgId = ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null
      if (ormCfg.orgField && !targetOrgId) return await organizationRequired()

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      const where: any = buildScopedWhere(
        { [ormCfg.idField!]: id },
        {
          organizationId: ormCfg.orgField ? targetOrgId : undefined,
          organizationIds: ormCfg.orgField ? ctx.organizationIds ?? undefined : undefined,
          tenantId: ormCfg.tenantField ? ctx.auth.tenantId : undefined,
          orgField: ormCfg.orgField,
          tenantField: ormCfg.tenantField,
          softDeleteField: ormCfg.softDeleteField,
        }
      )
      const entity = await de.deleteOrmEntity({
        entity: ormCfg.entity,
        where,
        soft: opts.del?.softDelete !== false,
        softDeleteField: ormCfg.softDeleteField ?? undefined,
      })
      if (!entity) return json({ error: 'Not found' }, { status: 404 })
      await opts.hooks?.afterDelete?.(id!, ctx)

      // Guard afterSuccess callbacks (multi)
      if (deleteGuardAfterCallbacks.length && ctx.auth.tenantId) {
        await runGuardAfterSuccessCallbacks(deleteGuardAfterCallbacks, {
          tenantId: ctx.auth.tenantId, organizationId: scopeOrganizationId, userId: ctx.auth.sub,
          resourceKind, resourceId: id, operation: 'delete',
          requestMethod: request.method, requestHeaders: request.headers,
        })
      }

      // Sync after-event (*.deleted)
      if (deleteLifecycle.afterEventId && ctx.auth.tenantId) {
        const syncAfterSubs = collectSyncSubscribers(getAllSyncSubscribers(), deleteLifecycle.afterEventId)
        if (syncAfterSubs.length) {
          const em = ctx.container.resolve('em') as EntityManager
          const syncPayload = buildSyncPayload(
            { eventId: deleteLifecycle.afterEventId, entity: deleteLifecycle.entity!, operation: 'delete', timing: 'after', resourceId: id, userId: ctx.auth.sub, organizationId: scopeOrganizationId, tenantId: ctx.auth.tenantId!, em, request },
            { entityData: snapshotEntity(entity) },
          )
          await runSyncAfterEvent(syncAfterSubs, syncPayload, ctx.container)
        }
      }

      if (entity) {
        const identifiers = identifierResolver(entity, 'deleted')
        de.markOrmEntityChange({
          action: 'deleted',
          entity,
          identifiers,
          events: opts.events as CrudEventsConfig | undefined,
          indexer: opts.indexer as CrudIndexerConfig | undefined,
        })
        await de.flushOrmEntityChanges()
        await invalidateCrudCache(ctx.container, resourceKind, identifiers, ctx.auth.tenantId ?? null, 'deleted', resourceTargets)
      }
      const payload = opts.del?.response ? opts.del.response(id) : { success: true }
      if (interceptorRequestPayload && payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const afterInterceptors = await applyInterceptorsAfter({
          ctx,
          request,
          method: 'DELETE',
          requestPayload: interceptorRequestPayload,
          metadataByInterceptor: interceptorMetadata,
          statusCode: 200,
          body: payload as Record<string, unknown>,
        })
        if (afterInterceptors && !afterInterceptors.ok) {
          return json(afterInterceptors.body, { status: afterInterceptors.statusCode, headers: afterInterceptors.headers })
        }
        if (afterInterceptors?.ok) {
          return json(afterInterceptors.body, { status: 200, headers: afterInterceptors.headers })
        }
      }
      return json(payload)
    } catch (e) {
      return await handleError(e, request, metricResourceKind)
    }
  }

  const route = { metadata, GET, POST, PUT, DELETE }
  if (opts.actions?.create || opts.actions?.update || opts.actions?.delete) {
    const actions: CrudRouteSectionSource['actions'] = {}
    for (const operation of ['create', 'update', 'delete'] as const) {
      const action = opts.actions?.[operation]
      if (!action) continue
      actions[operation] = {
        commandId: action.commandId,
        schema: action.schema,
        status: action.status,
        hasCustomMetadata: Boolean(action.metadata),
        response: action.response,
      }
    }
    rememberCrudRouteSectionSource(route, {
      metadata, orm: ormCfg, actions, resourceKind,
      hasWriteHooks: Boolean(opts.hooks?.aroundCreate || opts.hooks?.beforeCreate || opts.hooks?.afterCreate || opts.hooks?.beforeUpdate
        || opts.hooks?.afterUpdate || opts.hooks?.beforeDelete || opts.hooks?.afterDelete),
      hasCustomIdentifiers: Boolean(opts.resolveIdentifiers),
      requestContext: withCtx,
      hasFacadeOnlyInterceptors(operation, originalPath, facadePath) {
        const method = crudSectionOperationMethods[operation]
        const original = getApiInterceptorsForRoute(originalPath.replace(/^\/+/, ''), method)
        return getApiInterceptorsForRoute(facadePath.replace(/^\/+/, ''), method)
          .some((entry) => (entry.interceptor.before || entry.interceptor.after) && !original.includes(entry))
      },
      async prepareCommand({ operation, raw, directDelete, context: ctx, request, resourceId, readPreviousRecord }) {
        const action = opts.actions?.[operation]
        if (!action || !ctx.auth?.tenantId) throw new Error('[internal] Missing derived CRUD command context')
        const method = crudSectionOperationMethods[operation]
        const orgId = ctx.selectedOrganizationId
        const { sub: userId, tenantId } = ctx.auth
        const em = ctx.container.resolve<EntityManager>('em')
        const inputQuery = operation === 'delete' ? { id: resourceId } : undefined
        const parsed = action.schema ? await action.schema.parseAsync(raw) : raw
        const interceptorBody = operation === 'delete' && !directDelete
          ? isRecord(parsed) && isRecord(parsed.body) ? parsed.body : raw.body
          : parsed
        const intercepted = await applyInterceptorsBefore({
          ctx, request, method, body: isRecord(interceptorBody) ? interceptorBody : undefined,
          query: inputQuery,
        })
        if (intercepted.errorResponse) {
          throw new CrudHttpError(intercepted.errorResponse.status, await intercepted.errorResponse.json())
        }
        if (JSON.stringify(intercepted.requestPayload.query) !== JSON.stringify(inputQuery)) {
          throw new CrudHttpError(409, { error: 'extension_policy_mismatch', code: 'extension_policy_mismatch' })
        }
        const interceptedBody = intercepted.requestPayload.body ?? {}
        const interceptedRaw = operation === 'delete' && !directDelete ? { body: interceptedBody, query: inputQuery } : interceptedBody
        const reparsed = action.schema ? await action.schema.parseAsync(interceptedRaw) : interceptedRaw
        let input = action.mapInput ? await action.mapInput({ parsed: reparsed, raw: interceptedRaw, ctx }) : reparsed
        const eventAction = operation === 'create' ? 'created' : operation === 'update' ? 'updated' : 'deleted'
        const { beforeEventId, afterEventId, entity } = deriveLifecycleEventIds(eventsConfig, eventAction)
        const subscribers = getAllSyncSubscribers()
        const before = beforeEventId ? collectSyncSubscribers(subscribers, beforeEventId) : []
        const after = afterEventId ? collectSyncSubscribers(subscribers, afterEventId) : []
        const previous = operation === 'update' && (before.length || after.length) ? await readPreviousRecord() : null
        if (operation === 'update' && (before.length || after.length) && !previous) {
          throw new CrudHttpError(404, { error: 'not_found' })
        }
        const previousData = snapshotEntity(previous)
        const eventContext = { resourceId, operation, userId, organizationId: orgId, tenantId, em, request, crudFormSectionPolicy: true as const }
        if (beforeEventId && entity && before.length) {
          const beforePayload = buildSyncPayload({ ...eventContext, eventId: beforeEventId, entity, timing: 'before' }, {
            ...(operation !== 'delete' && isRecord(input) ? { payload: input } : {}),
            previousData: snapshotEntity(previousData),
          })
          const outcome = await runSyncBeforeEvent(before, beforePayload, ctx.container)
          if (!outcome.ok) throw new CrudHttpError(outcome.errorStatus ?? 422, outcome.errorBody ?? { error: 'Operation blocked' })
          if (operation !== 'delete' && outcome.modifiedPayload && isRecord(input)) {
            input = { ...input, ...outcome.modifiedPayload }
          }
        }
        return {
          input,
          async afterCommit({ input, resourceId, status, body }) {
            if (afterEventId && entity && after.length) {
              await runSyncAfterEvent(after, buildSyncPayload({
                ...eventContext, resourceId, eventId: afterEventId, entity, timing: 'after',
              }, { payload: operation === 'delete' ? undefined : input, previousData }), ctx.container)
            }
            if (!isRecord(body) || Array.isArray(body)) return null
            return applyInterceptorsAfter({
              ctx, request, method, statusCode: status, body,
              requestPayload: intercepted.requestPayload, metadataByInterceptor: intercepted.metadataByInterceptor,
            })
          },
        }
      },
      attachCommittedOperation: attachOperationHeader,
      async execute(operation, input, ctx) {
        const action = actions[operation]
        if (!action) throw new Error('[internal] Missing derived CRUD command')
        const event = operation === 'create' ? 'created' : operation === 'update' ? 'updated' : 'deleted'
        const commandBus = ctx.container.resolve<CommandBus>('commandBus')
        return withRouteIndexerDeclaration(ctx, event, action.commandId, () =>
          commandBus.execute(action.commandId, {
            input,
            ctx,
            metadata: {
              tenantId: ctx.auth?.tenantId ?? null,
              organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
              resourceKind,
              context: { cacheAliases: resourceTargets },
            },
          }),
        )
      },
    })
  }
  return route
}
