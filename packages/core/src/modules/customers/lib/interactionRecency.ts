import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { sql, type RawBuilder, type SqlBool } from 'kysely'
import { z } from 'zod'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { isAccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { E } from '#generated/entities.ids.generated'
import { resolveSharedChannelRelation } from './conversationShares'
import type { CustomerKyselyDb } from './kysely'
import { applyRelationalEmailVisibilityFilter, type SharedChannelRelation } from './visibilityFilter'

export const LAST_CONTACT_INTERACTION_TYPES = ['call', 'email', 'meeting'] as const
export const LAST_CONTACT_COMPLETED_STATUSES = ['done', 'completed'] as const
export const LAST_CONTACT_CHUNK_SIZE = 100
export const LAST_CONTACT_REQUIRED_FEATURE = 'customers.interactions.view'

export const NEXT_INTERACTION_REQUIRED_FEATURE = 'customers.interactions.view'
export const LINKED_COMPANY_REQUIRED_FEATURE = 'customers.companies.view'
export const NEXT_INTERACTION_LIST_FIELDS = [
  'next_interaction_at',
  'next_interaction_name',
  'next_interaction_ref_id',
  'next_interaction_icon',
  'next_interaction_color',
] as const

type FeatureScopeContext = {
  container: AwilixContainer
  auth: AuthContext | null
  organizationIds?: string[] | null
  selectedOrganizationId?: string | null
}

export async function resolveOrganizationsWithFeatures(input: {
  container: AwilixContainer
  auth: AuthContext | null
  tenantId: string | null
  organizationIds: readonly string[]
  features: readonly string[]
}): Promise<Map<string, Set<string>>> {
  const { container, auth, tenantId, organizationIds, features } = input
  const allowed = new Map(features.map((feature) => [feature, new Set<string>()]))
  const ids = [...new Set(organizationIds.filter((id) => typeof id === 'string' && id.trim().length > 0))]
  if (!auth || !tenantId || !ids.length || !features.length) return allowed
  const rbacService = container.resolve<RbacService>('rbacService')
  if (ids.length === 1) {
    const [organizationId] = ids
    for (const feature of features) {
      if (await rbacService.userHasAllFeatures(auth.sub, [feature], { tenantId, organizationId })) allowed.get(feature)?.add(organizationId)
    }
    return allowed
  }
  const acls = await rbacService.loadOrganizationAcls(auth.sub, tenantId, ids)
  for (const id of ids) {
    const acl = acls.get(id)
    if (!acl) continue
    for (const feature of features) {
      if (authorizeFeatures([feature], { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin })) allowed.get(feature)?.add(id)
    }
  }
  return allowed
}

export async function resolveOrganizationsWithFeature(input: {
  container: AwilixContainer
  auth: AuthContext | null
  tenantId: string | null
  organizationIds: readonly string[]
  feature: string
}): Promise<Set<string>> {
  const { feature, ...rest } = input
  const allowed = await resolveOrganizationsWithFeatures({ ...rest, features: [feature] })
  return allowed.get(feature) ?? new Set<string>()
}

export async function hasFeatureInListScope(ctx: FeatureScopeContext, feature: string): Promise<boolean> {
  const { container, auth } = ctx
  if (!auth) return false
  const tenantId = auth.tenantId ?? null
  const scopedIds = ctx.organizationIds?.length
    ? ctx.organizationIds
    : [ctx.selectedOrganizationId ?? auth.orgId ?? null].filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (!scopedIds.length) {
    const rbacService = container.resolve<RbacService>('rbacService')
    const acl = await rbacService.loadAcl(auth.sub, { tenantId, organizationId: null, tenantWide: true })
    return authorizeFeatures([feature], { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin })
  }
  const allowed = await resolveOrganizationsWithFeature({ container, auth, tenantId, organizationIds: scopedIds, feature })
  return scopedIds.every((id) => allowed.has(id))
}

export function readItemOrganizationId(item: Record<string, unknown>): string | null {
  const organizationId = typeof item.organization_id === 'string' ? item.organization_id : item.organizationId
  return typeof organizationId === 'string' && organizationId.length > 0 ? organizationId : null
}

export async function resolveListItemFeatureOrganizations(
  ctx: FeatureScopeContext,
  items: unknown[],
  features: readonly string[],
): Promise<Map<string, Set<string>>> {
  const organizationIds = items.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const organizationId = readItemOrganizationId(item as Record<string, unknown>)
    return organizationId ? [organizationId] : []
  })
  return resolveOrganizationsWithFeatures({
    container: ctx.container,
    auth: ctx.auth,
    tenantId: ctx.auth?.tenantId ?? null,
    organizationIds,
    features,
  })
}

