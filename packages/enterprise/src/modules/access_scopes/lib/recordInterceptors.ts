import type { AwilixContainer } from 'awilix'
import { sql, type Kysely } from 'kysely'
import {
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  AccessSubjectRequiredError,
  assertAccessIdentifier,
  compileRowAccessTermsSql,
  buildAccessSubject,
  createKyselyIdQueryRunner,
  createRecordAccess,
  createRecordReadGuard,
  getRouteFeatureContext,
  readSystemAuthActorReason,
  systemAccessSubject,
  type AccessSubject,
  type RecordAccessEntityManager,
  type RecordReadGuard,
} from '@open-mercato/shared/lib/access'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  ApiInterceptorMatchInput,
  ApiInterceptorMethod,
  InterceptorBeforeResult,
  InterceptorContext,
  InterceptorRequest,
} from '@open-mercato/shared/lib/crud/api-interceptor'
import type {
  CommandInterceptorAfterResult,
  CommandInterceptorBeforeResult,
  CommandInterceptorContext,
  CommandInterceptorUndoContext,
} from '@open-mercato/shared/lib/commands/command-interceptor'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getApiRouteManifests } from '@open-mercato/shared/modules/registry'
import type { AccessScopeCommandAction, AccessScopeCommandDeclaration, AccessScopeRestrictionBinding } from './declarations'
import { isAccessScopeRecordQueryHook } from '../services/accessScopeQueryHook'
import { defaultCheckOwnerChange, type OwnerChangeChecker, type OwnerColumnChange } from '../services/ownerChange'
import {
  defaultPlanShareCleanup,
  isShareCleanupPlan,
  readKeepSharesFlag,
  restoreRecordShares,
  revokeManualShares,
  type ShareCleanupPlan,
  type ShareCleanupPlanner,
  type ShareCleanupRunner,
} from '../services/recordShareStore'
import { getAccessScopeEntityBindings, getAccessScopeRegistry, type AccessScopeEntityBindings, type AccessScopeRegistry } from './registry'
import { resolveAccessSubjectPrincipalId } from './principal'
import { normalizeRequiredFeatures, type OrganizationScope } from './resolution'
import type { RowAccessScope } from './rowAccess'
import { tableHasColumn } from './tableColumns'

export const ACCESS_SCOPE_ERROR_CODES = {
  writeDenied: 'ACCESS_SCOPE_WRITE_DENIED',
  valueOutsideScope: 'ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE',
} as const

export const COMMAND_WITHOUT_PRINCIPAL_REASON = 'access_scopes.command_without_principal'

type DeclaredRoute = AccessScopeRegistry['routes'][number]
type DeclaredCommand = AccessScopeCommandDeclaration & { moduleId: string }

export type DeclaredRouteMatch = { route: DeclaredRoute; recordId: string | null }

export type RouteFeatureResolver = (routePattern: string, method: ApiInterceptorMethod) => Promise<string[]>

export type RecordGuard = Pick<RecordReadGuard, 'isActive' | 'canRead' | 'filterIds'>

export type RecordGuardFactory = (container: AwilixContainer, subject: AccessSubject | null) => RecordGuard

export type RestrictionLookupQuery = { entityId: string; column: string; id: string; tenantId: string | null }

export type RestrictionLookup = (container: AwilixContainer, query: RestrictionLookupQuery) => Promise<unknown>

export type RowScopeResolver = (container: AwilixContainer, subject: AccessSubject) => Promise<RowAccessScope | null>

export type RecordReadableCheckInput = {
  entityId: string
  recordId: string | null
  tenantId: string | null
  readFeatures: readonly string[]
  subject: AccessSubject | null
  includeDeleted?: boolean
}

export type RecordReadableVerifier = (
  container: AwilixContainer,
  input: RecordReadableCheckInput,
) => Promise<boolean>

export type DeclaredRouteGuardDeps = {
  routes: () => readonly DeclaredRoute[]
  bindingsOf?: (entityId: string) => AccessScopeEntityBindings | null
  resolveRouteFeatures: RouteFeatureResolver
  createGuard: RecordGuardFactory
  createWriteGuard?: RecordGuardFactory
  createDeleteGuard?: RecordGuardFactory
  verifyRecordReadable?: RecordReadableVerifier
}

export type RecordExistsCheckInput = {
  entityId: string
  recordId: string
  tenantId: string | null
}

export type RecordExistsChecker = (
  container: AwilixContainer,
  input: RecordExistsCheckInput,
) => Promise<boolean>

export type SnapshotAccessInput = {
  entityId: string
  recordId: string
  mode: 'read' | 'write'
  subject: AccessSubject | null
  snapshot: Record<string, unknown>
}

export type SnapshotAccessChecker = (container: AwilixContainer, input: SnapshotAccessInput) => Promise<boolean>

export type DeclaredCommandGuardDeps = {
  commands: () => ReadonlyMap<string, DeclaredCommand>
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  createGuard: RecordGuardFactory
  createWriteGuard?: RecordGuardFactory
  createDeleteGuard?: RecordGuardFactory
  resolveScope: RowScopeResolver
  lookupRestrictionValue?: RestrictionLookup
  checkOwnerChange?: OwnerChangeChecker
  planShareCleanup?: ShareCleanupPlanner
  verifyRecordReadable?: RecordReadableVerifier
  recordExists?: RecordExistsChecker
  snapshotAccessible?: SnapshotAccessChecker
}

export const SHARE_CLEANUP_METADATA_KEY = 'accessScopeShareCleanup'
export const OWNER_TRANSFER_REVOKED_SHARE_IDS_LOG_KEY = 'accessScopeRevokedShareIds'

export type CommandTarget =
  | { kind: 'none' }
  | { kind: 'single'; id: string }
  | { kind: 'bulk'; ids: string[]; inBody: boolean }

type ScopeAccessor = () => Promise<RowAccessScope | null>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readIdValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function toCamelCase(column: string): string {
  return column.replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase())
}

export function normalizeApiRoutePattern(path: string): string {
  return path.trim().replace(/^\/+|\/+$/g, '').replace(/^api(?:\/|$)/, '')
}

function readRoutePathParam(pattern: string, url: string, param: string): string | null {
  let pathname: string
  try {
    pathname = new URL(url, 'http://localhost').pathname
  } catch {
    return null
  }
  const patternSegments = pattern.split('/')
  const pathSegments = normalizeApiRoutePattern(pathname).split('/')
  const index = patternSegments.indexOf(`[${param}]`)
  if (index < 0 || pathSegments.length !== patternSegments.length) return null
  try {
    return readIdValue(decodeURIComponent(pathSegments[index]))
  } catch {
    return null
  }
}

