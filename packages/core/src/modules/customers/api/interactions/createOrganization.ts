import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CustomerDeal, CustomerEntity } from '../../data/entities'

const UUID_STRING_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type InteractionCreateScopeContext = {
  auth?: { sub?: string | null; tenantId?: string | null; isSuperAdmin?: boolean } | null
  container: { resolve: (key: string) => unknown }
  organizationScope?: { allowedIds?: string[] | null; filterIds?: string[] | null } | null
  organizationIds?: string[] | null
  selectedOrganizationId?: string | null
}

async function canManageInteractionsInOrganization(
  ctx: InteractionCreateScopeContext,
  tenantId: string,
  organizationId: string,
): Promise<boolean> {
  if (ctx.auth?.isSuperAdmin === true) return true
  if (ctx.selectedOrganizationId && ctx.selectedOrganizationId === organizationId) return true
  const actorSub = typeof ctx.auth?.sub === 'string' && ctx.auth.sub.trim().length > 0 ? ctx.auth.sub : null
  if (!actorSub) return false
  let rbac: RbacService | null = null
  try {
    rbac = (ctx.container.resolve('rbacService') as RbacService | undefined) ?? null
  } catch {
    rbac = null
  }
  if (!rbac || typeof rbac.userHasAllFeatures !== 'function') return false
  return rbac.userHasAllFeatures(actorSub, ['customers.interactions.manage'], { tenantId, organizationId })
}

/**
 * When a caller creates an interaction targeting a deal or customer in a
 * descendant organization while a parent organization is selected in the top
 * bar, infer the target record's organizationId if the caller omitted it and
 * the target resides inside the caller's allowed organization scope.
 */
export async function resolveInteractionCreateOrganization(
  raw: Record<string, unknown>,
  ctx: InteractionCreateScopeContext,
): Promise<Record<string, unknown>> {
  const hasExplicitOrg =
    (typeof raw.organizationId === 'string' && raw.organizationId.trim().length > 0) ||
    (typeof raw.organization_id === 'string' && raw.organization_id.trim().length > 0)
  if (hasExplicitOrg) return raw

  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) return raw

  const dealIdCandidate =
    typeof raw.dealId === 'string'
      ? raw.dealId
      : typeof raw.deal_id === 'string'
        ? raw.deal_id
        : null
  const entityIdCandidate =
    typeof raw.entityId === 'string'
      ? raw.entityId
      : typeof raw.entity_id === 'string'
        ? raw.entity_id
        : null
  const dealId =
    dealIdCandidate && UUID_STRING_REGEX.test(dealIdCandidate.trim()) ? dealIdCandidate.trim() : null
  const entityId =
    entityIdCandidate && UUID_STRING_REGEX.test(entityIdCandidate.trim())
      ? entityIdCandidate.trim()
      : null
  if (!dealId && !entityId) return raw

  const filterIds = Array.isArray(ctx.organizationScope?.filterIds)
    ? ctx.organizationScope.filterIds
    : Array.isArray(ctx.organizationIds)
      ? ctx.organizationIds
      : null
  const isUnrestricted = ctx.auth?.isSuperAdmin === true && filterIds === null
  if (!isUnrestricted && (!filterIds || filterIds.length === 0)) return raw

  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const scopeWhere = isUnrestricted ? {} : { organizationId: { $in: filterIds! } }

  if (dealId) {
    const deal = await findOneWithDecryption(
      em,
      CustomerDeal,
      { id: dealId, tenantId, deletedAt: null, ...scopeWhere },
      { fields: ['id', 'organizationId'] },
      { tenantId },
    )
    if (deal?.organizationId && (await canManageInteractionsInOrganization(ctx, tenantId, deal.organizationId))) {
      return { ...raw, organizationId: deal.organizationId }
    }
  }

  if (entityId) {
    const entity = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: entityId, tenantId, deletedAt: null, ...scopeWhere },
      { fields: ['id', 'organizationId'] },
      { tenantId },
    )
    if (entity?.organizationId && (await canManageInteractionsInOrganization(ctx, tenantId, entity.organizationId))) {
      return { ...raw, organizationId: entity.organizationId }
    }
  }

  return raw
}