export function redactNextInteraction<T extends Record<string, unknown>>(record: T): T {
  const redacted: Record<string, unknown> = { ...record }
  for (const field of NEXT_INTERACTION_LIST_FIELDS) {
    if (Object.hasOwn(redacted, field)) redacted[field] = null
  }
  return redacted as T
}

export function withNextInteractionFieldsDenied(allows: (field: string) => boolean): (field: string) => boolean {
  const denied = new Set<string>(NEXT_INTERACTION_LIST_FIELDS)
  return (field) => !denied.has(field) && allows(field)
}

export class InteractionRecencyError extends Error {
  constructor() {
    super('[internal] interaction recency failed')
    this.name = 'InteractionRecencyError'
  }
}

export type LastContactTarget = 'entity' | 'deal'
export type LastContactParent = { id: string; organizationId: string }
export type LastContactAccess = {
  allowedOrganizationIds: string[]
  viewerUserId: string | null
  accessPredicate: RawBuilder<SqlBool> | null
  sharedChannelRelation: SharedChannelRelation | null
}

type RecencyDatabase = {
  customer_interactions: CustomerKyselyDb['customer_interactions'] & { occurred_at: Date | string | null }
}

type LastContactParentRow = { parent_id: string; organization_id: string }

const parentColumns = { entity: 'entity_id', deal: 'deal_id' } as const
const parentIdSchema = z.string().uuid()

export async function resolveLastContactAccess(input: {
  container: AwilixContainer
  auth: AuthContext
  request: Request
  em: EntityManager
  tenantId: string
  target: LastContactTarget
  organizationIds: string[]
}): Promise<LastContactAccess> {
  const { container, auth, request, em, tenantId, target, organizationIds } = input
  const viewerUserId = auth && !auth.isApiKey ? auth.sub : null
  const denied: LastContactAccess = {
    allowedOrganizationIds: [], viewerUserId, accessPredicate: null, sharedChannelRelation: null,
  }
  const organizations = new Set(organizationIds.filter((id) => typeof id === 'string' && id.trim().length > 0))
  if (!auth || !organizations.size) return denied

  const allowedOrganizationIds = [...await resolveOrganizationsWithFeature({
    container, auth, tenantId, organizationIds: [...organizations], feature: LAST_CONTACT_REQUIRED_FEATURE,
  })]
  if (!allowedOrganizationIds.length) return denied

  const routeContext = getRouteFeatureContext(request)
  const subject = buildAccessSubject({
    auth,
    requiredFeatures: [LAST_CONTACT_REQUIRED_FEATURE],
    effectiveOrganizationId: routeContext ? routeContext.effectiveOrganizationId : undefined,
  })
  const guard = createRecordReadGuard(container, () => subject)
  const entityId = E.customers.customer_interaction
  if (guard.isActive) {
    if (!guard.subject) return denied
    const fieldHook = guard.access.fieldHook
    if (fieldHook && fieldHookAppliesTo(fieldHook, entityId)) {
      const parentColumn = parentColumns[target]
      try {
        await fieldHook.validateQuery(entityId, guard.subject, {
          filter: ['interaction_type', 'status', 'occurred_at', parentColumn],
          sort: ['occurred_at'],
          group: [parentColumn, 'organization_id'],
          aggregate: ['occurred_at'],
          search: [],
        })
      } catch (error) {
        if (isAccessFieldQueryDeniedError(error)) return denied
        throw error
      }
    }
  }
  const accessPredicate = await guard.rowPredicate(entityId, 'customer_interactions')
  const sharedChannelRelation = resolveSharedChannelRelation(em)
  return { allowedOrganizationIds, viewerUserId, accessPredicate, sharedChannelRelation }
}

