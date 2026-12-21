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

  const rbacService = container.resolve<RbacService>('rbacService')
  const allowedOrganizationIds: string[] = []
  const ids = [...organizations]
  if (ids.length === 1) {
    // Reuse the route's cached ACL for a single scope. Batch projection always reads organizations.
    const [organizationId] = ids
    if (await rbacService.userHasAllFeatures(auth.sub, [LAST_CONTACT_REQUIRED_FEATURE], { tenantId, organizationId })) {
      allowedOrganizationIds.push(organizationId)
    }
  } else {
    const acls = await rbacService.loadOrganizationAcls(auth.sub, tenantId, ids)
    for (const id of ids) {
      const acl = acls.get(id)
      if (acl && authorizeFeatures([LAST_CONTACT_REQUIRED_FEATURE], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
      })) allowedOrganizationIds.push(id)
    }
  }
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
