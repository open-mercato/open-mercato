import {
  buildAccessSubject,
  RECORD_ACCESS_META_KEY,
  type FieldAccessLevel,
  type PrincipalAccessSubject,
  type RecordAccessMeta,
} from '@open-mercato/shared/lib/access'
import type {
  InterceptorAfterResult,
  InterceptorBeforeResult,
  InterceptorContext,
  InterceptorRequest,
  InterceptorResponse,
} from '@open-mercato/shared/lib/crud/api-interceptor'
import { deriveResourceFromCommandId } from '@open-mercato/shared/lib/crud/cache'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { crudCacheResourcesFor } from '../lib/crudCacheResources'
import { ACCESS_SCOPE_FIELD_QUERY_DENIED, fieldKeyVariants, resolveGovernedField } from '../lib/fieldAccess'
import { compareCodeUnits } from '../lib/resolution'
import { governedFieldOfKey, isFlatRecordPayload, projectSiblingPayload } from '../lib/fieldResponses'
import { matchDeclaredRoute } from '../lib/recordInterceptors'
import { getAccessScopeRegistry, type AccessScopeRegistry } from '../lib/registry'
import type { FieldAccessResolver } from './accessScopeFieldHook'
import { defaultLoadFieldWriteTargets, defaultResolveFieldAccess, type FieldAccessResolverFactory } from './fieldWrites'

export const AUDIT_ACTION_LOG_ROUTE = 'audit_logs/audit-logs/actions'
export const AUDIT_ACTION_LOG_EXPORT_ROUTE = 'audit_logs/audit-logs/actions/export'

type DeclaredRoute = AccessScopeRegistry['routes'][number]

export type FieldResponseDeps = {
  routes: () => readonly DeclaredRoute[]
  fieldBoundEntities: () => string[]
  resourceKindsOf?: (entityId: string) => readonly string[]
  resolveFieldAccess: FieldAccessResolverFactory
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function listFieldBoundEntities(): string[] {
  const entities: string[] = []
  for (const [entityId, bindings] of getAccessScopeRegistry().entities) {
    if (bindings.fields.length > 0) entities.push(entityId)
  }
  return entities
}

function resourceKindsForEntity(entityId: string): string[] {
  const kinds = new Set<string>([entityId, ...crudCacheResourcesFor(entityId)])
  let hasDeclaredCommands = false
  for (const [commandId, command] of getAccessScopeRegistry().commands) {
    if (command.entityId !== entityId) continue
    hasDeclaredCommands = true
    const derived = deriveResourceFromCommandId(commandId)
    if (derived) kinds.add(derived)
  }
  return hasDeclaredCommands ? Array.from(kinds) : []
}

const defaultDeps: FieldResponseDeps = {
  routes: () => getAccessScopeRegistry().routes,
  fieldBoundEntities: listFieldBoundEntities,
  resourceKindsOf: resourceKindsForEntity,
  resolveFieldAccess: defaultResolveFieldAccess,
}

function interceptorSubject(context: InterceptorContext, requiredFeatures: readonly string[]): PrincipalAccessSubject | null {
  return buildAccessSubject({
    auth: context.auth,
    requiredFeatures,
    effectiveOrganizationId: context.effectiveOrganizationId,
  })
}

/**
 * Request-scope `after` hook for declared id-addressed GET routes: projects the addressed record and its sibling
 * custom-field containers (`customFields`, `customValues`) with the field policies of the route's entity, in the
 * record's company. Nothing changes when the entity has no stored field policy.
 */
export function createDeclaredRouteFieldAfter(deps: FieldResponseDeps = defaultDeps) {
  return async (
    request: InterceptorRequest,
    response: InterceptorResponse,
    context: InterceptorContext,
  ): Promise<InterceptorAfterResult> => {
    if (request.method !== 'GET' || (context.responseKind !== undefined && context.responseKind !== 'json')) return {}
    const match = matchDeclaredRoute(deps.routes(), context.routePattern, request.url)
    if (!match || !isRecord(response.body)) return {}
    const subject = interceptorSubject(context, context.requireFeatures ?? [])
    const tenantId = subject?.tenantId ?? nonEmpty(context.tenantId)
    if (!tenantId) return {}
    const access = await deps.resolveFieldAccess(context.container, match.route.entityId, tenantId, subject)
    if (!access) return {}
    const merge = projectSiblingPayload(response.body, match.recordId, access)
    if (isFlatRecordPayload(response.body, match.recordId)) return { replace: merge }
    return Object.keys(merge).length > 0 ? { merge } : {}
  }
}

function readActionLogQueryParams(url: string): {
  names: string[]
  sortField: string | null
  resourceKind: string | null
  includeRelated: boolean
} {
  try {
    const params = new URL(url, 'http://localhost').searchParams
    const rawFieldName = params.get('fieldName')
    const names = rawFieldName ? rawFieldName.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) : []
    const sortField = params.get('sortField')?.trim() || null
    const resourceKind = params.get('resourceKind')?.trim() || null
    const includeRelatedRaw = params.get('includeRelated')?.trim().toLowerCase() ?? ''
    const includeRelated = includeRelatedRaw === 'true' || includeRelatedRaw === '1'
    return { names, sortField, resourceKind, includeRelated }
  } catch {
    return { names: [], sortField: null, resourceKind: null, includeRelated: false }
  }
}

