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
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AccessScopeCommandDeclaration } from '../lib/declarations'
import { ACCESS_SCOPE_FIELD_QUERY_DENIED, fieldKeyVariants, resolveGovernedField } from '../lib/fieldAccess'
import { compareCodeUnits } from '../lib/resolution'
import { maskActionLogEntry, projectSiblingPayload } from '../lib/fieldResponses'
import { matchDeclaredRoute } from '../lib/recordInterceptors'
import { getAccessScopeRegistry, type AccessScopeRegistry } from '../lib/registry'
import type { FieldAccessResolver } from './accessScopeFieldHook'
import { defaultLoadFieldWriteTargets, defaultResolveFieldAccess, type FieldAccessResolverFactory } from './fieldWrites'

export const AUDIT_ACTION_LOG_ROUTE = 'audit_logs/audit-logs/actions'
export const AUDIT_ACTION_LOG_EXPORT_ROUTE = 'audit_logs/audit-logs/actions/export'

type DeclaredRoute = AccessScopeRegistry['routes'][number]

export type FieldResponseDeps = {
  routes: () => readonly DeclaredRoute[]
  commands: () => ReadonlyMap<string, AccessScopeCommandDeclaration & { moduleId: string }>
  fieldBoundEntities: () => string[]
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

const defaultDeps: FieldResponseDeps = {
  routes: () => getAccessScopeRegistry().routes,
  commands: () => getAccessScopeRegistry().commands,
  fieldBoundEntities: listFieldBoundEntities,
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
    return Object.keys(merge).length > 0 ? { merge } : {}
  }
}

function entityOfCommand(deps: FieldResponseDeps, commandId: unknown): string | null {
  return typeof commandId === 'string' ? deps.commands().get(commandId)?.entityId ?? null : null
}

/**
 * Request-scope `after` hook for the action log list (the source of record history): masks or drops governed
 * fields in `snapshotBefore`, `snapshotAfter` and `changes` of each entry, with the decision of the entry's
 * organization (an entry without one is unlocked only by a tenant-wide grant). An entry is tied to a record
 * type through its declared command, or through a resource kind another entry of the page ties.
 */
export function createActionLogFieldAfter(deps: FieldResponseDeps = defaultDeps) {
  return async (
    _request: InterceptorRequest,
    response: InterceptorResponse,
    context: InterceptorContext,
  ): Promise<InterceptorAfterResult> => {
    const items = response.body.items
    if (!Array.isArray(items) || items.length === 0) return {}
    const kindEntities = new Map<string, string>()
    for (const item of items) {
      if (!isRecord(item)) continue
      const entityId = entityOfCommand(deps, item.commandId)
      const kind = nonEmpty(item.resourceKind)
      if (entityId && kind && !kindEntities.has(kind)) kindEntities.set(kind, entityId)
    }
    const subject = interceptorSubject(context, [])
    const resolvers = new Map<string, Promise<FieldAccessResolver | null>>()
    const resolverFor = (entityId: string, tenantId: string) => {
      const key = `${entityId}\u0000${tenantId}`
      let pending = resolvers.get(key)
      if (!pending) {
        pending = deps.resolveFieldAccess(context.container, entityId, tenantId, subject)
        resolvers.set(key, pending)
      }
      return pending
    }
    const masked = await Promise.all(items.map(async (item) => {
      if (!isRecord(item)) return item
      const entityId = entityOfCommand(deps, item.commandId) ?? kindEntities.get(nonEmpty(item.resourceKind) ?? '') ?? null
      const tenantId = nonEmpty(item.tenantId) ?? subject?.tenantId ?? nonEmpty(context.tenantId)
      if (!entityId || !tenantId) return item
      const access = await resolverFor(entityId, tenantId)
      if (!access) return item
      return maskActionLogEntry(item, access)
    }))
    return masked.some((entry, index) => entry !== items[index]) ? { merge: { items: masked } } : {}
  }
}

function readFieldNameFilter(url: string): string[] {
  try {
    const raw = new URL(url, 'http://localhost').searchParams.get('fieldName')
    return raw ? raw.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0) : []
  } catch {
    return []
  }
}

async function auditFieldDenied(): Promise<InterceptorBeforeResult> {
  const { translate } = await resolveTranslations()
  return {
    ok: false,
    statusCode: 403,
    code: ACCESS_SCOPE_FIELD_QUERY_DENIED,
    message: translate(
      'access_scopes.errors.auditExportFieldDenied',
      'The export would include protected field values. Review the changes in the action log instead.',
    ),
  }
}

/**
 * Request-scope `before` hook for the action log list: a `fieldName` filter naming a masked or hidden field the
 * caller cannot read in every company is refused (it would tell which records changed the field).
 */
export function createActionLogFilterFieldBefore(deps: FieldResponseDeps = defaultDeps) {
  return async (request: InterceptorRequest, context: InterceptorContext): Promise<InterceptorBeforeResult> => {
    const names = readFieldNameFilter(request.url)
    if (names.length === 0) return { ok: true }
    const subject = interceptorSubject(context, [])
    const tenantId = subject?.tenantId ?? nonEmpty(context.tenantId)
    if (!tenantId) return { ok: true }
    for (const entityId of deps.fieldBoundEntities()) {
      const access = await deps.resolveFieldAccess(context.container, entityId, tenantId, subject)
      if (!access) continue
      const unreadable = names.some((name) => {
        const field = resolveGovernedField(name, access.governed) ?? resolveGovernedField(`cf:${name}`, access.governed)
        if (!field) return false
        const level = access.cell(field, null).level
        return level === 'masked' || level === 'hidden'
      })
      if (!unreadable) continue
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

/**
 * Request-scope `before` hook for the action log export (CSV, not rewritable after the handler): refuses the
 * export when a field-bound record type has a masked or hidden field the caller cannot read in every company.
 */
export function createActionLogExportFieldBefore(deps: FieldResponseDeps = defaultDeps) {
  return async (_request: InterceptorRequest, context: InterceptorContext): Promise<InterceptorBeforeResult> => {
    const subject = interceptorSubject(context, [])
    const tenantId = subject?.tenantId ?? nonEmpty(context.tenantId)
    if (!tenantId) return { ok: true }
    for (const entityId of deps.fieldBoundEntities()) {
      const access = await deps.resolveFieldAccess(context.container, entityId, tenantId, subject)
      if (!access) continue
      const unreadable = [...access.governed.keys()].some((field) => {
        const level = access.cell(field, null).level
        return level === 'masked' || level === 'hidden'
      })
      if (unreadable) return auditFieldDenied()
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