function pathMatchesRoutePattern(patternSegments: readonly string[], pathSegments: readonly string[]): boolean {
  for (let index = 0; index < patternSegments.length; index += 1) {
    const segment = patternSegments[index]
    if (segment.startsWith('[[...')) return true
    if (segment.startsWith('[...')) return pathSegments.length > index
    if (index >= pathSegments.length) return false
    if (segment.startsWith('[') && segment.endsWith(']')) continue
    if (segment !== pathSegments[index]) return false
  }
  return patternSegments.length === pathSegments.length
}

export function createDeclaredRouteMatcher(
  routes: () => readonly DeclaredRoute[] = () => getAccessScopeRegistry().routes,
): (input: ApiInterceptorMatchInput) => boolean {
  let cachedRoutes: readonly DeclaredRoute[] | null = null
  let cachedPatterns: string[][] = []
  return ({ path }) => {
    const current = routes()
    if (current.length === 0) return false
    if (current !== cachedRoutes) {
      cachedRoutes = current
      cachedPatterns = current.map((route) => normalizeApiRoutePattern(route.path).split('/'))
    }
    const pathSegments = normalizeApiRoutePattern(path).split('/')
    return cachedPatterns.some((patternSegments) => pathMatchesRoutePattern(patternSegments, pathSegments))
  }
}

export function matchDeclaredRoute(
  routes: readonly DeclaredRoute[],
  routePattern: string | undefined,
  url: string,
): DeclaredRouteMatch | null {
  if (!routePattern || routes.length === 0) return null
  const pattern = normalizeApiRoutePattern(routePattern)
  const route = routes.find((candidate) => normalizeApiRoutePattern(candidate.path) === pattern)
  if (!route) return null
  return { route, recordId: readRoutePathParam(pattern, url, route.idParam) }
}

function readMethodFeatures(metadata: unknown, method: ApiInterceptorMethod): string[] {
  if (!isRecord(metadata)) return []
  const methodEntry = metadata[method]
  const source = isRecord(methodEntry) ? methodEntry : metadata
  return Array.isArray(source.requireFeatures) ? normalizeRequiredFeatures(source.requireFeatures) : []
}

export const resolveManifestRouteFeatures: RouteFeatureResolver = async (routePattern, method) => {
  const pattern = normalizeApiRoutePattern(routePattern)
  const entry = getApiRouteManifests().find((candidate) => (
    candidate.methods.includes(method) && normalizeApiRoutePattern(candidate.path) === pattern
  ))
  if (!entry) return []
  const loaded = await entry.load()
  return readMethodFeatures(loaded.metadata, method)
}

const defaultCreateGuard: RecordGuardFactory = (container, subject) => createRecordReadGuard(container, subject)