function selectActionLogCandidateEntities(
  entities: readonly string[],
  resourceKind: string | null,
  includeRelated: boolean,
  resourceKindsOf?: (entityId: string) => readonly string[],
): string[] {
  if (!resourceKind || includeRelated || !resourceKindsOf) return [...entities]
  return entities.filter((entityId) => {
    const kinds = resourceKindsOf(entityId)
    if (kinds.length === 0) return true
    return kinds.includes(resourceKind)
  })
}

/**
 * Request-scope `before` hook for the action log list:
 * - A `fieldName` filter naming a masked or hidden field the caller cannot read in every company is refused
 *   (it would reveal which records changed the field).
 * - `?sortField=field` is refused whenever any governed field in scope is masked or hidden (narrowed by
 *   `resourceKind` when provided and `includeRelated` is not true), because SQL orders by the unredacted
 *   `primary_changed_field` column.
 */
export function createActionLogFilterFieldBefore(deps: FieldResponseDeps = defaultDeps) {
  return async (request: InterceptorRequest, context: InterceptorContext): Promise<InterceptorBeforeResult> => {
    const { names, sortField, resourceKind, includeRelated } = readActionLogQueryParams(request.url)
    const sortingByField = sortField === 'field'
    if (names.length === 0 && !sortingByField) return { ok: true }
    const subject = interceptorSubject(context, [])
    const tenantId = subject?.tenantId ?? nonEmpty(context.tenantId)
    if (!tenantId) return { ok: true }
    const candidates = selectActionLogCandidateEntities(
      deps.fieldBoundEntities(),
      resourceKind,
      includeRelated,
      deps.resourceKindsOf,
    )
    for (const entityId of candidates) {
      const access = await deps.resolveFieldAccess(context.container, entityId, tenantId, subject)
      if (!access) continue
      const filterUnreadable = names.some((name) => {
        const field = governedFieldOfKey(name, access.governed, false) ?? resolveGovernedField(`cf:${name.trim()}`, access.governed)
        if (!field) return false
        const level = access.cell(field, null).level
        return level === 'masked' || level === 'hidden'
      })
      const sortUnreadable = sortingByField && Array.from(access.governed.keys()).some((field) => {
        const level = access.cell(field, null).level
        return level === 'masked' || level === 'hidden'
      })
      if (!filterUnreadable && !sortUnreadable) continue
      const { translate } = await resolveTranslations()
      return {
        ok: false,
        statusCode: 403,
        code: ACCESS_SCOPE_FIELD_QUERY_DENIED,
        message: translate('access_scopes.errors.auditFieldFilterDenied', 'You cannot filter the history by this field.'),
      }
    }
    return { ok: true }
  }
}

export type FieldTimelineTarget = {
  routePath: string
  entityId: string
  aggregateFields: readonly string[]
}

export const DEAL_TIMELINE_FIELD_TARGET: FieldTimelineTarget = {
  routePath: 'customers/deals/timeline',
  entityId: 'customers:customer_deal',
  aggregateFields: ['value_amount', 'probability'],
}

export type FieldTimelineDeps = {
  resolveFieldAccess: FieldAccessResolverFactory
  loadOrganizations: (container: InterceptorContext['container'], entityId: string, ids: readonly string[], tenantId: string) => Promise<Map<string, string | null>>
}

