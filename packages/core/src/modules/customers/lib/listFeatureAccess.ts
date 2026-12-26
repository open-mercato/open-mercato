import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'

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