export async function loadLastContactedAt(input: {
  em: EntityManager
  target: LastContactTarget
  parents: LastContactParent[]
  tenantId: string
  access: LastContactAccess
  requestNow: Date
}): Promise<Map<string, string | null>> {
  const { em, target, parents, tenantId, access, requestNow } = input
  const allowed = new Set(access.allowedOrganizationIds)
  const parentsById = new Map<string, LastContactParent>()
  const result = new Map<string, string | null>()
  for (const parent of parents) {
    if (!allowed.has(parent.organizationId) || typeof parent.id !== 'string') continue
    const id = parent.id.toLowerCase()
    if (!parentIdSchema.safeParse(id).success || parentsById.has(id)) continue
    parentsById.set(id, parent)
    result.set(parent.id, null)
  }
  if (!parentsById.size) return result

  const database = em.getKysely<RecencyDatabase>()
  const parentColumn = parentColumns[target]
  const kept = Array.from(parentsById.values())
  for (let offset = 0; offset < kept.length; offset += LAST_CONTACT_CHUNK_SIZE) {
    const chunk = kept.slice(offset, offset + LAST_CONTACT_CHUNK_SIZE)
    const chunkParents = sql<LastContactParentRow>`unnest(${sql.val(chunk.map((parent) => parent.id))}::uuid[], ${sql.val(chunk.map((parent) => parent.organizationId))}::uuid[])`
      .as<'last_contact_parents'>(sql`last_contact_parents(parent_id, organization_id)`)
    const rows = await database
      .selectFrom(chunkParents)
      .innerJoinLateral(
        (builder) => {
          let latest = builder.selectFrom('customer_interactions')
            .select('customer_interactions.occurred_at')
            .where('customer_interactions.tenant_id', '=', tenantId)
            .whereRef('customer_interactions.organization_id', '=', 'last_contact_parents.organization_id')
            .whereRef(`customer_interactions.${parentColumn}`, '=', 'last_contact_parents.parent_id')
            .where('customer_interactions.deleted_at', 'is', null)
            .where('customer_interactions.interaction_type', 'in', LAST_CONTACT_INTERACTION_TYPES)
            .where('customer_interactions.status', 'in', LAST_CONTACT_COMPLETED_STATUSES)
            .where('customer_interactions.occurred_at', 'is not', null)
            .where('customer_interactions.occurred_at', '<=', requestNow)
          if (target === 'deal') latest = latest.where('customer_interactions.deal_id', 'is not', null)
          if (access.accessPredicate) latest = latest.where(access.accessPredicate)
          return applyRelationalEmailVisibilityFilter(latest, {
            currentUserId: access.viewerUserId,
            sharedChannelRelation: access.sharedChannelRelation,
          })
            .orderBy('customer_interactions.occurred_at', 'desc')
            .limit(1)
            .as('latest')
        },
        (join) => join.onTrue(),
      )
      .select([
        'last_contact_parents.parent_id',
        'last_contact_parents.organization_id',
        'latest.occurred_at as last_contacted_at',
      ])
      .execute()

    for (const row of rows) {
      if (!row.parent_id) continue
      const parent = parentsById.get(row.parent_id.toLowerCase())
      if (!parent || row.organization_id !== parent.organizationId) continue
      const value = row.last_contacted_at
      if (value === null) continue
      result.set(parent.id, (typeof value === 'string' ? new Date(value) : value).toISOString())
    }
  }
  return result
}