function createChangeGuard(container: AwilixContainer, subject: AccessSubject | null, mode: 'write' | 'delete'): RecordGuard {
  const hook = tryResolve<unknown>(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
  if (!isAccessScopeRecordQueryHook(hook)) return createRecordReadGuard(container, subject)
  const decideDelete = hook.decideDelete?.bind(hook)
  const decide = mode === 'delete' && decideDelete ? decideDelete : hook.decideWrite.bind(hook)
  const access = createRecordAccess({
    queryHook: {
      governs: (entityId) => hook.governs(entityId),
      decide: (entityId, decisionSubject) => decide(entityId, decisionSubject),
    },
    runIdQuery: createKyselyIdQueryRunner(() => tryResolve<RecordAccessEntityManager>(container, 'em')),
  })
  return {
    isActive: true,
    async canRead(entityId, id) {
      const normalized = readIdValue(id)
      if (!normalized) return false
      return access.assertReadable(entityId, subject, normalized)
    },
    filterIds: (entityId, ids) => access.filterReadableIds(entityId, subject, ids),
  }
}

export const defaultCreateWriteGuard: RecordGuardFactory = (container, subject) => createChangeGuard(container, subject, 'write')

export const defaultCreateDeleteGuard: RecordGuardFactory = (container, subject) => createChangeGuard(container, subject, 'delete')

function toSnakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`)
}

/**
 * Evaluates the caller's row access rules against an undo snapshot of a physically deleted record. The
 * snapshot is presented to PostgreSQL as one row of the record's table, so owner, team, reporting line,
 * share and broad-grant rules are the same predicates that guard the stored row.
 */
export const defaultSnapshotAccessible: SnapshotAccessChecker = async (container, input) => {
  const hook = tryResolve<unknown>(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
  if (!isAccessScopeRecordQueryHook(hook)) return true
  const access = createRecordAccess({
    queryHook: {
      governs: (entityId) => hook.governs(entityId),
      decide: (entityId, subject) => (input.mode === 'write' ? hook.decideWrite(entityId, subject) : hook.decide(entityId, subject)),
    },
    runIdQuery: async ({ entityId, ids, decision }) => {
      const em = tryResolve<EntityManager>(container, 'em')
      if (!em || typeof em.getKysely !== 'function') {
        throw new Error('[internal] access_scopes snapshot checks require an EntityManager exposing getKysely()')
      }
      const table = resolveRegisteredEntityTableName(em, entityId)
      if (!table) throw new Error(`[internal] access_scopes cannot resolve the table of ${entityId}`)
      const row: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(input.snapshot)) {
        if (value !== null && typeof value === 'object') continue
        const column = toSnakeCase(key)
        if (tableHasColumn(em, table, column)) row[column] = value
      }
      row.id = input.recordId
      const alias = 'undo_snapshot'
      const predicate = compileRowAccessTermsSql(decision.terms, { alias })
      const result = await sql<{ matched: number }>`select 1 as matched from jsonb_populate_record(null::${sql.table(table)}, ${JSON.stringify(row)}::jsonb) as ${sql.id(alias)} where ${predicate}`
        .execute(em.getKysely())
      return result.rows.length > 0 ? ids : []
    },
  })
  return access.assertReadable(input.entityId, input.subject, input.recordId)
}

export const defaultLookupRestrictionValue: RestrictionLookup = async (container, query) => {
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.getKysely !== 'function') {
    throw new Error('[internal] access_scopes derived restriction checks require an EntityManager exposing getKysely()')
  }
  const table = resolveRegisteredEntityTableName(em, query.entityId)
  if (!table) throw new Error(`[internal] access_scopes cannot resolve the table of ${query.entityId}`)
  const column = assertAccessIdentifier(query.column)
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  if (!query.tenantId) throw new Error('[internal] access_scopes derived restriction checks require a tenant')
  const row = await database.selectFrom(table).select(column)
    .where('id', '=', query.id)
    .where('tenant_id', '=', query.tenantId)
    .limit(1)
    .executeTakeFirst()
  return row ? row[column] : undefined
}

type RowAccessScopeOwner = {
  resolveRowAccessScope?: (
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ scope: RowAccessScope | null }>
  resolveFeatureOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ organizations: OrganizationScope }>
}

const defaultResolveScope: RowScopeResolver = async (container, subject) => {
  if (subject.kind !== 'principal') return null
  const rbac = tryResolve<RowAccessScopeOwner>(container, 'rbacService')
  if (typeof rbac?.resolveRowAccessScope !== 'function') {
    throw new Error('[internal] access_scopes command checks require the EnterpriseRbacService')
  }
  const resolution = await rbac.resolveRowAccessScope(
    resolveAccessSubjectPrincipalId(subject),
    subject.requiredFeatures,
    { tenantId: subject.tenantId },
  )
  return resolution.scope
}

function resolveEntityReadFeatures(
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null,
  entityId: string,
): string[] {
  const visited = new Set<string>()
  let current: string | undefined = entityId
  while (current && !visited.has(current)) {
    visited.add(current)
    const bindings = bindingsOf(current)
    if (!bindings) break
    const relationshipRead = bindings.relationship?.recordFeatures?.read
    if (relationshipRead) return [relationshipRead]
    const parentDeclaredRead = bindings.parent?.recordFeatures?.read
    if (parentDeclaredRead) return [parentDeclaredRead]
    const fieldRead = bindings.fields.find((binding) => binding.readFeature)?.readFeature
    if (fieldRead) return [fieldRead]
    current = bindings.parent?.parent.entityId
  }
  return []
}

function resolveEntityWriteFeatures(
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null,
  entityId: string,
): string[] {
  const visited = new Set<string>()
  let current: string | undefined = entityId
  while (current && !visited.has(current)) {
    visited.add(current)
    const bindings = bindingsOf(current)
    if (!bindings) break
    const write = bindings.relationship?.recordFeatures?.write ?? bindings.parent?.recordFeatures?.write
    if (write) return [write]
    current = bindings.parent?.parent.entityId
  }
  return []
}

/**
 * Anti-enumeration check (M7): before returning 403 ACCESS_SCOPE_WRITE_DENIED,
 * confirm the record genuinely exists in the caller's tenant (not soft-deleted),
 * and the caller holds the read feature in the record's organization. Otherwise
 * answer 404 so nonexistent, deleted, cross-tenant or out-of-org IDs cannot be probed.
 */
export const defaultVerifyRecordReadable: RecordReadableVerifier = async (container, input) => {
  if (input.subject?.kind === 'system') return true
  if (!input.subject || !input.recordId || !input.tenantId) return false
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.getKysely !== 'function') return true
  const table = resolveRegisteredEntityTableName(em, input.entityId)
  if (!table) return false
  const hasMetadata = typeof em.getMetadata === 'function'
  const hasOrgColumn = hasMetadata ? tableHasColumn(em, table, 'organization_id') : true
  const hasTenantColumn = hasMetadata ? tableHasColumn(em, table, 'tenant_id') : true
  const hasDeletedAt = hasMetadata && tableHasColumn(em, table, 'deleted_at')
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  let query = database
    .selectFrom(table)
    .select(hasOrgColumn ? ['id', 'organization_id'] : ['id'])
    .where('id', '=', input.recordId)
  if (hasTenantColumn) query = query.where('tenant_id', '=', input.tenantId)
  if (hasDeletedAt && !input.includeDeleted) query = query.where('deleted_at', 'is', null)
  const row = await query.limit(1).executeTakeFirst()
  if (!row) return false
  const rbac = tryResolve<RowAccessScopeOwner>(container, 'rbacService')
  if (typeof rbac?.resolveFeatureOrganizationScope !== 'function') return true
  const { organizations: readOrgs } = await rbac.resolveFeatureOrganizationScope(
    resolveAccessSubjectPrincipalId(input.subject),
    input.readFeatures,
    { tenantId: input.tenantId },
  )
  if (readOrgs === null) return true
  if (readOrgs.length === 0) return false
  if (!hasOrgColumn) return true
  const rowOrgId = readIdValue(row.organization_id)
  return rowOrgId !== null && readOrgs.includes(rowOrgId)
}

async function resolveFeatureOrganizationReach(
  container: AwilixContainer,
  subject: AccessSubject | null,
  features: readonly string[],
  tenantId: string | null,
): Promise<OrganizationScope | undefined> {
  if (!subject || subject.kind === 'system') return null
  if (!container || typeof container.resolve !== 'function') return undefined
  const rbac = tryResolve<RowAccessScopeOwner>(container, 'rbacService')
  if (typeof rbac?.resolveFeatureOrganizationScope !== 'function') return undefined
  const { organizations } = await rbac.resolveFeatureOrganizationScope(
    resolveAccessSubjectPrincipalId(subject),
    features,
    { tenantId },
  )
  return organizations
}

function isOrganizationAllowed(reach: OrganizationScope | undefined, organizationId: string | null): boolean {
  if (reach === undefined || reach === null) return true
  if (reach.length === 0) return false
  return organizationId !== null && reach.includes(organizationId)
}

type RecordScopeRow = {
  organizationId: string | null
  parentId: string | null
}

async function loadRecordScopeRows(
  container: AwilixContainer,
  input: {
    entityId: string
    recordIds: readonly string[]
    tenantId: string | null
    includeDeleted?: boolean
    parentColumn?: string | null
  },
): Promise<Map<string, RecordScopeRow> | null> {
  if (input.recordIds.length === 0) return new Map()
  if (!container || typeof container.resolve !== 'function') return null
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.getKysely !== 'function') return null
  const table = resolveRegisteredEntityTableName(em, input.entityId)
  if (!table) return null
  const hasMetadata = typeof em.getMetadata === 'function'
  const hasOrgColumn = hasMetadata ? tableHasColumn(em, table, 'organization_id') : true
  if (!hasOrgColumn) return null
  const hasTenantColumn = hasMetadata ? tableHasColumn(em, table, 'tenant_id') : true
  const hasDeletedAt = hasMetadata && tableHasColumn(em, table, 'deleted_at')
  const safeParentColumn = input.parentColumn && (!hasMetadata || tableHasColumn(em, table, input.parentColumn))
    ? assertAccessIdentifier(input.parentColumn)
    : null
  const columns = safeParentColumn ? ['id', 'organization_id', safeParentColumn] : ['id', 'organization_id']
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  let query = database
    .selectFrom(table)
    .select(columns)
    .where('id', 'in', [...input.recordIds])
  if (hasTenantColumn && input.tenantId) query = query.where('tenant_id', '=', input.tenantId)
  if (hasDeletedAt && !input.includeDeleted) query = query.where('deleted_at', 'is', null)
  const rows = await query.execute()
  const result = new Map<string, RecordScopeRow>()
  for (const row of rows) {
    const id = readIdValue(row.id)
    if (id) {
      result.set(id, {
        organizationId: readIdValue(row.organization_id),
        parentId: safeParentColumn ? readIdValue(row[safeParentColumn]) : null,
      })
    }
  }
  return result
}

export const defaultRecordExists: RecordExistsChecker = async (container, input) => {
  if (!input.recordId || !input.tenantId) return false
  const em = tryResolve<EntityManager>(container, 'em')
  if (!em || typeof em.getKysely !== 'function') return true
  const table = resolveRegisteredEntityTableName(em, input.entityId)
  if (!table) return false
  const hasMetadata = typeof em.getMetadata === 'function'
  const hasTenantColumn = hasMetadata ? tableHasColumn(em, table, 'tenant_id') : true
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  let query = database.selectFrom(table).select(['id']).where('id', '=', input.recordId)
  if (hasTenantColumn) query = query.where('tenant_id', '=', input.tenantId)
  const row = await query.limit(1).executeTakeFirst()
  return Boolean(row)
}

async function canReadRecord(guard: RecordGuard, entityId: string, id: string | null): Promise<boolean> {
  if (!guard.isActive) return true
  if (!id) return false
  try {
    return await guard.canRead(entityId, id)
  } catch (error) {
    if (error instanceof AccessSubjectRequiredError) return false
    throw error
  }
}

async function filterRecordIds(guard: RecordGuard, entityId: string, ids: readonly string[]): Promise<string[]> {
  if (!guard.isActive) return [...ids]
  try {
    return await guard.filterIds(entityId, ids)
  } catch (error) {
    if (error instanceof AccessSubjectRequiredError) return []
    throw error
  }
}

async function recordNotFound(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return notFound(translate('access_scopes.errors.recordNotFound', 'Record not found.'))
}

async function writeDenied(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(403, {
    error: translate('access_scopes.errors.writeDenied', 'You cannot change this record.'),
    code: ACCESS_SCOPE_ERROR_CODES.writeDenied,
  })
}

async function valueOutsideScope(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(403, {
    error: translate('access_scopes.errors.valueOutsideScope', 'This value is outside your access scope.'),
    code: ACCESS_SCOPE_ERROR_CODES.valueOutsideScope,
  })
}

export function createDeclaredRouteBefore(deps: DeclaredRouteGuardDeps = {
  routes: () => getAccessScopeRegistry().routes,
  bindingsOf: getAccessScopeEntityBindings,
  resolveRouteFeatures: resolveManifestRouteFeatures,
  createGuard: defaultCreateGuard,
  createWriteGuard: defaultCreateWriteGuard,
  createDeleteGuard: defaultCreateDeleteGuard,
  verifyRecordReadable: defaultVerifyRecordReadable,
}) {
  const bindingsOf = deps.bindingsOf ?? getAccessScopeEntityBindings
  return async (request: InterceptorRequest, context: InterceptorContext): Promise<InterceptorBeforeResult> => {
    const match = matchDeclaredRoute(deps.routes(), context.routePattern, request.url)
    if (!match) return { ok: true }
    const requiredFeatures = context.requireFeatures !== undefined
      ? normalizeRequiredFeatures(context.requireFeatures)
      : await deps.resolveRouteFeatures(context.routePattern ?? '', request.method)
    const subject = buildAccessSubject({
      auth: context.auth,
      requiredFeatures,
      effectiveOrganizationId: context.effectiveOrganizationId,
    })
    const { translate } = await resolveTranslations()
    const readFeatures = resolveEntityReadFeatures(bindingsOf, match.route.entityId)
    const readSubject = request.method === 'GET'
      ? subject
      : buildAccessSubject({
        auth: context.auth,
        requiredFeatures: readFeatures.length > 0 ? readFeatures : requiredFeatures,
        effectiveOrganizationId: context.effectiveOrganizationId,
      })
    if (!(await canReadRecord(deps.createGuard(context.container, readSubject), match.route.entityId, match.recordId))) {
      return { ok: false, statusCode: 404, message: translate('access_scopes.errors.recordNotFound', 'Record not found.') }
    }
    if (request.method === 'GET') return { ok: true }
    const changeGuardFactory = request.method === 'DELETE'
      ? deps.createDeleteGuard ?? deps.createWriteGuard ?? deps.createGuard
      : deps.createWriteGuard ?? deps.createGuard
    const writeGuard = changeGuardFactory(context.container, subject)
    if (await canReadRecord(writeGuard, match.route.entityId, match.recordId)) return { ok: true }
    if (deps.verifyRecordReadable) {
      const readable = await deps.verifyRecordReadable(context.container, {
        entityId: match.route.entityId,
        recordId: match.recordId,
        tenantId: context.auth?.tenantId ?? null,
        readFeatures,
        subject: readSubject,
      })
      if (!readable) {
        return { ok: false, statusCode: 404, message: translate('access_scopes.errors.recordNotFound', 'Record not found.') }
      }
    }
    return {
      ok: false,
      statusCode: 403,
      message: translate('access_scopes.errors.writeDenied', 'You cannot change this record.'),
      code: ACCESS_SCOPE_ERROR_CODES.writeDenied,
    }
  }
}

export function inferCommandAction(commandId: string, declared?: AccessScopeCommandAction): AccessScopeCommandAction {
  if (declared) return declared
  const action = commandId.slice(commandId.lastIndexOf('.') + 1)
  if (action === 'create') return 'create'
  if (/(^|_)delete$/.test(action)) return 'delete'
  return 'update'
}

export function readCommandTarget(declaration: Pick<AccessScopeCommandDeclaration, 'recordId'>, input: unknown): CommandTarget {
  if (declaration.recordId) {
    const id = readIdValue(declaration.recordId(input))
    return id ? { kind: 'single', id } : { kind: 'none' }
  }
  if (!isRecord(input)) return { kind: 'none' }
  const body = isRecord(input.body) ? input.body : null
  const query = isRecord(input.query) ? input.query : null
  for (const candidate of [input.id, input.recordId, body?.id, query?.id]) {
    const id = readIdValue(candidate)
    if (id) return { kind: 'single', id }
  }
  const bulkSource = Array.isArray(input.ids) ? input.ids : Array.isArray(body?.ids) ? body.ids : null
  if (!bulkSource) return { kind: 'none' }
  const ids = bulkSource.map(readIdValue).filter((id): id is string => id !== null)
  return { kind: 'bulk', ids, inBody: !Array.isArray(input.ids) }
}

function readInputField(input: unknown, column: string): { present: boolean; value: unknown } {
  if (!isRecord(input)) return { present: false, value: undefined }
  const sources = [input, isRecord(input.body) ? input.body : null]
  for (const source of sources) {
    if (!source) continue
    for (const key of [toCamelCase(column), column]) {
      if (Object.hasOwn(source, key) && source[key] !== undefined) return { present: true, value: source[key] }
    }
  }
  return { present: false, value: undefined }
}

export function readOwnerColumnChanges(columns: readonly string[], input: unknown): OwnerColumnChange[] {
  const changes: OwnerColumnChange[] = []
  for (const column of columns) {
    const field = readInputField(input, column)
    if (!field.present) continue
    changes.push({ column, value: field.value === null ? null : readIdValue(field.value) })
  }
  return changes
}

function isRestrictionValueAllowed(value: unknown, allowed: readonly string[] | undefined, nullPolicy: 'deny' | 'allow'): boolean {
  if (allowed === undefined) return true
  if (value === null) return nullPolicy === 'allow'
  const normalized = typeof value === 'boolean' ? String(value) : readIdValue(value)
  return normalized !== null && allowed.includes(normalized)
}

type DerivedValueReader = (binding: AccessScopeRestrictionBinding, input: unknown) => Promise<{ present: boolean; value: unknown }>

async function assertBoundValuesInScope(
  bindings: AccessScopeEntityBindings | null,
  input: unknown,
  writeGuard: RecordGuard,
  scopeOf: ScopeAccessor,
  readDerivedValue: DerivedValueReader,
  action: 'create' | 'update' | 'delete',
): Promise<void> {
  if (!bindings) return
  for (const binding of bindings.restrictions) {
    if (!binding.column) continue
    const direct = readInputField(input, binding.column)
    const derived = direct.present && direct.value !== null ? { present: false, value: undefined } : await readDerivedValue(binding, input)
    const field = derived.present ? derived : direct
    if (!field.present) {
      if (action === 'create' && binding.nullPolicy === 'deny') {
        const scope = await scopeOf()
        if (!isRestrictionValueAllowed(null, scope?.restrictions[binding.dimension], binding.nullPolicy)) {
          throw await valueOutsideScope()
        }
      }
      continue
    }
    const scope = await scopeOf()
    if (!isRestrictionValueAllowed(field.value, scope?.restrictions[binding.dimension], binding.nullPolicy)) {
      throw await valueOutsideScope()
    }
  }
  const parent = bindings.parent
  if (!parent) return
  const field = readInputField(input, parent.parent.column)
  if (!field.present || field.value === null) return
  if (!(await canReadRecord(writeGuard, parent.parent.entityId, readIdValue(field.value)))) {
    throw await valueOutsideScope()
  }
}

function commandSubject(context: CommandInterceptorContext, requiredFeatures: readonly string[]): AccessSubject | null {
  if (!context.auth) return systemAccessSubject(context.organizationScope?.tenantId ?? null, COMMAND_WITHOUT_PRINCIPAL_REASON)
  const systemReason = readSystemAuthActorReason(context.auth)
  if (systemReason) {
    return systemAccessSubject(context.auth.tenantId ?? context.organizationScope?.tenantId ?? null, systemReason)
  }
  const routeContext = getRouteFeatureContext(context.request)
  return buildAccessSubject({
    auth: context.auth,
    requiredFeatures,
    effectiveOrganizationId: routeContext ? routeContext.effectiveOrganizationId : context.selectedOrganizationId,
  })
}

function isReplayRouteFeature(feature: string): boolean {
  return feature.startsWith('audit_logs.undo_') || feature.startsWith('audit_logs.redo_')
}

function resolveWriteFeatures(
  context: CommandInterceptorContext,
  declaration: DeclaredCommand,
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null,
): string[] {
  const routeFeatures = normalizeRequiredFeatures(getRouteFeatureContext(context.request)?.requireFeatures ?? [])
    .filter((feature) => !isReplayRouteFeature(feature))
  if (routeFeatures.length > 0) return routeFeatures
  const declared = normalizeRequiredFeatures(declaration.writeFeatures ?? [])
  if (declared.length > 0) return declared
  return resolveEntityWriteFeatures(bindingsOf, declaration.entityId)
}

function commandTenantId(context: CommandInterceptorContext): string | null {
  return context.auth?.tenantId ?? context.organizationScope?.tenantId ?? null
}

function defaultDeclaredCommandGuardDeps(): DeclaredCommandGuardDeps {
  return {
    commands: () => getAccessScopeRegistry().commands,
    bindingsOf: getAccessScopeEntityBindings,
    createGuard: defaultCreateGuard,
    createWriteGuard: defaultCreateWriteGuard,
    createDeleteGuard: defaultCreateDeleteGuard,
    resolveScope: defaultResolveScope,
    lookupRestrictionValue: defaultLookupRestrictionValue,
    checkOwnerChange: defaultCheckOwnerChange,
    planShareCleanup: defaultPlanShareCleanup,
    verifyRecordReadable: defaultVerifyRecordReadable,
    recordExists: defaultRecordExists,
    snapshotAccessible: defaultSnapshotAccessible,
  }
}

export function createDeclaredCommandBefore(deps: DeclaredCommandGuardDeps = defaultDeclaredCommandGuardDeps()) {
  return async (input: unknown, context: CommandInterceptorContext): Promise<CommandInterceptorBeforeResult | void> => {
    const declaration = deps.commands().get(context.commandId)
    if (!declaration) return
    const entityId = declaration.entityId
    const readFeatures = resolveEntityReadFeatures(deps.bindingsOf, entityId)
    const readSubject = commandSubject(context, readFeatures)
    const readGuard = deps.createGuard(context.container, readSubject)
    if (!readGuard.isActive) return
    const writeFeatures = resolveWriteFeatures(context, declaration, deps.bindingsOf)
    const writeSubject = commandSubject(context, writeFeatures)
    const scopeGuard = deps.createGuard(context.container, writeSubject)
    const action = inferCommandAction(context.commandId, declaration.action)
    const changeGuardFactory = action === 'delete' ? deps.createDeleteGuard ?? deps.createWriteGuard : deps.createWriteGuard
    const writeGuard = changeGuardFactory ? changeGuardFactory(context.container, writeSubject) : scopeGuard
    const tenantId = commandTenantId(context)
    let modifiedInput: Record<string, unknown> | undefined
    let shareCleanup: ShareCleanupPlan | null = null
    let writableIds: string[] = []

    if (action === 'create') {
      const inputOrgField = readInputField(input, 'organizationId')
      const inputSnakeOrgField = !inputOrgField.present ? readInputField(input, 'organization_id') : inputOrgField
      const createOrgId = readIdValue(inputSnakeOrgField.value)
        ?? readIdValue(context.selectedOrganizationId)
        ?? readIdValue(context.auth?.orgId)
      const writeOrgs = await resolveFeatureOrganizationReach(context.container, writeSubject, writeFeatures, tenantId)
      if (!isOrganizationAllowed(writeOrgs, createOrgId)) {
        throw await writeDenied()
      }
    } else {
      const target = readCommandTarget(declaration, input)
      const parentBinding = deps.bindingsOf(entityId)?.parent ?? null
      const parentReadFeatures = parentBinding?.recordFeatures
        ? resolveEntityReadFeatures(deps.bindingsOf, parentBinding.parent.entityId)
        : []
      const parentReadSubject = parentReadFeatures.length > 0 ? commandSubject(context, parentReadFeatures) : null
      if (target.kind === 'single') {
        writableIds = [target.id]
        const readableByReadGuard = await canReadRecord(readGuard, entityId, target.id)
        if (!readableByReadGuard && !(parentBinding?.recordFeatures && await canReadRecord(writeGuard, entityId, target.id))) {
          throw await recordNotFound()
        }
        const scopeMap = await loadRecordScopeRows(context.container, {
          entityId,
          recordIds: [target.id],
          tenantId,
          parentColumn: parentBinding?.recordFeatures ? parentBinding.parent.column : null,
        })
        if (scopeMap !== null) {
          const rowInfo = scopeMap.get(target.id)
          if (!rowInfo) throw await recordNotFound()
          const recordOrgId = rowInfo.organizationId
          if (rowInfo.parentId !== null && parentReadFeatures.length > 0) {
            const parentReadOrgs = await resolveFeatureOrganizationReach(context.container, parentReadSubject, parentReadFeatures, tenantId)
            if (!isOrganizationAllowed(parentReadOrgs, recordOrgId)) throw await recordNotFound()
          }
          const writeOrgs = await resolveFeatureOrganizationReach(context.container, writeSubject, writeFeatures, tenantId)
          if (!isOrganizationAllowed(writeOrgs, recordOrgId)) {
            const readOrgs = await resolveFeatureOrganizationReach(context.container, readSubject, readFeatures, tenantId)
            if (!isOrganizationAllowed(readOrgs, recordOrgId)) throw await recordNotFound()
            throw await writeDenied()
          }
        }
        if (!(await canReadRecord(writeGuard, entityId, target.id))) {
          if (deps.verifyRecordReadable) {
            const readable = await deps.verifyRecordReadable(context.container, {
              entityId,
              recordId: target.id,
              tenantId,
              readFeatures,
              subject: readSubject,
            })
            if (!readable) throw await recordNotFound()
          }
          throw await writeDenied()
        }
      } else if (target.kind === 'bulk') {
        const readable = new Set(await filterRecordIds(readGuard, entityId, target.ids))
        const writable = new Set(await filterRecordIds(writeGuard, entityId, target.ids))
        let allowed = target.ids.filter((id) => (readable.has(id) || Boolean(parentBinding?.recordFeatures)) && writable.has(id))
        if (allowed.length > 0) {
          const scopeMap = await loadRecordScopeRows(context.container, {
            entityId,
            recordIds: allowed,
            tenantId,
            parentColumn: parentBinding?.recordFeatures ? parentBinding.parent.column : null,
          })
          if (scopeMap !== null) {
            const needsParentRead = parentReadFeatures.length > 0
              && allowed.some((id) => scopeMap.get(id)?.parentId !== null && scopeMap.get(id)?.parentId !== undefined)
            const [writeOrgs, parentReadOrgs] = await Promise.all([
              resolveFeatureOrganizationReach(context.container, writeSubject, writeFeatures, tenantId),
              needsParentRead
                ? resolveFeatureOrganizationReach(context.container, parentReadSubject, parentReadFeatures, tenantId)
                : Promise.resolve(undefined),
            ])
            allowed = allowed.filter((id) => {
              const rowInfo = scopeMap.get(id)
              if (!rowInfo) return false
              const recordOrgId = rowInfo.organizationId
              if (rowInfo.parentId !== null && needsParentRead && !isOrganizationAllowed(parentReadOrgs, recordOrgId)) {
                return false
              }
              return isOrganizationAllowed(writeOrgs, recordOrgId)
            })
          }
        }
        writableIds = allowed
        if (allowed.length !== target.ids.length) {
          modifiedInput = target.inBody && isRecord(input) && isRecord(input.body)
            ? { body: { ...input.body, ids: allowed } }
            : { ids: allowed }
        }
      } else {
        throw await recordNotFound()
      }
    }

    if (action !== 'delete') {
      let pendingScope: Promise<RowAccessScope | null> | null = null
      const scopeOf: ScopeAccessor = () => {
        if (!writeSubject) return Promise.reject(new AccessSubjectRequiredError(entityId))
        pendingScope ??= deps.resolveScope(context.container, writeSubject)
        return pendingScope
      }
      const readDerivedValue: DerivedValueReader = async (binding, commandInput) => {
        for (const derivation of binding.derive ?? []) {
          const source = readInputField(commandInput, derivation.input)
          const sourceId = source.present ? readIdValue(source.value) : null
          if (!sourceId) continue
          const tenantId = commandTenantId(context)
          if (!deps.lookupRestrictionValue || !tenantId) throw await valueOutsideScope()
          const value = await deps.lookupRestrictionValue(context.container, {
            entityId: derivation.lookup.entityId,
            column: derivation.lookup.column,
            id: sourceId,
            tenantId,
          })
          if (value === undefined) continue
          return { present: true, value }
        }
        return { present: false, value: undefined }
      }
      const relationship = deps.bindingsOf(entityId)?.relationship ?? null
      if (relationship && deps.checkOwnerChange) {
        const changes = readOwnerColumnChanges(relationship.owner ?? [], input)
        if (changes.length > 0) {
          await deps.checkOwnerChange(context.container, {
            entityId,
            binding: relationship,
            changes,
            recordIds: writableIds,
            subject: writeSubject,
          })
        }
        if (changes.length > 0 && action === 'update' && deps.planShareCleanup) {
          shareCleanup = await deps.planShareCleanup(context.container, {
            entityId,
            binding: relationship,
            changes,
            recordIds: writableIds,
            tenantId: commandTenantId(context),
            keepShares: readKeepSharesFlag(context.request),
          })
        }
      }
      try {
        await assertBoundValuesInScope(deps.bindingsOf(entityId), input, writeGuard, scopeOf, readDerivedValue, action)
      } catch (error) {
        if (error instanceof AccessSubjectRequiredError) throw await valueOutsideScope()
        throw error
      }
    }

    const metadata = shareCleanup
      ? {
        [SHARE_CLEANUP_METADATA_KEY]: shareCleanup,
        ...(shareCleanup.shareIds && shareCleanup.shareIds.length > 0
          ? { logContext: { [OWNER_TRANSFER_REVOKED_SHARE_IDS_LOG_KEY]: shareCleanup.shareIds } }
          : {}),
      }
      : undefined
    if (!modifiedInput && !metadata) return undefined
    return { ...(modifiedInput ? { modifiedInput } : {}), ...(metadata ? { metadata } : {}) }
  }
}

function unwrapUndoInput(input: unknown): unknown {
  if (!isRecord(input)) return input
  if (isRecord(input.__redoInput)) return input.__redoInput
  return input
}

/**
 * Flattens nested entity undo snapshots (e.g. `{ deal: { id, ownerUserId, ... }, custom: { ... } }`
 * or `{ interaction: { id, dealId, ... } }`) so owner, restriction, parent and field-write guards
 * read the exact keys stored by core commands.
 */
export function normalizeUndoSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...snapshot }
  if (typeof snapshot.id !== 'string') {
    for (const [key, value] of Object.entries(snapshot)) {
      if (key === 'custom' || key === 'customFields' || key === 'customValues') continue
      if (isRecord(value) && typeof value.id === 'string') {
        Object.assign(normalized, value)
        break
      }
    }
  }
  if (isRecord(snapshot.custom) && normalized.customValues === undefined && normalized.customFields === undefined) {
    normalized.customValues = snapshot.custom
  }
  return normalized
}

function extractUndoSnapshot(logEntry: unknown, key: 'before' | 'after'): Record<string, unknown> | null {
  if (isRecord(logEntry)) {
    const direct = logEntry[key === 'before' ? 'snapshotBefore' : 'snapshotAfter']
    if (isRecord(direct)) return normalizeUndoSnapshot(direct)
  }
  const undo = extractUndoPayload<Record<string, unknown>>(logEntry as Parameters<typeof extractUndoPayload>[0])
  const candidate = undo?.[key]
  return isRecord(candidate) ? normalizeUndoSnapshot(candidate) : null
}

function resolveUndoTargetId(
  declaration: DeclaredCommand,
  undoContext: CommandInterceptorUndoContext,
  beforeSnapshot: Record<string, unknown> | null,
  afterSnapshot: Record<string, unknown> | null,
): string | null {
  if (isRecord(undoContext.logEntry)) {
    const resourceId = readIdValue(undoContext.logEntry.resourceId)
    if (resourceId) return resourceId
  }
  const fromSnapshots = readIdValue(beforeSnapshot?.id) ?? readIdValue(afterSnapshot?.id)
  if (fromSnapshots) return fromSnapshots
  const target = readCommandTarget(declaration, unwrapUndoInput(undoContext.input))
  return target.kind === 'single' ? target.id : null
}

function rejectionFromCrudError(error: CrudHttpError): CommandInterceptorBeforeResult {
  const body = isRecord(error.body) ? error.body : { error: error.message }
  const message = typeof body.error === 'string' ? body.error : error.message
  return { ok: false, status: error.status, body, message }
}

/**
 * Enforces record-scope guards on `POST /api/audit-logs/actions/undo` (H4):
 * - Undoing `create` requires read + delete scope on the created record.
 * - Undoing `update` requires read + write scope on the target record plus
 *   restriction/parent/owner-change checks on the restored `snapshotBefore`.
 * - Undoing `delete` requires read + write scope on the soft-deleted record
 *   (or on `snapshotBefore` when the row was physically deleted) plus
 *   restriction/parent checks on the restored `snapshotBefore`.
 */
export function createDeclaredCommandBeforeUndo(deps: DeclaredCommandGuardDeps = defaultDeclaredCommandGuardDeps()) {
  return async (
    undoContext: CommandInterceptorUndoContext,
    context: CommandInterceptorContext,
  ): Promise<CommandInterceptorBeforeResult | void> => {
    const declaration = deps.commands().get(context.commandId)
    if (!declaration) return
    const entityId = declaration.entityId
    const readFeatures = resolveEntityReadFeatures(deps.bindingsOf, entityId)
    const readSubject = commandSubject(context, readFeatures)
    const readGuard = deps.createGuard(context.container, readSubject)
    if (!readGuard.isActive) return

    const writeFeatures = resolveWriteFeatures(context, declaration, deps.bindingsOf)
    const writeSubject = commandSubject(context, writeFeatures)
    const scopeGuard = deps.createGuard(context.container, writeSubject)
    const originalAction = inferCommandAction(context.commandId, declaration.action)
    const undoAction = originalAction === 'create' ? 'delete' : originalAction === 'delete' ? 'create' : 'update'
    const changeGuardFactory = undoAction === 'delete'
      ? deps.createDeleteGuard ?? deps.createWriteGuard
      : deps.createWriteGuard
    const writeGuard = changeGuardFactory ? changeGuardFactory(context.container, writeSubject) : scopeGuard

    const beforeSnapshot = extractUndoSnapshot(undoContext.logEntry, 'before')
    const afterSnapshot = extractUndoSnapshot(undoContext.logEntry, 'after')
    const targetId = resolveUndoTargetId(declaration, undoContext, beforeSnapshot, afterSnapshot)

    try {
      if (!targetId) throw await recordNotFound()
      const tenantId = commandTenantId(context)
      const snapshotOrgId = readIdValue(beforeSnapshot?.organizationId)
        ?? readIdValue(beforeSnapshot?.organization_id)
        ?? readIdValue(afterSnapshot?.organizationId)
        ?? readIdValue(afterSnapshot?.organization_id)
      let physicallyRemovedDelete = false
      if (originalAction === 'delete' && deps.recordExists) {
        const existsInDb = await deps.recordExists(context.container, {
          entityId,
          recordId: targetId,
          tenantId,
        })
        if (!existsInDb) {
          if (!beforeSnapshot) throw await recordNotFound()
          const snapshotTenantId = readIdValue(beforeSnapshot.tenantId) ?? readIdValue(beforeSnapshot.tenant_id)
          if (snapshotTenantId && tenantId && snapshotTenantId !== tenantId) {
            throw await recordNotFound()
          }
          if (readSubject) {
            const readScope = await deps.resolveScope(context.container, readSubject)
            if (!isOrganizationAllowed(readScope?.organizations, snapshotOrgId)) {
              throw await recordNotFound()
            }
            const readOrgs = await resolveFeatureOrganizationReach(context.container, readSubject, readFeatures, tenantId)
            if (!isOrganizationAllowed(readOrgs, snapshotOrgId)) {
              throw await recordNotFound()
            }
          }
          if (writeSubject) {
            const writeScope = await deps.resolveScope(context.container, writeSubject)
            if (!isOrganizationAllowed(writeScope?.organizations, snapshotOrgId)) {
              throw await writeDenied()
            }
            const writeOrgs = await resolveFeatureOrganizationReach(context.container, writeSubject, writeFeatures, tenantId)
            if (!isOrganizationAllowed(writeOrgs, snapshotOrgId)) {
              throw await writeDenied()
            }
          }
          if (deps.snapshotAccessible && deps.bindingsOf(entityId)?.relationship) {
            const snapshotInput = { entityId, recordId: targetId, snapshot: beforeSnapshot }
            if (!(await deps.snapshotAccessible(context.container, { ...snapshotInput, mode: 'read', subject: readSubject }))) {
              throw await recordNotFound()
            }
            if (!(await deps.snapshotAccessible(context.container, { ...snapshotInput, mode: 'write', subject: writeSubject }))) {
              throw await writeDenied()
            }
          }
          physicallyRemovedDelete = true
        }
      }
      const parentBinding = deps.bindingsOf(entityId)?.parent ?? null
      const parentReadFeatures = parentBinding?.recordFeatures
        ? resolveEntityReadFeatures(deps.bindingsOf, parentBinding.parent.entityId)
        : []
      const parentReadSubject = parentReadFeatures.length > 0 ? commandSubject(context, parentReadFeatures) : null
      if (!physicallyRemovedDelete) {
        const readableByReadGuard = await canReadRecord(readGuard, entityId, targetId)
        if (!readableByReadGuard && !(parentBinding?.recordFeatures && await canReadRecord(writeGuard, entityId, targetId))) {
          throw await recordNotFound()
        }
      }
      if (!physicallyRemovedDelete) {
        const scopeMap = await loadRecordScopeRows(context.container, {
          entityId,
          recordIds: [targetId],
          tenantId,
          includeDeleted: originalAction === 'delete',
          parentColumn: parentBinding?.recordFeatures ? parentBinding.parent.column : null,
        })
        const rowInfo = scopeMap !== null ? scopeMap.get(targetId) : undefined
        const effectiveRecordOrgId = scopeMap !== null
          ? (rowInfo ? rowInfo.organizationId : undefined)
          : snapshotOrgId
        if (effectiveRecordOrgId === undefined) throw await recordNotFound()
        if (rowInfo?.parentId !== null && rowInfo?.parentId !== undefined && parentReadFeatures.length > 0) {
          const parentReadOrgs = await resolveFeatureOrganizationReach(context.container, parentReadSubject, parentReadFeatures, tenantId)
          if (!isOrganizationAllowed(parentReadOrgs, effectiveRecordOrgId)) throw await recordNotFound()
        }
        if (scopeMap !== null || effectiveRecordOrgId !== null) {
          const writeOrgs = await resolveFeatureOrganizationReach(context.container, writeSubject, writeFeatures, tenantId)
          if (!isOrganizationAllowed(writeOrgs, effectiveRecordOrgId)) {
            const readOrgs = await resolveFeatureOrganizationReach(context.container, readSubject, readFeatures, tenantId)
            if (!isOrganizationAllowed(readOrgs, effectiveRecordOrgId)) throw await recordNotFound()
            throw await writeDenied()
          }
        }
      }
      if (!physicallyRemovedDelete && !(await canReadRecord(writeGuard, entityId, targetId))) {
        if (deps.verifyRecordReadable) {
          const readable = await deps.verifyRecordReadable(context.container, {
            entityId,
            recordId: targetId,
            tenantId,
            readFeatures,
            subject: readSubject,
            includeDeleted: originalAction === 'delete',
          })
          if (!readable) throw await recordNotFound()
        }
        throw await writeDenied()
      }

      if (undoAction !== 'delete' && beforeSnapshot) {
        let pendingScope: Promise<RowAccessScope | null> | null = null
        const scopeOf: ScopeAccessor = () => {
          if (!writeSubject) return Promise.reject(new AccessSubjectRequiredError(entityId))
          pendingScope ??= deps.resolveScope(context.container, writeSubject)
          return pendingScope
        }
        const readDerivedValue: DerivedValueReader = async (binding, commandInput) => {
          for (const derivation of binding.derive ?? []) {
            const source = readInputField(commandInput, derivation.input)
            const sourceId = source.present ? readIdValue(source.value) : null
            if (!sourceId) continue
            if (!deps.lookupRestrictionValue || !tenantId) throw await valueOutsideScope()
            const value = await deps.lookupRestrictionValue(context.container, {
              entityId: derivation.lookup.entityId,
              column: derivation.lookup.column,
              id: sourceId,
              tenantId,
            })
            if (value === undefined) continue
            return { present: true, value }
          }
          return { present: false, value: undefined }
        }
        const relationship = deps.bindingsOf(entityId)?.relationship ?? null
        if (!physicallyRemovedDelete && relationship && deps.checkOwnerChange) {
          const changes = readOwnerColumnChanges(relationship.owner ?? [], beforeSnapshot)
          if (changes.length > 0) {
            await deps.checkOwnerChange(context.container, {
              entityId,
              binding: relationship,
              changes,
              recordIds: [targetId],
              subject: writeSubject,
            })
          }
        }
        try {
          await assertBoundValuesInScope(deps.bindingsOf(entityId), beforeSnapshot, writeGuard, scopeOf, readDerivedValue, undoAction)
        } catch (error) {
          if (error instanceof AccessSubjectRequiredError) throw await valueOutsideScope()
          throw error
        }
      }
    } catch (error) {
      if (error instanceof CrudHttpError) return rejectionFromCrudError(error)
      throw error
    }
  }
}

export function createDeclaredCommandAfter(runCleanup: ShareCleanupRunner = revokeManualShares) {
  return async (
    _input: unknown,
    _result: unknown,
    context: CommandInterceptorContext,
  ): Promise<CommandInterceptorAfterResult | void> => {
    const plan = context.metadata?.[SHARE_CLEANUP_METADATA_KEY]
    if (!isShareCleanupPlan(plan)) return
    await runCleanup(context.container, plan)
  }
}

export type ShareRestoreRunner = (
  container: AwilixContainer,
  tenantId: string,
  ids: readonly string[],
) => Promise<void>

export function createDeclaredCommandAfterUndo(restoreShares: ShareRestoreRunner = restoreRecordShares) {
  return async (
    undoContext: CommandInterceptorUndoContext,
    context: CommandInterceptorContext,
  ): Promise<void> => {
    const log = isRecord(undoContext.logEntry) ? undoContext.logEntry : null
    const logContext = isRecord(log?.contextJson) ? log.contextJson : null
    const rawIds = logContext?.[OWNER_TRANSFER_REVOKED_SHARE_IDS_LOG_KEY]
    if (!Array.isArray(rawIds)) return
    const shareIds = Array.from(new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
    if (shareIds.length === 0) return
    const tenantId = readIdValue(log?.tenantId) ?? commandTenantId(context)
    if (!tenantId) return
    await restoreShares(context.container, tenantId, shareIds)
  }
}
