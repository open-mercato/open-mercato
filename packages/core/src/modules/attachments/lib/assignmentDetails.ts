import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import type { AttachmentAssignment } from './metadata'
import type { AssignmentLinkProvider, AssignmentLinkSpec, AssignmentReadPolicy } from './assignment-link-spec'
import type { CustomEntitySpec } from '@open-mercato/shared/modules/entities'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { classifyRecordsEntity } from '@open-mercato/core/modules/entities/lib/entityClassification'
import { assertEntityAclForRequest, resolveEntityAclRequirement } from '@open-mercato/core/modules/entities/lib/entityAcl'
import { RECORDS_VIEW_FEATURE } from '@open-mercato/core/modules/entities/lib/recordFeatures'
import { getApiInterceptorsForRoute } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { collectQuerySubscribers, entityIdToEventEntity } from '@open-mercato/shared/lib/query/query-extension-runner'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('attachments')

const LIBRARY_ENTITY_ID = 'attachments:library'
const DEFAULT_LABEL_FIELDS = [
  'label',
  'title',
  'name',
  'display_name',
  'displayName',
  'subject',
  'sku',
  'handle',
  'order_number',
  'quote_number',
  'invoice_number',
  'email',
  'company_name',
  'legal_name',
  'brand_name',
]

export type AssignmentEnrichment = {
  label?: string
  href?: string
}

export type AssignmentEnrichmentMap = Map<string, AssignmentEnrichment>

function camelToSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()
}

function snakeToCamel(value: string): string {
  return value.replace(/[_-](\w)/g, (_, c: string) => c.toUpperCase())
}

function normalizeValue(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length ? trimmed : null
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return null
}

function readRecordValue(record: Record<string, unknown>, field: string): string | null {
  if (!field) return null
  if (record[field] !== undefined) return normalizeValue(record[field])
  const snake = camelToSnake(field)
  if (snake !== field && record[snake] !== undefined) return normalizeValue(record[snake])
  const camel = snakeToCamel(field)
  if (camel !== field && record[camel] !== undefined) return normalizeValue(record[camel])
  return null
}

function isUuid(value: string | null | undefined): boolean {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim())
}

function hasReadHooks(route: string): boolean {
  return getApiInterceptorsForRoute(route, 'GET').length > 0
}

function hasQueryHooks(entityId: string): boolean {
  const eventEntity = entityIdToEventEntity(entityId)
  return collectQuerySubscribers(`${eventEntity}.querying`).length > 0
    || collectQuerySubscribers(`${eventEntity}.queried`).length > 0
}

type AssignmentAuthorizationContext = {
  auth: NonNullable<AuthContext>
  container: AwilixContainer
}

