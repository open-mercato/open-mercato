import { dashboardRangeDays, isoDateToUtcMs, MAX_DASHBOARD_DATE_RANGE_DAYS } from '@open-mercato/shared/modules/dashboard/dateRange'
import { isEncryptedReadEnabled } from '@open-mercato/shared/lib/encryption/readGate'
import { hasRoutedReadsInScope } from '@open-mercato/shared/lib/db/read-routing'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { createHash } from 'node:crypto'
import { decryptEntityFieldWithAesGcm, decryptWithAesGcm, isEncryptedPayloadShape, parseEncryptedPayload, type AesGcmAadContext } from '@open-mercato/shared/lib/encryption/aes'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { resolveEntityIdFromMetadata } from '@open-mercato/shared/lib/encryption/entityIds'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import {
  type DateRange,
  type DateRangePreset,
  resolveDateRange,
  getPreviousPeriod,
  calculatePercentageChange,
  determineChangeDirection,
  isValidDateRangePreset,
} from '@open-mercato/ui/backend/date-range'
import { parseDecryptedFieldValue } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import {
  type AggregateFunction,
  type DateGranularity,
  type GroupSort,
  buildAggregationQuery,
  buildDistinctCurrencyQuery,
  buildGroupSourceRowsQuery,
  resolveGroupExpression,
  resolveWidgetGroupLimit,
} from '../lib/aggregations'
import {
  type ExactDecimal,
  EXACT_DECIMAL_ZERO,
  addExactDecimal,
  compareExactDecimal,
  exactDecimalToNumber,
  parseExactDecimal,
} from '../lib/exactDecimal'
import {
  DeclaredFilterError,
  resolveDeclaredFilters,
  type DeclaredCondition,
  type FieldFilterInput,
  type ViewFilterInput,
} from '../lib/declaredFilters'
import {
  assertSafeIdentifier,
  hasOwnProperty,
  isSafeIdentifier,
  readOwnProperty,
} from '../lib/identifiers'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { checkFeatureSetsWithLegacy } from '@open-mercato/shared/security/featurePolicy'
import type { AnalyticsRegistry } from './analyticsRegistry'
import type { BaseCurrencyResolver } from '../lib/optionalBaseCurrency'
import { resolveEntityApprovedOrganizationScope } from '../lib/widgetDataBatch'
import { compileRowAccessPredicatePositional, type RecordReadGuard } from '@open-mercato/shared/lib/access/route'

const logger = createLogger('dashboards').child({ component: 'widget-data-service' })

const WIDGET_DATA_CACHE_TTL = 120_000
const WIDGET_DATA_SEGMENT_TTL = 86_400_000
const WIDGET_DATA_SEGMENT_KEY = 'widget-data:__segment__'

/**
 * Encrypted group sources cannot be grouped by the database, so the rows are scanned and
 * aggregated in application code. The cap keeps that scan bounded; overflowing it fails loudly
 * instead of charting a silently truncated result (#4622).
 */
const ENCRYPTED_GROUP_SCAN_LIMIT = 20_000

const GROUP_KEY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class WidgetDataValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WidgetDataValidationError'
  }
}

/**
 * Raised when the caller does not hold the target entity type's required RBAC features.
 * Enforced inside `WidgetDataService.fetchWidgetData()` before cache reads and SQL execution.
 */
export class WidgetDataForbiddenError extends Error {
  constructor(message = 'Forbidden') {
    super(message)
    this.name = 'WidgetDataForbiddenError'
  }
}

export class WidgetDataScanLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WidgetDataScanLimitError'
  }
}

/**
 * Raised when encryption is configured but the group source cannot currently be resolved — an
 * unhealthy KMS, an unreadable encryption map, or a missing tenant DEK. Grouping would either read
 * ciphertext in SQL or silently collapse every encrypted row into "Unknown", so the request fails
 * closed instead (#4622).
 */
export class WidgetDataEncryptionUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WidgetDataEncryptionUnavailableError'
  }
}

type EncryptedGroupSource = {
  entityId: string
  dbColumn: string
  jsonPath: string | null
}

function isPresetDateRange(dateRange: NonNullable<WidgetDataRequest['dateRange']>): dateRange is { field: string; preset: DateRangePreset } {
  return 'preset' in dateRange
}

function daysInclusive(from: string, to: string): number | null {
  const fromTime = isoDateToUtcMs(from)
  const toTime = isoDateToUtcMs(to)
  if (fromTime === null || toTime === null || fromTime > toTime) return null
  return dashboardRangeDays(fromTime, toTime)
}

function resolveCustomDateRange(from: string, to: string): DateRange {
  return {
    start: new Date(`${from}T00:00:00.000Z`),
    end: new Date(`${to}T23:59:59.999Z`),
  }
}

/**
 * Encryption maps may register a field in either casing (`findKey` in the encryption service
 * accepts both), so match the analytics column tolerantly rather than by exact snake_case.
 */
function matchesColumn(fieldName: string, dbColumn: string): boolean {
  const normalize = (value: string) => value.replace(/_/g, '').toLowerCase()
  return normalize(fieldName) === normalize(dbColumn)
}

