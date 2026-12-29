import type {
  AnalyticsDateField,
  AnalyticsEntityConfig,
  AnalyticsFilterField,
} from '@open-mercato/shared/modules/analytics'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { AnalyticsRegistry } from '../services/analyticsRegistry'

const logger = createLogger('dashboards').child({ component: 'declared-filters' })

const SAFE_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const DIMENSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const MAX_DECLARED_FILTERS = 5

export type DeclaredFilterValue = string | number | boolean

export type DeclaredFilterInput = {
  operator: 'in' | 'not_in'
  values: DeclaredFilterValue[]
  /** Rows with an empty field count as members of the selected set. */
  includeEmpty?: boolean
}

export type ViewFilterInput = DeclaredFilterInput & { dimension: string }
export type FieldFilterInput = DeclaredFilterInput & { filterId: string }

export type DeclaredCondition = {
  dbColumn: string
  operator: 'in' | 'not_in'
  values: DeclaredFilterValue[]
  includeEmpty: boolean
}

export type ResolvedDeclaredFilters = {
  conditions: DeclaredCondition[]
  skippedViewFilters: string[]
}

export type CatalogDateField = AnalyticsDateField & { isDefault: boolean }

export class DeclaredFilterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeclaredFilterError'
  }
}

const reportedDeclarations = new Set<string>()

function reportInvalidDeclaration(entityId: string, subject: string, reason: string): void {
  const key = `${entityId}|${subject}|${reason}`
  if (reportedDeclarations.has(key)) return
  reportedDeclarations.add(key)
  logger.warn('Ignoring an invalid analytics declaration', { entityId, subject, reason })
}

function invalidFilterFieldReason(
  registry: AnalyticsRegistry,
  config: AnalyticsEntityConfig,
  filterField: AnalyticsFilterField,
  seenIds: Set<string>,
): string | null {
  if (!filterField.id || seenIds.has(filterField.id)) return 'missing or duplicate id'
  const mapping = config.fieldMappings[filterField.field]
  if (!mapping) return 'field is not mapped'
  if (mapping.encrypted) return 'field is encrypted'
  if (mapping.type === 'jsonb' || mapping.type === 'timestamp') return `field type ${mapping.type} cannot be filtered`
  if (!SAFE_IDENTIFIER_PATTERN.test(mapping.dbColumn)) return 'column is not a plain identifier'
  if (filterField.dimension !== undefined && !DIMENSION_ID_PATTERN.test(filterField.dimension)) {
    return 'dimension id has unsupported characters'
  }
  if (filterField.via) {
    const target = registry.getEntityConfig(filterField.via.entityId)
    if (!target) return 'via target entity is not registered'
    const targetField = (target.filterFields ?? []).find((candidate) => candidate.id === filterField.via?.filterId)
    if (!targetField || targetField.via) return 'via target is not a direct filter field'
  }
  return null
}

/** Filter fields of an entity that pass the declaration rules, in declaration order. */
export function listFilterFields(registry: AnalyticsRegistry, entityType: string): AnalyticsFilterField[] {
  const config = registry.getEntityConfig(entityType)
  if (!config?.filterFields) return []
  const seenIds = new Set<string>()
  const valid: AnalyticsFilterField[] = []
  for (const filterField of config.filterFields) {
    const reason = invalidFilterFieldReason(registry, config, filterField, seenIds)
    if (reason) {
      reportInvalidDeclaration(entityType, `filter:${filterField.id || filterField.field}`, reason)
      continue
    }
    seenIds.add(filterField.id)
    valid.push(filterField)
  }
  return valid
}

function resolveDefaultDateFieldName(config: AnalyticsEntityConfig): string | null {
  const configured = config.entityConfig.dateField
  if (config.fieldMappings[configured]) return configured
  const matching = Object.entries(config.fieldMappings).find(([, mapping]) => mapping.dbColumn === configured)
  return matching?.[0] ?? null
}

/** Dates an entity can be counted by. The entity's default date is always present and flagged. */
export function listDateFields(registry: AnalyticsRegistry, entityType: string): CatalogDateField[] {
  const config = registry.getEntityConfig(entityType)
  if (!config) return []
  const defaultField = resolveDefaultDateFieldName(config)
  const seen = new Set<string>()
  const dates: CatalogDateField[] = []
  for (const dateField of config.dateFields ?? []) {
    const mapping = config.fieldMappings[dateField.field]
    if (!mapping || mapping.type !== 'timestamp' || seen.has(dateField.field)) {
      reportInvalidDeclaration(entityType, `date:${dateField.field}`, 'field is not a mapped timestamp or is repeated')
      continue
    }
    seen.add(dateField.field)
    dates.push({ ...dateField, isDefault: dateField.field === defaultField })
  }
  if (defaultField && !seen.has(defaultField)) {
    dates.unshift({
      field: defaultField,
      labelKey: 'dashboards.analytics.dates.default',
      labelFallback: 'Date',
      isDefault: true,
    })
  }
  return dates
}

/** The id a dashboard view filter uses for a filter field: its shared dimension, or an id scoped to the entity. */
export function viewDimensionOf(entityType: string, filterField: AnalyticsFilterField): string {
  return filterField.dimension ?? `${entityType}.${filterField.id}`
}

