import type { AwilixContainer } from 'awilix'
import type { Kysely, RawBuilder, SqlBool } from 'kysely'
import type { AuthContext } from '../auth/server'
import { createRecordAccess, getRecordAccess, type RecordAccess } from './facade'
import { getRouteFeatureContext } from './routeContext'
import { buildAccessSubject } from './subject'
import { compileRowAccessDecisionSql, compileRowAccessTermsFilter } from './terms'
import type { AccessSubject, RowAccessDecision } from './types'

export type ResolveRouteAccessSubjectInput = {
  request?: unknown
  auth: AuthContext | null | undefined
  requiredFeatures?: readonly string[] | null
  effectiveOrganizationId?: string | null
}

export type RecordReadOrmScope =
  | { kind: 'unrestricted' }
  | { kind: 'deny' }
  | { kind: 'filter'; filter: Record<string, unknown> }
  | { kind: 'rows' }

type OrmPropertyMetadata = { name: string; fieldNames?: string[] }

export type RecordReadOrmMetadataSource = { getMetadata?: () => unknown }

export type RecordReadOrmEntity = string | (abstract new (...args: never[]) => object)

type OrmMetadataRegistry = { find: (entity: RecordReadOrmEntity) => { properties?: unknown } | undefined | null }

/**
 * The organizations a caller may read through a guard. `allowedOrganizationIds: null` means every
 * organization of the tenant (no restriction); an empty array means none.
 */
export type RecordReadOrganizationScope = {
  allowedOrganizationIds: readonly string[] | null
}

export type RecordReadGuardOptions = {
  /**
   * Opt-in company scope. When set with a non-null `allowedOrganizationIds`, `canRead`, `filterRows`
   * and `readRows` also reject records whose organization is outside it (or null), whether or not a
   * record-access provider is registered. `filterIds`, `decision`, `rowPredicate` and `ormScope` only
   * see ids or SQL, so the caller's query must keep scoping those by organization.
   */
  organizationScope?: RecordReadOrganizationScope | null
}

export type RecordReadTarget = { organizationId: string | null | undefined }

export type RecordReadGuard = {
  readonly isActive: boolean
  readonly subject: AccessSubject | null
  readonly access: RecordAccess
  readonly organizationScope: RecordReadOrganizationScope | null
  decision(entityId: string): Promise<RowAccessDecision>
  /**
   * With a restricting `organizationScope`, pass the record's organization as `target`; a record
   * outside the scope, or a call without `target`, is not readable (answer 404).
   */
  canRead(entityId: string, id: string | null | undefined, target?: RecordReadTarget): Promise<boolean>
  isOrganizationReadable(organizationId: unknown): boolean
  filterIds(entityId: string, ids: readonly string[]): Promise<string[]>
  filterRows<T>(entityId: string, rows: T[], getId: (row: T) => unknown, getOrganizationId?: (row: T) => unknown): Promise<T[]>
  projectRecord<T extends Record<string, unknown>>(entityId: string, record: T): Promise<T>
  projectRows<T extends Record<string, unknown>>(entityId: string, rows: T[]): Promise<T[]>
  readRows<T extends Record<string, unknown>>(
    entityId: string,
    rows: T[],
    getId?: (row: T) => unknown,
    getOrganizationId?: (row: T) => unknown,
  ): Promise<T[]>
  rowPredicate(entityId: string, alias: string): Promise<RawBuilder<SqlBool> | null>
  ormScope(entityId: string, em: RecordReadOrmMetadataSource, entity: RecordReadOrmEntity): Promise<RecordReadOrmScope>
}

export type PositionalSqlParameter = string | number | boolean

export type PositionalSqlFragment = {
  sql: string
  parameters: PositionalSqlParameter[]
}

const UNRESTRICTED: RowAccessDecision = { kind: 'unrestricted' }

function readRowId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function defaultRowId(row: Record<string, unknown>): unknown {
  return row.id
}

function defaultRowOrganizationId(row: unknown): unknown {
  if (!row || typeof row !== 'object') return null
  const record = row as Record<string, unknown>
  return record.organizationId ?? record.organization_id ?? null
}

function normalizeOrganizationScope(scope: RecordReadOrganizationScope | null | undefined): RecordReadOrganizationScope | null {
  if (!scope || !Array.isArray(scope.allowedOrganizationIds)) return null
  return { allowedOrganizationIds: [...scope.allowedOrganizationIds] }
}

function isOrmMetadataRegistry(value: unknown): value is OrmMetadataRegistry {
  return typeof value === 'object' && value !== null && typeof (value as { find?: unknown }).find === 'function'
}

function resolveOrmProperties(em: RecordReadOrmMetadataSource, entity: RecordReadOrmEntity): OrmPropertyMetadata[] | null {
  const registry = typeof em.getMetadata === 'function' ? em.getMetadata() : null
  if (!isOrmMetadataRegistry(registry)) return null
  const properties = registry.find(entity)?.properties
  if (!properties || typeof properties !== 'object') return null
  return Object.values(properties as Record<string, OrmPropertyMetadata>)
}

function isAwilixContainer(container: AwilixContainer): boolean {
  return typeof (container as Partial<AwilixContainer>).hasRegistration === 'function'
}