const defaultTimelineDeps: FieldTimelineDeps = {
  resolveFieldAccess: defaultResolveFieldAccess,
  loadOrganizations: async (container, entityId, ids, tenantId) => {
    const targets = await defaultLoadFieldWriteTargets(container, { entityId, ids, tenantId, fields: [] })
    return new Map([...targets].map(([id, target]) => [id, target.organizationId]))
  },
}

function collectTimelineItems(body: Record<string, unknown>): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = []
  if (Array.isArray(body.items)) items.push(...body.items.filter(isRecord))
  for (const lane of Array.isArray(body.lanes) ? body.lanes : []) {
    if (!isRecord(lane)) continue
    for (const cell of Array.isArray(lane.cells) ? lane.cells : []) {
      if (isRecord(cell) && Array.isArray(cell.items)) items.push(...cell.items.filter(isRecord))
    }
  }
  return items
}

function protectTimelineItem(
  item: Record<string, unknown>,
  access: FieldAccessResolver,
  organizationId: string | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...item }
  const existing = isRecord(item[RECORD_ACCESS_META_KEY]) ? item[RECORD_ACCESS_META_KEY] as RecordAccessMeta : {}
  const levels: Record<string, FieldAccessLevel> = { ...(existing.fields ?? {}) }
  for (const field of access.governed.keys()) {
    const level = access.cell(field, organizationId).level
    const keys = fieldKeyVariants(field).filter((key) => Object.prototype.hasOwnProperty.call(item, key))
    for (const key of keys) {
      levels[key] = level
      if (level === 'masked' || level === 'hidden') next[key] = null
    }
  }
  next[RECORD_ACCESS_META_KEY] = { ...existing, fields: levels }
  return next
}

function withoutAmounts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAmounts)
  if (!isRecord(value)) return value
  const next: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    next[key] = key === 'amounts' && Array.isArray(entry) ? [] : withoutAmounts(entry)
  }
  return next
}

/**
 * Request-scope `after` hook for timeline-style routes that build their items outside the CRUD projector. Governed
 * fields of each item are set to null when masked or hidden in the item's company (the item keeps its shape and
 * gains `_access.fields`). Currency totals (`amounts`) are emptied unless every aggregate source field is readable
 * tenant-wide, so totals are no oracle for masked values.
 */
export function createTimelineFieldAfter(target: FieldTimelineTarget, deps: FieldTimelineDeps = defaultTimelineDeps) {
  return async (
    request: InterceptorRequest,
    response: InterceptorResponse,
    context: InterceptorContext,
  ): Promise<InterceptorAfterResult> => {
    if (request.method !== 'GET' || !isRecord(response.body)) return {}
    const subject = interceptorSubject(context, context.requireFeatures ?? [])
    const tenantId = subject?.tenantId ?? nonEmpty(context.tenantId)
    if (!tenantId) return {}
    const access = await deps.resolveFieldAccess(context.container, target.entityId, tenantId, subject)
    if (!access) return {}
    const items = collectTimelineItems(response.body)
    const ids = Array.from(new Set(items.map((item) => nonEmpty(item.id)).filter((id): id is string => id !== null))).sort(compareCodeUnits)
    const organizations = ids.length > 0 ? await deps.loadOrganizations(context.container, target.entityId, ids, tenantId) : new Map<string, string | null>()
    const protect = (item: unknown) => (isRecord(item) ? protectTimelineItem(item, access, organizations.get(nonEmpty(item.id) ?? '') ?? null) : item)
    const aggregatesReadable = target.aggregateFields.every((field) => {
      const governed = resolveGovernedField(field, access.governed)
      if (!governed) return true
      const level = access.cell(governed, null).level
      return level !== 'masked' && level !== 'hidden'
    })
    const body = aggregatesReadable ? response.body : withoutAmounts(response.body) as Record<string, unknown>
    const merge: Record<string, unknown> = {}
    if (Array.isArray(body.items)) merge.items = body.items.map(protect)
    if (Array.isArray(body.lanes)) {
      merge.lanes = body.lanes.map((lane) => {
        if (!isRecord(lane) || !Array.isArray(lane.cells)) return lane
        return {
          ...lane,
          cells: lane.cells.map((cell) => (isRecord(cell) && Array.isArray(cell.items) ? { ...cell, items: cell.items.map(protect) } : cell)),
        }
      })
    }
    if (!aggregatesReadable && Array.isArray(body.columns)) merge.columns = body.columns
    return Object.keys(merge).length > 0 ? { merge } : {}
  }
}