function readJsonPath(value: unknown, path: string): unknown {
  let current = value
  for (const part of path.split('.')) {
    if (current === null || typeof current !== 'object') return null
    if (!hasOwnProperty(current, part)) return null
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

/**
 * Running aggregate state for one group. Values are folded in as they are scanned — the bucket
 * never holds the row set — so the scan cost stays linear and independent of the row cap.
 */
type GroupBucket = {
  /** Rows with a non-null metric column, mirroring SQL `COUNT(column)`. */
  count: number
  /** Rows whose metric parsed as a decimal, mirroring the row set SQL aggregates operate on. */
  numericCount: number
  /** Exact running sum, so money never accumulates in binary floating point. */
  sum: ExactDecimal
  min: ExactDecimal | null
  max: ExactDecimal | null
}

function createGroupBucket(): GroupBucket {
  return { count: 0, numericCount: 0, sum: EXACT_DECIMAL_ZERO, min: null, max: null }
}

function foldMetricValue(bucket: GroupBucket, value: ExactDecimal): void {
  bucket.numericCount += 1
  bucket.sum = addExactDecimal(bucket.sum, value)
  if (bucket.min === null || compareExactDecimal(value, bucket.min) < 0) bucket.min = value
  if (bucket.max === null || compareExactDecimal(value, bucket.max) > 0) bucket.max = value
}

/**
 * Mirrors the SQL semantics of `buildAggregateExpression` for application-side aggregation. That
 * expression wraps `SUM`/`AVG` in `COALESCE(..., 0)`, so an empty value set aggregates to `0` on
 * both paths, while the uncoalesced `MIN`/`MAX` keep PostgreSQL's `NULL`. An encrypted group source
 * must not report a different value than the same data would report in plaintext (#4622).
 */
function aggregateBucket(aggregate: AggregateFunction, bucket: GroupBucket): number | null {
  switch (aggregate) {
    case 'count':
      return bucket.count
    case 'sum':
      return bucket.numericCount === 0 ? 0 : exactDecimalToNumber(bucket.sum)
    case 'avg':
      return bucket.numericCount === 0 ? 0 : exactDecimalToNumber(bucket.sum) / bucket.numericCount
    case 'min':
      return bucket.min === null ? null : exactDecimalToNumber(bucket.min)
    case 'max':
      return bucket.max === null ? null : exactDecimalToNumber(bucket.max)
    default:
      return bucket.count
  }
}

/**
 * Mirrors the SQL path's `ORDER BY value DESC NULLS LAST`. PostgreSQL defaults DESC to NULLS FIRST,
 * which would let empty buckets displace real ones under a group limit, so both paths state the
 * policy explicitly: highest value first, buckets without a value last.
 */
function compareWidgetDataItemsByValueDesc(
  left: { value: number | null },
  right: { value: number | null },
): number {
  if (left.value === null && right.value === null) return 0
  if (left.value === null) return 1
  if (right.value === null) return -1
  return right.value - left.value
}

function compareWidgetDataItemsByValueAsc(
  left: { value: number | null },
  right: { value: number | null },
): number {
  if (left.value === null && right.value === null) return 0
  if (left.value === null) return 1
  if (right.value === null) return -1
  return left.value - right.value
}

function groupItemLabel(item: WidgetDataItem): string {
  if (item.groupLabel) return item.groupLabel
  return item.groupKey === null || item.groupKey === undefined ? '' : String(item.groupKey)
}

function sortGroupsByLabel(data: WidgetDataItem[], direction: GroupSort['direction']): WidgetDataItem[] {
  const factor = direction === 'asc' ? 1 : -1
  return [...data].sort((left, right) => factor * groupItemLabel(left).localeCompare(groupItemLabel(right)))
}

export type WidgetDataRequest = {
  entityType: string
  authorizationPredicate?: { sql: string; params: unknown[] }
  metric: {
    field: string
    aggregate: AggregateFunction
  }
  groupBy?: {
    field: string
    granularity?: DateGranularity
    limit?: number
    resolveLabels?: boolean
    sort?: GroupSort
  }
  filters?: Array<{
    field: string
    operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'not_in' | 'is_null' | 'is_not_null'
    value?: unknown
  }>
  /** Dashboard view filters, matched to the entity's declared filter fields by dimension. */
  viewFilters?: ViewFilterInput[]
  /** Dashboard block filters on the entity's declared filter fields. */
  fieldFilters?: FieldFilterInput[]
  dateRange?: {
    field: string
    preset: DateRangePreset
  } | {
    field: string
    from: string
    to: string
  }
  comparison?: {
    type: 'previous_period' | 'previous_year'
  }
}

export type WidgetDataItem = {
  groupKey: unknown
  groupLabel?: string
  value: number | null
}

type WidgetQueryResult = { value: number | null; data: WidgetDataItem[]; truncated?: boolean }

export type WidgetDataResponse = {
  value: number | null
  data: WidgetDataItem[]
  comparison?: {
    value: number | null
    change: number
    direction: 'up' | 'down' | 'unchanged'
  }
  metadata: {
    fetchedAt: string
    recordCount: number
    truncated?: boolean
    currency?: string | null
  }
  /** Dimensions of view filters the entity has no filter field for; the result is not narrowed by them. */
  skippedViewFilters?: string[]
}

export type WidgetDataScope = {
  tenantId: string
  organizationIds?: string[]
  /** The tenant's configured first day of the week for week presets; unset keeps Monday. */
  weekStartsOn?: 0 | 1 | 2 | 3 | 4 | 5 | 6
  actorUserId?: string
  cachePartitionKey?: string
}

export function buildWidgetDataCachePartitionKey(input: {
  actorUserId?: string | null
  userFeatures?: readonly string[] | null
  isSuperAdmin?: boolean | null
}): string {
  const normalizedFeatures = Array.isArray(input.userFeatures)
    ? [...new Set(input.userFeatures)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : []
  return createHash('sha256')
    .update(JSON.stringify({
      actorUserId: input.actorUserId ?? null,
      isSuperAdmin: Boolean(input.isSuperAdmin),
      userFeatures: normalizedFeatures,
    }))
    .digest('hex')
    .slice(0, 16)
}

export type WidgetDataFeatureAccess =
  | {
      /** Checks whether the caller holds every feature in `features` (must respect RBAC wildcard matching and overrides). */
      checkFeatures: (features: string[]) => boolean | Promise<boolean>
    }
  | {
      /** Enforces entity `requiredFeatures` (including legacy feature sets and multi-org narrowing) via `rbacService`. */
      rbacService: Pick<RbacService, 'userHasAllFeatures'> & Partial<Pick<RbacService, 'resolveFeatureOrganizationAccess'>>
      subject: string
      rbacOrganizationId?: string | null
    }

export type WidgetDataServiceOptions = {
  em: EntityManager
  scope: WidgetDataScope
  registry: AnalyticsRegistry
  cache?: CacheStrategy
  baseCurrencyResolver?: BaseCurrencyResolver
  recordAccess?: RecordReadGuard
  /**
   * Optional entity-level RBAC enforcement executed inside `fetchWidgetData()` before
   * cache reads, record-access hooks, and SQL execution. Omitting this preserves
   * backward compatibility for trusted internal callers that enforce access elsewhere.
   */
  featureAccess?: WidgetDataFeatureAccess
}

export class WidgetDataService {
  private em: EntityManager
  private scope: WidgetDataScope
  private registry: AnalyticsRegistry
  private cache?: CacheStrategy
  private baseCurrencyResolver?: BaseCurrencyResolver
  private baseCurrencyPromise?: Promise<string | null>
  private recordAccess?: RecordReadGuard
  private featureAccess?: WidgetDataFeatureAccess

  constructor(options: WidgetDataServiceOptions) {
    this.em = options.em
    this.scope = options.scope
    this.registry = options.registry
    this.cache = options.cache
    this.baseCurrencyResolver = options.baseCurrencyResolver
    this.recordAccess = options.recordAccess
    this.featureAccess = options.featureAccess
  }

  private async assertEntityFeatureAccess(entityType: string): Promise<WidgetDataScope> {
    const featureAccess = this.featureAccess
    if (!featureAccess) return this.scope

    const requiredFeatures = this.registry.getRequiredFeatures(entityType)
    if (!requiredFeatures) {
      throw new WidgetDataForbiddenError()
    }
    if (requiredFeatures.length === 0) {
      return this.scope
    }

    const legacyFeatureSets = this.registry.getLegacyRequiredFeatures?.(entityType)

    if ('checkFeatures' in featureAccess) {
      if (typeof featureAccess.checkFeatures !== 'function') {
        throw new WidgetDataForbiddenError()
      }
      if (Array.isArray(this.scope.organizationIds) && this.scope.organizationIds.length === 0) {
        throw new WidgetDataForbiddenError()
      }
      const allowed = await checkFeatureSetsWithLegacy(
        requiredFeatures,
        legacyFeatureSets,
        (features) => featureAccess.checkFeatures(features),
      )
      if (!allowed) {
        throw new WidgetDataForbiddenError()
      }
      return this.scope
    }

    if (!featureAccess.rbacService || typeof featureAccess.rbacService.userHasAllFeatures !== 'function') {
      throw new WidgetDataForbiddenError()
    }
    if (typeof featureAccess.subject !== 'string' || !featureAccess.subject.trim()) {
      throw new WidgetDataForbiddenError()
    }
    if (typeof this.scope.tenantId !== 'string' || !this.scope.tenantId.trim()) {
      throw new WidgetDataForbiddenError()
    }

    const rbacOrganizationId =
      featureAccess.rbacOrganizationId !== undefined
        ? featureAccess.rbacOrganizationId
        : this.resolveOrganizationId()
    const entityOrgAccess = await resolveEntityApprovedOrganizationScope({
      em: this.em,
      rbacService: featureAccess.rbacService,
      subject: featureAccess.subject,
      tenantId: this.scope.tenantId,
      organizationIds: this.scope.organizationIds,
      rbacOrganizationId,
      requiredFeatures,
      legacyFeatureSets,
    })
    if (!entityOrgAccess.allowed) {
      throw new WidgetDataForbiddenError()
    }

    const sameOrgs =
      entityOrgAccess.organizationIds === this.scope.organizationIds
      || (Array.isArray(entityOrgAccess.organizationIds)
        && Array.isArray(this.scope.organizationIds)
        && entityOrgAccess.organizationIds.length === this.scope.organizationIds.length
        && entityOrgAccess.organizationIds.every((id, index) => id === this.scope.organizationIds?.[index]))
    return sameOrgs ? this.scope : { ...this.scope, organizationIds: entityOrgAccess.organizationIds }
  }

  private resolveRecordEntityId(entityType: string): string | null {
    const declared = readOwnProperty(this.registry.getEntityConfig(entityType), 'recordEntityId')
    if (typeof declared === 'string' && declared.length > 0) return declared
    const tableName = readOwnProperty(this.registry.getEntityTypeConfig(entityType), 'tableName')
    return typeof tableName === 'string' && tableName ? this.resolveEncryptionEntityId(tableName) : null
  }

  private async applyRecordAccess(request: WidgetDataRequest): Promise<WidgetDataRequest | null> {
    const recordAccess = this.recordAccess
    if (!recordAccess?.isActive) return request
    const entityId = this.resolveRecordEntityId(request.entityType)
    if (!entityId) return null
    const decision = await recordAccess.decision(entityId)
    if (decision.kind === 'unrestricted') return request
    if (decision.kind === 'deny') return null
    const tableName = assertSafeIdentifier(
      readOwnProperty(this.registry.getEntityTypeConfig(request.entityType), 'tableName'),
      'table name',
    )
    const predicate = await recordAccess.rowPredicate(entityId, tableName)
    if (!predicate) return request
    const fragment = compileRowAccessPredicatePositional(predicate, this.em.getKysely())
    const existing = request.authorizationPredicate
    return {
      ...request,
      authorizationPredicate: existing
        ? { sql: `(${existing.sql}) AND (${fragment.sql})`, params: [...existing.params, ...fragment.parameters] }
        : { sql: fragment.sql, params: fragment.parameters },
    }
  }

  private async filterReadableLabelIds(table: string, ids: string[]): Promise<string[]> {
    const recordAccess = this.recordAccess
    if (!recordAccess?.isActive || ids.length === 0) return ids
    const entityId = this.resolveEncryptionEntityId(table)
    if (!entityId) return ids
    return recordAccess.filterIds(entityId, ids)
  }

  private resolveCache(): CacheStrategy | undefined {
    return this.recordAccess?.isActive ? undefined : this.cache
  }

  private buildCacheKey(request: WidgetDataRequest, scope: WidgetDataScope = this.scope): string {
    const hash = createHash('sha256')
    const cacheScope = {
      tenantId: scope.tenantId,
      organizationIds: scope.organizationIds,
      actorUserId: scope.actorUserId ?? null,
      cachePartitionKey: scope.cachePartitionKey ?? null,
      weekStartsOn: scope.weekStartsOn,
    }
    hash.update(JSON.stringify({ request, scope: cacheScope }))
    return `widget-data:v4:${hash.digest('hex').slice(0, 16)}`
  }

  private getCacheTags(entityType: string): string[] {
    return ['widget-data', `widget-data:${entityType}`]
  }

  private resolveDeclared(request: WidgetDataRequest): { conditions: DeclaredCondition[]; skippedViewFilters: string[] } {
    try {
      return resolveDeclaredFilters(this.registry, request.entityType, {
        viewFilters: request.viewFilters,
        fieldFilters: request.fieldFilters,
      })
    } catch (err) {
      if (err instanceof DeclaredFilterError) throw new WidgetDataValidationError(err.message)
      throw err
    }
  }

  async fetchWidgetData(requested: WidgetDataRequest): Promise<WidgetDataResponse> {
    if (!this.registry.isValidEntityType(requested.entityType)) {
      throw new WidgetDataValidationError(`Invalid entity type: ${requested.entityType}`)
    }

    const scope = await this.assertEntityFeatureAccess(requested.entityType)

    this.validateRequest(requested)

    const request = await this.applyRecordAccess(requested)
    if (!request) {
      return {
        value: null,
        data: [],
        metadata: { fetchedAt: new Date().toISOString(), recordCount: 0, currency: null },
      }
    }
    const declared = this.resolveDeclared(request)

    const cache = this.resolveCache()
    if (cache) {
      const cacheKey = this.buildCacheKey(request, scope)
      try {
        const cached = await cache.get(cacheKey)
        if (cached && typeof cached === 'object' && 'value' in (cached as object)) {
          return cached as WidgetDataResponse
        }
      } catch {
      }
    }

    const now = new Date()
    let dateRangeResolved: { start: Date; end: Date } | undefined
    let comparisonRange: { start: Date; end: Date } | undefined

    if (request.dateRange) {
      dateRangeResolved = isPresetDateRange(request.dateRange)
        ? resolveDateRange(request.dateRange.preset, now, { weekStartsOn: scope.weekStartsOn })
        : resolveCustomDateRange(request.dateRange.from, request.dateRange.to)
      if (request.comparison) {
        if (request.comparison.type === 'previous_year') {
          comparisonRange = getPreviousPeriod(dateRangeResolved, 'previous_year')
        } else {
          comparisonRange = isPresetDateRange(request.dateRange)
            ? getPreviousPeriod(dateRangeResolved, request.dateRange.preset)
            : getPreviousPeriod(dateRangeResolved, 'previous_period')
        }
      }
    }

    const shouldFetchComparison = Boolean(comparisonRange && request.dateRange)

    const aggregatedRanges =
      shouldFetchComparison && comparisonRange ? [dateRangeResolved, comparisonRange] : [dateRangeResolved]

    const [mainResult, comparisonResult, currency] = await Promise.all([
      this.executeQuery(request, declared.conditions, dateRangeResolved, scope),
      shouldFetchComparison && comparisonRange
        ? this.executeQuery(request, declared.conditions, comparisonRange, scope)
        : Promise.resolve(undefined),
      this.resolveCurrencyLabel(request, declared.conditions, aggregatedRanges, scope),
    ])

    const response: WidgetDataResponse = {
      value: mainResult.value,
      data: mainResult.data,
      metadata: {
        fetchedAt: now.toISOString(),
        recordCount: mainResult.data.length || (mainResult.value !== null ? 1 : 0),
        ...(mainResult.truncated ? { truncated: true } : {}),
        currency,
      },
    }

    if (declared.skippedViewFilters.length > 0) {
      response.skippedViewFilters = declared.skippedViewFilters
    }

    if (comparisonResult && mainResult.value !== null && comparisonResult.value !== null) {
      response.comparison = {
        value: comparisonResult.value,
        change: calculatePercentageChange(mainResult.value, comparisonResult.value),
        direction: determineChangeDirection(mainResult.value, comparisonResult.value),
      }
    }

    if (cache && !hasRoutedReadsInScope()) {
      const cacheKey = this.buildCacheKey(request, scope)
      const tags = this.getCacheTags(request.entityType)
      try {
        await cache.set(cacheKey, response, { ttl: WIDGET_DATA_CACHE_TTL, tags })
        await cache.set(
          WIDGET_DATA_SEGMENT_KEY,
          { updatedAt: response.metadata.fetchedAt },
          { ttl: WIDGET_DATA_SEGMENT_TTL, tags: ['widget-data'] },
        )
      } catch {
      }
    }

    return response
  }

  /**
   * Resolves the currency the response may be labelled with. The base currency of the
   * scope is only half the answer: it describes how the organizations are configured, not
   * what the aggregated rows are actually denominated in. A PLN-based organization holding
   * both PLN and EUR orders would otherwise sum them and present the total as PLN (#4676),
   * so the base currency survives only when every aggregated row carries exactly that code.
   *
   * The check is deliberately conservative — anything it cannot prove resolves to `null`
   * and the widgets render an explicitly unlabelled number, which is recoverable, while a
   * confident wrong label is not.
   */
  private async resolveCurrencyLabel(
    request: WidgetDataRequest,
    declaredConditions: DeclaredCondition[],
    aggregatedRanges: Array<{ start: Date; end: Date } | undefined>,
    scope: WidgetDataScope = this.scope,
  ): Promise<string | null> {
    const baseCurrency = await this.resolveBaseCurrency(scope)
    if (!baseCurrency) return null

    try {
      for (const range of aggregatedRanges) {
        const uniform = await this.rowsShareCurrency(request, declaredConditions, range, baseCurrency, scope)
        if (!uniform) return null
      }
      return baseCurrency
    } catch (err) {
      logger.warn('Row-currency uniformity check failed; leaving the amount unlabelled', {
        err,
        entityType: request.entityType,
      })
      return null
    }
  }

  /**
   * Reads the distinct per-row currencies of the rows one aggregation range would sum.
   * Entities that declare no `currencyField` carry no per-row currency to contradict the
   * base one, so they pass. An empty range has nothing to mislabel and also passes.
   *
   * A missing currency cannot prove the row uses the scope's base currency, so it fails
   * closed just like a conflicting code. An empty range has no row to mislabel and passes.
   */
  private async rowsShareCurrency(
    request: WidgetDataRequest,
    declaredConditions: DeclaredCondition[],
    dateRange: { start: Date; end: Date } | undefined,
    expectedCode: string,
    scope: WidgetDataScope = this.scope,
  ): Promise<boolean> {
    const query = buildDistinctCurrencyQuery({
      entityType: request.entityType,
      dateRange: dateRange && request.dateRange ? { field: request.dateRange.field, ...dateRange } : undefined,
      filters: request.filters,
      declaredConditions,
      authorizationPredicate: request.authorizationPredicate,
      scope,
      registry: this.registry,
    })

    if (!query) return true

    const rows = await this.em.getConnection('read').execute(query.sql, query.params)
    const resultRows = (Array.isArray(rows) ? rows : []) as Array<Record<string, unknown>>

    const recordedCodes = new Set<string>()
    for (const row of resultRows) {
      const code = typeof row.code === 'string' ? row.code.trim().toUpperCase() : ''
      if (!code) return false
      recordedCodes.add(code)
    }

    if (recordedCodes.size === 0) return true
    if (recordedCodes.size > 1) return false
    return recordedCodes.has(expectedCode)
  }

  /**
   * Resolves the base currency of the current scope so money widgets can label amounts
   * with the tenant's own currency instead of a hard-coded default (#4620). The lookup
   * is soft: a scope spanning organizations with different base currencies, a missing
   * base currency, or an unavailable currencies module all resolve to `null`, and the
   * widgets then render unlabelled numbers rather than a wrong currency.
   */
  private resolveBaseCurrency(scope: WidgetDataScope = this.scope): Promise<string | null> {
    const resolve = () => {
      const organizationIds = [...new Set(scope.organizationIds ?? [])]
      if (!this.baseCurrencyResolver || organizationIds.length === 0) {
        return Promise.resolve(null)
      }
      return this.baseCurrencyResolver
        .resolveBaseCurrency({ tenantId: scope.tenantId, organizationIds })
        .then((result) => result.status === 'resolved' ? result.code : null)
        .catch(() => null)
    }
    if (scope !== this.scope) return resolve()
    if (!this.baseCurrencyPromise) {
      this.baseCurrencyPromise = resolve()
    }
    return this.baseCurrencyPromise
  }

  private validateRequest(request: WidgetDataRequest): void {
    if (!this.registry.isValidEntityType(request.entityType)) {
      throw new WidgetDataValidationError(`Invalid entity type: ${request.entityType}`)
    }

    const entityConfig = this.registry.getEntityTypeConfig(request.entityType)
    if (entityConfig) {
      assertSafeIdentifier(readOwnProperty(entityConfig, 'tableName'), 'table name')
      const schema = readOwnProperty(entityConfig, 'schema')
      if (schema !== undefined) {
        assertSafeIdentifier(schema, 'schema name')
      }
      const currencyField = readOwnProperty(entityConfig, 'currencyField')
      if (typeof currencyField === 'string' && currencyField.length > 0) {
        const currencyMapping = this.registry.getFieldMapping(request.entityType, currencyField)
        if (currencyMapping) {
          assertSafeIdentifier(readOwnProperty(currencyMapping, 'dbColumn'), 'currency column')
        }
      }
    }

    if (!request.metric?.field || !request.metric?.aggregate) {
      throw new WidgetDataValidationError('Metric field and aggregate are required')
    }

    const metricMapping = this.registry.getFieldMapping(request.entityType, request.metric.field)
    if (!metricMapping) {
      throw new WidgetDataValidationError(
        `Invalid metric field: ${request.metric.field} for entity type: ${request.entityType}`
      )
    }
    assertSafeIdentifier(readOwnProperty(metricMapping, 'dbColumn'), 'column name')

    const validAggregates: AggregateFunction[] = ['count', 'sum', 'avg', 'min', 'max']
    if (!validAggregates.includes(request.metric.aggregate)) {
      throw new WidgetDataValidationError(`Invalid aggregate function: ${request.metric.aggregate}`)
    }

    if (request.dateRange) {
      if (isPresetDateRange(request.dateRange)) {
        if (!isValidDateRangePreset(request.dateRange.preset)) {
          throw new WidgetDataValidationError(`Invalid date range preset: ${request.dateRange.preset}`)
        }
      } else {
        const rangeDays = daysInclusive(request.dateRange.from, request.dateRange.to)
        if (rangeDays === null) {
          throw new WidgetDataValidationError('Invalid custom date range')
        }
        if (rangeDays > MAX_DASHBOARD_DATE_RANGE_DAYS) {
          throw new WidgetDataValidationError('Custom date range must not exceed 366 days')
        }
      }
      const dateMapping = this.registry.getFieldMapping(request.entityType, request.dateRange.field)
      if (dateMapping) {
        assertSafeIdentifier(readOwnProperty(dateMapping, 'dbColumn'), 'column name')
      }
    }

    if (request.filters) {
      for (const filter of request.filters) {
        const filterMapping = this.registry.getFieldMapping(request.entityType, filter.field)
        if (filterMapping) {
          assertSafeIdentifier(readOwnProperty(filterMapping, 'dbColumn'), 'column name')
        }
      }
    }

    if (request.groupBy) {
      const groupMapping = this.registry.getFieldMapping(request.entityType, request.groupBy.field)
      if (!groupMapping) {
        const [baseField, ...pathParts] = request.groupBy.field.split('.')
        const baseMapping = this.registry.getFieldMapping(request.entityType, baseField)
        if (
          !baseMapping
          || readOwnProperty(baseMapping, 'type') !== 'jsonb'
          || pathParts.length === 0
          || !pathParts.every((part) => isSafeIdentifier(part))
        ) {
          throw new WidgetDataValidationError(`Invalid groupBy field: ${request.groupBy.field}`)
        }
        assertSafeIdentifier(readOwnProperty(baseMapping, 'dbColumn'), 'column name')
      } else {
        if (groupMapping.encrypted) {
          throw new WidgetDataValidationError(`Cannot group by encrypted field: ${request.groupBy.field}`)
        }
        assertSafeIdentifier(readOwnProperty(groupMapping, 'dbColumn'), 'column name')
      }

      if (request.groupBy.resolveLabels) {
        const labelConfig = this.registry.getLabelResolverConfig(request.entityType, request.groupBy.field)
        if (labelConfig) {
          assertSafeIdentifier(readOwnProperty(labelConfig, 'table'), 'table name')
          assertSafeIdentifier(readOwnProperty(labelConfig, 'idColumn'), 'id column')
          assertSafeIdentifier(readOwnProperty(labelConfig, 'labelColumn'), 'label column')
        }
      }
    }
  }

  private async executeQuery(
    request: WidgetDataRequest,
    declaredConditions: DeclaredCondition[],
    dateRange?: { start: Date; end: Date },
    scope: WidgetDataScope = this.scope,
  ): Promise<WidgetQueryResult> {
    if (request.groupBy) {
      const encryptedSource = await this.resolveEncryptedGroupSource(request.entityType, request.groupBy, scope)
      if (encryptedSource) {
        return this.executeEncryptedGroupQuery(request, declaredConditions, request.groupBy, encryptedSource, dateRange, scope)
      }
    }

    const query = buildAggregationQuery({
      entityType: request.entityType,
      metric: request.metric,
      groupBy: request.groupBy,
      weekStartsOn: scope.weekStartsOn,
      dateRange: dateRange && request.dateRange ? { field: request.dateRange.field, ...dateRange } : undefined,
      filters: request.filters,
      declaredConditions,
      authorizationPredicate: request.authorizationPredicate,
      scope,
      registry: this.registry,
    })

    if (!query) {
      throw new Error('Failed to build aggregation query')
    }

    const rows = await this.em.getConnection('read').execute(query.sql, query.params)
    const results = Array.isArray(rows) ? rows : []

    if (request.groupBy) {
      const data: WidgetDataItem[] = results.map((row: Record<string, unknown>) => ({
        groupKey: row.group_key,
        value: row.value !== null ? Number(row.value) : null,
      }))

      return this.finishGroupedQuery(request, declaredConditions, request.groupBy, data, dateRange, scope)
    }

    const singleValue = results[0]?.value !== undefined ? Number(results[0].value) : null
    return { value: singleValue, data: [] }
  }

  /**
   * Reports the encrypted column a groupBy field reads from, or null when the source is stored in
   * plaintext and can be grouped by the database. Grouping over an encrypted column in SQL buckets
   * ciphertext and renders it to the user (#4622).
   */
  private async resolveEncryptedGroupSource(
    entityType: string,
    groupBy: NonNullable<WidgetDataRequest['groupBy']>,
    scope: WidgetDataScope = this.scope,
  ): Promise<EncryptedGroupSource | null> {
    // Encryption is not configured for this deployment, so no column can hold ciphertext and the
    // database may group the source directly.
    if (!isTenantDataEncryptionEnabled()) return null

    const resolved = resolveGroupExpression(this.registry, entityType, groupBy)
    if (!resolved) return null

    const tableName = readOwnProperty(this.registry.getEntityTypeConfig(entityType), 'tableName')
    if (typeof tableName !== 'string' || !tableName) return null

    // Without an encryption entity id the table is outside the encryption map entirely, which is
    // the same state the encrypting subscriber sees when it skips the row.
    const entityId = this.resolveEncryptionEntityId(tableName)
    if (!entityId) return null

    const encryptionService = resolveTenantEncryptionService(this.em)
    if (!encryptionService) {
      throw new WidgetDataEncryptionUnavailableError(
        `Cannot determine whether ${groupBy.field} is encrypted: encryption service unavailable`,
      )
    }

    const organizationId = this.resolveOrganizationId(scope)
    let encryptedFields: string[]
    try {
      // Deliberately independent of KMS health: the map describes how the rows were written, and
      // an unhealthy KMS must not be read as "this column is plaintext" (#4622).
      encryptedFields = await encryptionService.getEncryptedFieldNames(
        entityId,
        scope.tenantId,
        organizationId,
        { ignoreRuntimeHealth: true },
      )
    } catch (err) {
      logger.error('Failed to resolve encrypted fields for widget grouping', { err, entityId, entityType })
      throw new WidgetDataEncryptionUnavailableError(
        `Cannot determine whether ${groupBy.field} is encrypted: encryption map lookup failed`,
      )
    }

    if (!encryptedFields.some((field) => matchesColumn(field, resolved.dbColumn))) return null

    if (resolved.jsonPath === null && groupBy.granularity) {
      throw new WidgetDataValidationError(
        `Cannot group encrypted field by granularity: ${groupBy.field}`,
      )
    }

    return { entityId, dbColumn: resolved.dbColumn, jsonPath: resolved.jsonPath }
  }

  private isTimeSeriesGroup(request: WidgetDataRequest): boolean {
    if (!request.groupBy?.granularity) return false
    return this.registry.getFieldMapping(request.entityType, request.groupBy.field)?.type === 'timestamp'
  }

  /**
   * Aggregates an encrypted group source in application code: rows are scanned, the group column is
   * decrypted, and only the resulting plaintext keys are grouped. Values that cannot be decrypted
   * collapse into the null ("Unknown") bucket so ciphertext never reaches the response.
   */
  private async executeEncryptedGroupQuery(
    request: WidgetDataRequest,
    declaredConditions: DeclaredCondition[],
    groupBy: NonNullable<WidgetDataRequest['groupBy']>,
    source: EncryptedGroupSource,
    dateRange?: { start: Date; end: Date },
    scope: WidgetDataScope = this.scope,
  ): Promise<WidgetQueryResult> {
    const query = buildGroupSourceRowsQuery({
      entityType: request.entityType,
      metric: request.metric,
      dateRange: dateRange && request.dateRange ? { field: request.dateRange.field, ...dateRange } : undefined,
      filters: request.filters,
      declaredConditions,
      authorizationPredicate: request.authorizationPredicate,
      scope,
      registry: this.registry,
      groupColumn: source.dbColumn,
      rowLimit: ENCRYPTED_GROUP_SCAN_LIMIT,
      includeId: true,
    })

    if (!query) {
      throw new Error('Failed to build aggregation query')
    }

    const rows = await this.em.getConnection('read').execute(query.sql, query.params)
    const results = Array.isArray(rows) ? rows : []

    if (results.length > ENCRYPTED_GROUP_SCAN_LIMIT) {
      throw new WidgetDataScanLimitError(
        `Too many rows to group encrypted field ${request.groupBy?.field} (limit ${ENCRYPTED_GROUP_SCAN_LIMIT})`,
      )
    }

    const encryptionService = resolveTenantEncryptionService(this.em)
    let deks: TenantDek[] = []
    try {
      deks = encryptionService ? await encryptionService.getReadDeks(scope.tenantId) : []
    } catch (err) {
      logger.error('Failed to resolve the tenant DEK for widget grouping', { err, entityId: source.entityId })
      deks = []
    }

    const buckets = new Map<string | null, GroupBucket>()
    let undecryptableRows = 0

    for (const row of results as Array<Record<string, unknown>>) {
      const recordId = row.record_id != null ? String(row.record_id) : null
      const resolvedKey = this.resolveDecryptedGroupKey(row.group_source, source, deks, {
        tenantId: scope.tenantId,
        entityId: source.entityId,
        field: source.dbColumn,
        recordId,
      })
      // An undecryptable source joins the null ("Unknown") bucket rather than being dropped, so the
      // widget total still matches the underlying rows.
      if (resolvedKey === undefined) undecryptableRows += 1
      const groupKey = resolvedKey === undefined ? null : resolvedKey

      let bucket = buckets.get(groupKey)
      if (!bucket) {
        bucket = createGroupBucket()
        buckets.set(groupKey, bucket)
      }

      const metricValue = row.metric_value
      if (metricValue === null || metricValue === undefined) continue
      bucket.count += 1
      const numeric = parseExactDecimal(metricValue)
      if (numeric) foldMetricValue(bucket, numeric)
    }

    if (undecryptableRows > 0) {
      // No DEK at all means every ciphertext row would collapse into "Unknown" and the widget would
      // report a confidently wrong distribution, so fail closed rather than chart it (#4622).
      if (!deks.length) {
        throw new WidgetDataEncryptionUnavailableError(
          `Cannot group encrypted field ${request.groupBy?.field}: tenant encryption key is unavailable`,
        )
      }
      logger.warn('Grouped rows with an undecryptable group source as unknown', {
        entityId: source.entityId,
        column: source.dbColumn,
        rows: undecryptableRows,
      })
    }

    const data: WidgetDataItem[] = Array.from(buckets.entries())
      .map(([groupKey, bucket]) => ({ groupKey, value: aggregateBucket(request.metric.aggregate, bucket) }))
      .sort(
        request.groupBy?.sort?.by === 'value' && request.groupBy.sort.direction === 'asc'
          ? compareWidgetDataItemsByValueAsc
          : compareWidgetDataItemsByValueDesc,
      )

    return this.finishGroupedQuery(request, declaredConditions, groupBy, data, dateRange, scope)
  }

  private async finishGroupedQuery(
    request: WidgetDataRequest,
    declaredConditions: DeclaredCondition[],
    groupBy: NonNullable<WidgetDataRequest['groupBy']>,
    buckets: WidgetDataItem[],
    dateRange?: { start: Date; end: Date },
    scope: WidgetDataScope = this.scope,
  ): Promise<WidgetQueryResult> {
    const calendarRange = Boolean(groupBy.granularity && dateRange && request.dateRange?.field === groupBy.field)
    const limit = resolveWidgetGroupLimit(groupBy.limit, calendarRange)
    const truncated = groupBy.limit === undefined && buckets.length > limit
    const visible = buckets.slice(0, limit)
    const labelled = groupBy.resolveLabels
      ? await this.resolveGroupLabels(visible, request.entityType, groupBy.field, scope)
      : visible
    const data = groupBy.sort?.by === 'label' && !this.isTimeSeriesGroup(request)
      ? sortGroupsByLabel(labelled, groupBy.sort.direction)
      : labelled
    const value = truncated
      ? (await this.executeQuery({ ...request, groupBy: undefined }, declaredConditions, dateRange, scope)).value
      : visible.reduce((sum, item) => sum + (item.value ?? 0), 0)
    return { value, data, ...(truncated ? { truncated } : {}) }
  }

  /**
   * Returns the plaintext group key for a scanned row, `null` for an empty/absent value, or
   * `undefined` when the source is ciphertext that could not be decrypted.
   */
  private resolveDecryptedGroupKey(
    rawValue: unknown,
    source: EncryptedGroupSource,
    deks: readonly TenantDek[],
    aadContext?: AesGcmAadContext,
  ): string | null | undefined {
    if (rawValue === null || rawValue === undefined) return null

    let value: unknown = rawValue
    if (typeof value === 'string' && this.isEncryptedPayload(value)) {
      if (!deks.length) return undefined
      const decrypted = this.decryptWithDeks(value, deks, aadContext)
      if (decrypted === null) return undefined
      value = parseDecryptedFieldValue(decrypted)
    }

    if (source.jsonPath !== null) {
      value = readJsonPath(value, source.jsonPath)
    }

    if (value === null || value === undefined || value === '') return null
    if (typeof value === 'object') return null
    const key = String(value)
    // Defense in depth: a nested value that is itself ciphertext must never reach the response.
    return this.isEncryptedPayload(key) ? undefined : key
  }

  private async resolveGroupLabels(
    data: WidgetDataItem[],
    entityType: string,
    groupByField: string,
    scope: WidgetDataScope = this.scope,
  ): Promise<WidgetDataItem[]> {
    const config = this.registry.getLabelResolverConfig(entityType, groupByField)

    if (!config) {
      return data.map((item) => {
        if (item.groupKey == null || item.groupKey === '') return { ...item, groupLabel: undefined }
        const key = String(item.groupKey)
        // A ciphertext group key has no meaningful label; echoing it would render encrypted data
        // into the chart legend (#4622). Raw UUID keys are resolved to labels further down.
        const opaque = GROUP_KEY_UUID_PATTERN.test(key) || this.isEncryptedPayload(key)
        return { ...item, groupLabel: opaque ? undefined : key }
      })
    }

    const ids = data
      .map((item) => item.groupKey)
      .filter((id): id is string => {
        if (typeof id !== 'string' || id.length === 0) return false
        return GROUP_KEY_UUID_PATTERN.test(id)
      })

    if (ids.length === 0) {
      return data.map((item) => ({ ...item, groupLabel: undefined }))
    }

    const table = assertSafeIdentifier(readOwnProperty(config, 'table'), 'table name')
    const uniqueIds = await this.filterReadableLabelIds(table, [...new Set(ids)])
    if (uniqueIds.length === 0) {
      return data.map((item) => ({ ...item, groupLabel: undefined }))
    }
    const idColumn = assertSafeIdentifier(readOwnProperty(config, 'idColumn'), 'id column')
    const labelColumn = assertSafeIdentifier(readOwnProperty(config, 'labelColumn'), 'label column')
    const fallbackColumnRaw = readOwnProperty(config, 'fallbackLabelColumn')
    const fallbackColumn = fallbackColumnRaw === undefined
      ? null
      : assertSafeIdentifier(fallbackColumnRaw, 'fallback label column')
    const scopeToOrganizations = readOwnProperty(config, 'tenantScoped') !== true
      && Boolean(scope.organizationIds && scope.organizationIds.length > 0)

    const meta = this.resolveEntityMetadata(table)
    const idProp = meta ? this.resolveEntityPropertyName(meta, idColumn) : null
    const labelProp = meta ? this.resolveEntityPropertyName(meta, labelColumn) : null
    const fallbackProp = meta && fallbackColumn ? this.resolveEntityPropertyName(meta, fallbackColumn) : null
    const tenantProp = meta
      ? (this.resolveEntityPropertyName(meta, 'tenant_id') ?? this.resolveEntityPropertyName(meta, 'tenantId'))
      : null
    const organizationProp = meta
      ? (this.resolveEntityPropertyName(meta, 'organization_id') ?? this.resolveEntityPropertyName(meta, 'organizationId'))
      : null
    const entityName = meta ? ((meta as any).class ?? meta.className ?? meta.name) : null

    if (meta && idProp && labelProp && tenantProp && entityName) {
      const where: Record<string, unknown> = {
        [idProp]: { $in: uniqueIds },
        [tenantProp]: scope.tenantId,
      }
      if (organizationProp && scopeToOrganizations) {
        where[organizationProp] = { $in: scope.organizationIds }
      }

      try {
        const records = await findWithDecryption(
          this.em,
          entityName,
          where,
          { fields: [idProp, labelProp, fallbackProp, tenantProp, organizationProp].filter(Boolean) },
          { tenantId: scope.tenantId, organizationId: this.resolveOrganizationId(scope) },
        )

        const encryptionService = resolveTenantEncryptionService(this.em as any)
        const deks = isEncryptedReadEnabled(encryptionService) ? await encryptionService.getReadDeks(scope.tenantId) : []
        let hasEncryptedLabels = false
        let hasDecryptedLabels = false

        const labelEntityId = this.resolveEncryptionEntityId(table)
        const readLabel = (raw: unknown, field: string, recordId: string | null): unknown => {
          if (typeof raw === 'string' && this.isEncryptedPayload(raw)) {
            hasEncryptedLabels = true
            if (!deks.length) return null
            const decrypted = this.decryptWithDeks(
              raw,
              deks,
              labelEntityId
                ? { tenantId: scope.tenantId, entityId: labelEntityId, field, recordId }
                : undefined,
            )
            if (decrypted === null) return null
            hasDecryptedLabels = true
            return decrypted
          }
          if (raw != null && raw !== '') hasDecryptedLabels = true
          return raw
        }

        const labelMap = new Map<string, string>()
        for (const record of records as Array<Record<string, unknown>>) {
          const id = record[idProp]
          const recordId = typeof id === 'string' ? id : null
          let labelValue = readLabel(record[labelProp], labelColumn, recordId)
          if ((labelValue == null || labelValue === '') && fallbackProp && fallbackColumn) {
            labelValue = readLabel(record[fallbackProp], fallbackColumn, recordId)
          }

          if (typeof id === 'string' && labelValue != null && labelValue !== '') {
            labelMap.set(id, String(labelValue))
          }
        }

        if (labelMap.size > 0 && (!hasEncryptedLabels || hasDecryptedLabels)) {
          return data.map((item) => ({
            ...item,
            groupLabel: typeof item.groupKey === 'string' && labelMap.has(item.groupKey)
              ? labelMap.get(item.groupKey)!
              : undefined,
          }))
        }
      } catch {
        // fall through to SQL resolution
      }
    }

    const clauses = [`"${idColumn}" = ANY(?::uuid[])`, 'tenant_id = ?']
    const params: unknown[] = [`{${uniqueIds.join(',')}}`, scope.tenantId]

    if (scopeToOrganizations) {
      clauses.push('organization_id = ANY(?::uuid[])')
      params.push(`{${(scope.organizationIds ?? []).join(',')}}`)
    }

    const fallbackSelect = fallbackColumn ? `, "${fallbackColumn}" as fallback_label` : ''
    const sql = `SELECT "${idColumn}" as id, "${labelColumn}" as label${fallbackSelect}, tenant_id, organization_id FROM "${table}" WHERE ${clauses.join(
      ' AND ',
    )}`

    try {
      const labelRows = await this.em.getConnection('read').execute(sql, params)
      const entityId = this.resolveEncryptionEntityId(table)
      const encryptionService = resolveTenantEncryptionService(this.em as any)
      const organizationId = this.resolveOrganizationId(scope)
      const deks = isEncryptedReadEnabled(encryptionService) ? await encryptionService.getReadDeks(scope.tenantId) : []

      const readColumn = async (
        column: string,
        raw: string | null | undefined,
        rowOrgId: string | null,
        rowId?: string | null,
      ): Promise<string | null> => {
        let value = raw ?? null
        if (entityId && isEncryptedReadEnabled(encryptionService) && value != null) {
          const decrypted = await encryptionService.decryptEntityPayload(
            entityId,
            rowId ? { id: rowId, [column]: value } : { [column]: value },
            scope.tenantId,
            rowOrgId,
          )
          const resolved = decrypted[column]
          if (typeof resolved === 'string' || typeof resolved === 'number') {
            value = String(resolved)
          }
        }
        if (value && deks.length && this.isEncryptedPayload(value)) {
          const decrypted = this.decryptWithDeks(
            value,
            deks,
            entityId
              ? { tenantId: scope.tenantId, entityId, field: column, recordId: rowId ?? null }
              : undefined,
          )
          if (decrypted !== null) value = decrypted
        }
        if (value && this.isEncryptedPayload(value)) return null
        return value
      }

      const labelMap = new Map<string, string>()
      for (const row of labelRows as Array<{ id: string; label: string | null; fallback_label?: string | null; tenant_id?: string | null; organization_id?: string | null }>) {
        const rowOrgId = row.organization_id ?? organizationId ?? null
        let labelValue = await readColumn(labelColumn, row.label, rowOrgId, row.id)
        if ((labelValue == null || labelValue === '') && fallbackColumn) {
          labelValue = await readColumn(fallbackColumn, row.fallback_label, rowOrgId, row.id)
        }

        if (row.id && labelValue != null && labelValue !== '') {
          labelMap.set(row.id, labelValue)
        }
      }

      return data.map((item) => ({
        ...item,
        groupLabel: typeof item.groupKey === 'string' && labelMap.has(item.groupKey)
          ? labelMap.get(item.groupKey)!
          : undefined,
      }))
    } catch {
      return data.map((item) => ({
        ...item,
        groupLabel: undefined,
      }))
    }
  }

  private resolveOrganizationId(scope: WidgetDataScope = this.scope): string | null {
    if (!scope.organizationIds || scope.organizationIds.length !== 1) return null
    return scope.organizationIds[0] ?? null
  }

  private resolveEntityMetadata(tableName: string): Record<string, any> | null {
    const metas = listEntityMetadata(this.em)
    if (!metas.length) return null
    const match = metas.find((meta: any) => {
      const table = meta?.tableName ?? meta?.collection
      if (typeof table !== 'string') return false
      if (table === tableName) return true
      return table.split('.').pop() === tableName
    })
    return match ?? null
  }

  private resolveEntityPropertyName(meta: Record<string, any>, columnName: string): string | null {
    const properties = meta?.properties ? Object.values(meta.properties) : []
    for (const prop of properties as Array<Record<string, any>>) {
      const fieldName = prop?.fieldName
      const fieldNames = prop?.fieldNames
      if (typeof fieldName === 'string' && fieldName === columnName) return prop?.name ?? null
      if (Array.isArray(fieldNames) && fieldNames.includes(columnName)) return prop?.name ?? null
      if (prop?.name === columnName) return prop?.name ?? null
    }
    return null
  }

  private resolveEntityId(meta: Record<string, any> | null): string | null {
    if (!meta) return null
    try {
      return resolveEntityIdFromMetadata(meta as any)
    } catch {
      return null
    }
  }

  /**
   * Resolves the encryption entity id for an analytics table. A request-scoped `EntityManager` fork
   * frequently reports an empty metadata registry, which used to make every group source look
   * unencrypted and send the request back to the ciphertext-grouping SQL path (#4622). The table
   * name alone is enough for the entity-id lookup, so it is the fallback.
   */
  private resolveEncryptionEntityId(tableName: string): string | null {
    return this.resolveEntityId(this.resolveEntityMetadata(tableName)) ?? this.resolveEntityId({ tableName })
  }

  private isEncryptedPayload(value: string): boolean {
    return isEncryptedPayloadShape(value)
  }

  private decryptWithDeks(
    value: string,
    deks: readonly TenantDek[],
    aadContext?: AesGcmAadContext,
  ): string | null {
    const outer = parseEncryptedPayload(value)
    if (!outer) return null
    for (const dek of deks) {
      const first = aadContext
        ? decryptEntityFieldWithAesGcm(value, dek.key, aadContext)
        : decryptWithAesGcm(value, dek.key)
      if (first === null) continue
      const inner = parseEncryptedPayload(first)
      if (!inner || inner.version !== outer.version) return first
      const second = inner.version === 'v2'
        ? (aadContext ? decryptWithAesGcm(first, dek.key, { aad: aadContext }) : null)
        : decryptWithAesGcm(first, dek.key)
      return second ?? first
    }
    return null
  }
}

export function createWidgetDataService(
  em: EntityManager,
  scope: WidgetDataScope,
  registry: AnalyticsRegistry,
  cache?: CacheStrategy,
  baseCurrencyResolver?: BaseCurrencyResolver,
  recordAccess?: RecordReadGuard,
  featureAccess?: WidgetDataFeatureAccess,
): WidgetDataService {
  return new WidgetDataService({ em, scope, registry, cache, baseCurrencyResolver, recordAccess, featureAccess })
}