export async function resolveAssignmentEnrichments(
  assignments: AttachmentAssignment[],
  opts: {
    queryEngine?: QueryEngine | null
    tenantId: string
    organizationId: string | null
    authorization?: AssignmentAuthorizationContext
  },
): Promise<AssignmentEnrichmentMap> {
  const map: AssignmentEnrichmentMap = new Map()
  const { queryEngine, tenantId, organizationId, authorization } = opts
  if (!assignments.length || !queryEngine || !organizationId || !authorization) return map
  const { auth, container } = authorization
  if (!auth?.sub || !tenantId || auth.tenantId !== tenantId || auth.orgId !== organizationId) return map

  const grouped = new Map<string, Set<string>>()
  for (const assignment of assignments) {
    const type = assignment?.type?.trim()
    const id = assignment?.id?.trim()
    if (!type || type === LIBRARY_ENTITY_ID || !isUuid(id)) continue
    if (assignment.label && assignment.href) continue
    const ids = grouped.get(type) ?? new Set<string>()
    ids.add(id)
    grouped.set(type, ids)
  }
  if (!grouped.size) return map

  try {
    const em = container.resolve<EntityManager>('em')
    const rbac = container.resolve<RbacService>('rbacService')
    const scope = { tenantId, organizationId }
    const readDecisions = new Map<string, Promise<boolean>>()
    const canRead = (feature: string) => {
      const cached = readDecisions.get(feature)
      if (cached) return cached
      const allowed = rbac.userHasAllFeatures(auth.sub, [feature], scope)
      readDecisions.set(feature, allowed)
      return allowed
    }
    const modules = getModules()
    const entitySpecs = new Map<string, CustomEntitySpec>()
    for (const moduleEntry of modules) {
      for (const spec of (moduleEntry.customEntities ?? []) as CustomEntitySpec[]) {
        if (!entitySpecs.has(spec.id)) entitySpecs.set(spec.id, spec)
      }
    }
    const moduleIds = new Set(modules.map((moduleEntry) => moduleEntry.id))
    const linkSpecsByModule = new Map<string, ReturnType<AssignmentLinkProvider> | null>()
    const findLinkSpec = (entityId: string): AssignmentLinkSpec | undefined => {
      const moduleId = entityId.split(':', 1)[0]
      if (!moduleIds.has(moduleId)) return
      if (!linkSpecsByModule.has(moduleId)) {
        const key = `attachmentAssignmentLinks.${moduleId}`
        const specs = container.hasRegistration(key) ? container.resolve<AssignmentLinkProvider>(key)() : null
        linkSpecsByModule.set(moduleId, specs)
      }
      const specs = linkSpecsByModule.get(moduleId)
      return specs && Object.hasOwn(specs, entityId) ? specs[entityId] : undefined
    }
    for (const [entityId, ids] of grouped) {
      try {
        const linkSpec = findLinkSpec(entityId)
        const parent = linkSpec?.parent
        if (parent && (hasQueryHooks(parent.entityId) || (parent.route && hasReadHooks(parent.route)))) continue
        const declaredRequirement = resolveEntityAclRequirement(entityId)
        if (declaredRequirement?.platformOnly) continue
        const readPolicies: AssignmentReadPolicy[] = []
        if (linkSpec) {
          for (const policy of linkSpec.readPolicies) {
            if (!hasReadHooks(policy.route) && await canRead(policy.feature)) readPolicies.push(policy)
          }
          if (!readPolicies.length) continue
        } else if (!moduleIds.has('entities') || !moduleIds.has('query_index')
          || queryEngine instanceof BasicQueryEngine || hasReadHooks('entities/records')
          || !await canRead(RECORDS_VIEW_FEATURE)) continue
        // These reads do not participate in the source endpoint's query pipeline.
        if (hasQueryHooks(entityId)) continue
        const classification = await classifyRecordsEntity(em, entityId, scope)
        if (linkSpec ? classification.kind !== 'system' : classification.kind !== 'custom') continue
        if (!linkSpec || declaredRequirement) {
          await assertEntityAclForRequest({
            auth, entityId, action: 'view', rbac,
            isCustomEntity: !linkSpec, isRestricted: classification.restricted,
          })
        }

        if (parent) {
          // The engine drops predicates for missing joined columns. Validate the
          // actual parent table before allowing it to participate in the lookup.
          await em.getKysely<Record<string, Record<string, unknown>>>()
            .selectFrom(parent.table)
            .select(['id', 'tenant_id', 'organization_id', 'deleted_at', ...(parent.kind ? ['kind'] : [])])
            .limit(0)
            .execute()
        }
        const kinds = readPolicies.flatMap((policy) => policy.kind ? [policy.kind] : [])
        const customLabel = entitySpecs.get(entityId)?.labelField
        const candidates = linkSpec?.labelFields ?? [...(customLabel ? [customLabel] : []), ...DEFAULT_LABEL_FIELDS]
        const fields = [...new Set(['id', ...candidates, ...(linkSpec?.extraFields ?? [])])]
        const allowedIds = [...ids]
        for (let offset = 0; offset < allowedIds.length; offset += 100) {
          const batch = allowedIds.slice(offset, offset + 100)
          const result = await queryEngine.query<Record<string, unknown>>(entityId, {
            ...scope,
            fields,
            filters: {
              id: { $in: batch },
              ...(kinds.length ? { 'base.kind': { $in: kinds } } : {}),
              // Qualified base predicates cannot fall back to an index field or
              // silently disappear when a scope column is missing.
              ...(linkSpec ? { 'base.tenant_id': tenantId, 'base.organization_id': organizationId } : {}),
              ...(parent ? {
                'parent.tenant_id': tenantId,
                'parent.organization_id': organizationId,
                'parent.deleted_at': null,
                ...(parent.kind ? { 'parent.kind': parent.kind } : {}),
              } : {}),
            },
            ...(parent ? {
              joins: [{ alias: 'parent', table: parent.table, from: { field: parent.foreignKey }, to: { field: 'id' }, type: 'inner' }],
            } : {}),
            ...(linkSpec ? { omitAutomaticTenantOrgScope: true } : { forceCustomEntityStorage: true }),
            page: { pageSize: batch.length },
          })
          for (const record of result.items ?? []) {
            const recordId = normalizeValue(record.id)
            if (!recordId || !batch.includes(recordId) || (kinds.length && !kinds.includes(String(record.kind)))) continue
            const label = candidates.map((field) => readRecordValue(record, field)).find((value): value is string => Boolean(value))
              ?? ([readRecordValue(record, 'first_name'), readRecordValue(record, 'last_name')].filter(Boolean).join(' ') || undefined)
            const href = linkSpec?.buildHref?.({ id: recordId, field: (name) => readRecordValue(record, name) }) ?? undefined
            if (label || href) map.set(`${entityId}:${recordId}`, { label, href })
          }
        }
      } catch (error) {
        if (isCrudHttpError(error) && error.status === 403) continue
        reportAssignmentEnrichmentFailure(error)
      }
    }
  } catch (error) {
    reportAssignmentEnrichmentFailure(error)
  }
  return map
}

function reportAssignmentEnrichmentFailure(error: unknown): void {
  const failure = new Error('[internal] Failed to resolve authorized assignment details')
  getTelemetryRuntime()?.reportError(failure, {
    module: 'attachments', code: 'attachments.assignment_enrichment_failed',
  })
  logger.warn(failure.message, { errorType: error instanceof Error ? error.name : typeof error })
}

export function applyAssignmentEnrichments(
  assignments: AttachmentAssignment[],
  enrichments: AssignmentEnrichmentMap,
): AttachmentAssignment[] {
  if (!enrichments.size) return assignments
  return assignments.map((assignment) => {
    if (!assignment || !assignment.type || !assignment.id) return assignment
    const key = `${assignment.type}:${assignment.id}`
    const detail = enrichments.get(key)
    if (!detail) return assignment
    const next: AttachmentAssignment = { ...assignment }
    if (!next.label && detail.label) next.label = detail.label
    if (!next.href && detail.href) next.href = detail.href
    return next
  })
}