function resolveRecordAccess(container: AwilixContainer | null | undefined): RecordAccess {
  if (!container) return createRecordAccess()
  if (isAwilixContainer(container)) return getRecordAccess(container)
  try {
    return getRecordAccess(container)
  } catch {
    return createRecordAccess()
  }
}

export function resolveRouteAccessSubject(input: ResolveRouteAccessSubjectInput): AccessSubject | null {
  const routeContext = getRouteFeatureContext(input.request)
  return buildAccessSubject({
    auth: input.auth ?? undefined,
    requiredFeatures: routeContext?.requireFeatures ?? input.requiredFeatures ?? [],
    effectiveOrganizationId: routeContext ? routeContext.effectiveOrganizationId : input.effectiveOrganizationId,
  })
}

export function createRecordReadGuard(
  container: AwilixContainer,
  resolveSubject: AccessSubject | null | (() => AccessSubject | null),
  options: RecordReadGuardOptions = {},
): RecordReadGuard {
  const access = resolveRecordAccess(container)
  const isActive = access.isActive
  const subject = isActive
    ? (typeof resolveSubject === 'function' ? resolveSubject() : resolveSubject)
    : null
  const organizationScope = normalizeOrganizationScope(options.organizationScope)
  const allowedOrganizations = organizationScope ? new Set(organizationScope.allowedOrganizationIds) : null

  const isOrganizationReadable = (organizationId: unknown): boolean => {
    if (!allowedOrganizations) return true
    return typeof organizationId === 'string' && allowedOrganizations.has(organizationId)
  }

  const filterIds = async (entityId: string, ids: readonly string[]): Promise<string[]> => {
    if (!isActive || ids.length === 0) return [...ids]
    return access.filterReadableIds(entityId, subject, ids)
  }

  const filterRows = async <T,>(
    entityId: string,
    rows: T[],
    getId: (row: T) => unknown,
    getOrganizationId: (row: T) => unknown = defaultRowOrganizationId,
  ): Promise<T[]> => {
    if (rows.length === 0) return rows
    const inScope = allowedOrganizations ? rows.filter((row) => isOrganizationReadable(getOrganizationId(row))) : rows
    if (!isActive || inScope.length === 0) return inScope
    const ids = Array.from(new Set(inScope.map((row) => readRowId(getId(row))).filter((id): id is string => id !== null)))
    const readable = new Set(await filterIds(entityId, ids))
    return inScope.filter((row) => {
      const id = readRowId(getId(row))
      return id !== null && readable.has(id)
    })
  }

  const projectRows = async <T extends Record<string, unknown>>(entityId: string, rows: T[]): Promise<T[]> => {
    if (!isActive || rows.length === 0) return rows
    return access.projectRows(entityId, subject, rows)
  }

  return {
    isActive,
    subject,
    access,
    organizationScope,
    async decision(entityId) {
      if (!isActive) return UNRESTRICTED
      return access.decide(entityId, subject)
    },
    async canRead(entityId, id, target) {
      if (allowedOrganizations && (!target || !isOrganizationReadable(target.organizationId))) return false
      if (!isActive) return true
      const normalized = readRowId(id)
      if (!normalized) return false
      return access.assertReadable(entityId, subject, [normalized])
    },
    isOrganizationReadable,
    filterIds,
    filterRows,
    async projectRecord(entityId, record) {
      if (!isActive) return record
      return access.projectRecord(entityId, subject, record)
    },
    projectRows,
    async readRows(entityId, rows, getId, getOrganizationId) {
      if (rows.length === 0) return rows
      if (!isActive && !allowedOrganizations) return rows
      const readable = await filterRows(entityId, rows, getId ?? defaultRowId, getOrganizationId)
      return projectRows(entityId, readable)
    },
    async rowPredicate(entityId, alias) {
      if (!isActive) return null
      const decision = await access.decide(entityId, subject)
      return compileRowAccessDecisionSql(decision, { alias })
    },
    async ormScope(entityId, em, entity) {
      if (!isActive) return { kind: 'unrestricted' }
      const decision = await access.decide(entityId, subject)
      if (decision.kind === 'unrestricted') return { kind: 'unrestricted' }
      if (decision.kind === 'deny') return { kind: 'deny' }
      const properties = resolveOrmProperties(em, entity)
      const filter = properties
        ? compileRowAccessTermsFilter(decision.terms, {
          resolveProperty: (column) => properties.find((entry) => entry.fieldNames?.includes(column))?.name ?? null,
        })
        : null
      return filter ? { kind: 'filter', filter } : { kind: 'rows' }
    },
  }
}

export function resolveRouteRecordReadGuard(
  container: AwilixContainer,
  input: ResolveRouteAccessSubjectInput,
  options?: RecordReadGuardOptions,
): RecordReadGuard {
  return createRecordReadGuard(container, () => resolveRouteAccessSubject(input), options)
}

export function compileRowAccessPredicatePositional<DB>(
  predicate: RawBuilder<SqlBool>,
  db: Kysely<DB>,
): PositionalSqlFragment {
  const compiled = predicate.compile(db)
  const parameters: PositionalSqlParameter[] = []
  const text = compiled.sql.replace(/\$(\d+)/g, (_match, position: string) => {
    const value = compiled.parameters[Number(position) - 1]
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new Error('[internal] unsupported record access sql parameter')
    }
    parameters.push(value)
    return '?'
  })
  return { sql: text, parameters }
}