function isEntityScopedDimension(dimension: string): boolean {
  return dimension.includes(':')
}

function findFilterFieldForDimension(
  entityType: string,
  filterFields: AnalyticsFilterField[],
  dimension: string,
): AnalyticsFilterField | 'foreign' | null {
  if (isEntityScopedDimension(dimension)) {
    const prefix = `${entityType}.`
    if (!dimension.startsWith(prefix)) return 'foreign'
    const filterId = dimension.slice(prefix.length)
    return filterFields.find((candidate) => candidate.id === filterId && !candidate.dimension) ?? null
  }
  return filterFields.find((candidate) => candidate.dimension === dimension) ?? null
}

function normalizeValues(
  registry: AnalyticsRegistry,
  entityType: string,
  filterField: AnalyticsFilterField,
  values: DeclaredFilterValue[],
): DeclaredFilterValue[] {
  const mapping = registry.getFieldMapping(entityType, filterField.field)
  const unique = [...new Set(values)]
  if (mapping?.type === 'uuid') {
    for (const value of unique) {
      if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new DeclaredFilterError(`Filter ${filterField.id} expects record ids`)
      }
    }
  }
  if (mapping?.type === 'numeric') {
    for (const value of unique) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new DeclaredFilterError(`Filter ${filterField.id} expects numbers`)
      }
    }
  }
  return unique
}

function toCondition(
  registry: AnalyticsRegistry,
  entityType: string,
  filterField: AnalyticsFilterField,
  input: DeclaredFilterInput,
): DeclaredCondition | null {
  const mapping = registry.getFieldMapping(entityType, filterField.field)
  if (!mapping) return null
  return {
    dbColumn: mapping.dbColumn,
    operator: input.operator,
    values: normalizeValues(registry, entityType, filterField, input.values),
    includeEmpty: input.includeEmpty === true,
  }
}

/**
 * Turns dashboard view filters (by dimension) and block filters (by filter field id) into column
 * conditions for one entity. A view filter the entity has no field for is skipped and reported; a
 * view filter scoped to another entity is ignored; an unknown block filter is an error.
 */
export function resolveDeclaredFilters(
  registry: AnalyticsRegistry,
  entityType: string,
  input: { viewFilters?: ViewFilterInput[]; fieldFilters?: FieldFilterInput[] },
): ResolvedDeclaredFilters {
  const viewFilters = input.viewFilters ?? []
  const fieldFilters = input.fieldFilters ?? []
  if (viewFilters.length === 0 && fieldFilters.length === 0) return { conditions: [], skippedViewFilters: [] }
  if (viewFilters.length > MAX_DECLARED_FILTERS || fieldFilters.length > MAX_DECLARED_FILTERS) {
    throw new DeclaredFilterError(`At most ${MAX_DECLARED_FILTERS} filters of a kind are supported`)
  }

  const filterFields = listFilterFields(registry, entityType)
  const conditions: DeclaredCondition[] = []
  const skipped = new Set<string>()

  for (const fieldFilter of fieldFilters) {
    const filterField = filterFields.find((candidate) => candidate.id === fieldFilter.filterId)
    if (!filterField) {
      throw new DeclaredFilterError(`Unknown filter ${fieldFilter.filterId} for entity type: ${entityType}`)
    }
    if (filterField.via) {
      throw new DeclaredFilterError(`Filter ${fieldFilter.filterId} cannot be applied to entity type: ${entityType}`)
    }
    const condition = toCondition(registry, entityType, filterField, fieldFilter)
    if (condition) conditions.push(condition)
  }

  for (const viewFilter of viewFilters) {
    const match = findFilterFieldForDimension(entityType, filterFields, viewFilter.dimension)
    if (match === 'foreign') continue
    if (!match || match.via) {
      skipped.add(viewFilter.dimension)
      continue
    }
    const condition = toCondition(registry, entityType, match, viewFilter)
    if (condition) conditions.push(condition)
  }

  return { conditions, skippedViewFilters: [...skipped] }
}

/**
 * SQL for one declared condition. The selected set is `values` plus, with `includeEmpty`, the empty
 * value; `in` keeps rows inside the set and `not_in` keeps rows outside it, so excluding a value
 * never drops rows that have no value at all.
 */
export function buildDeclaredConditionSql(condition: DeclaredCondition): { clause: string; params: unknown[] } {
  const column = condition.dbColumn
  const hasValues = condition.values.length > 0
  const placeholders = condition.values.map(() => '?').join(', ')

  if (condition.operator === 'in') {
    if (!hasValues) return { clause: condition.includeEmpty ? `${column} IS NULL` : 'FALSE', params: [] }
    return condition.includeEmpty
      ? { clause: `(${column} IN (${placeholders}) OR ${column} IS NULL)`, params: [...condition.values] }
      : { clause: `${column} IN (${placeholders})`, params: [...condition.values] }
  }

  if (!hasValues) return { clause: condition.includeEmpty ? `${column} IS NOT NULL` : 'TRUE', params: [] }
  return condition.includeEmpty
    ? { clause: `${column} NOT IN (${placeholders})`, params: [...condition.values] }
    : { clause: `(${column} NOT IN (${placeholders}) OR ${column} IS NULL)`, params: [...condition.values] }
}
