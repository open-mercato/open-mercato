import { authorizeFeatures, isAclFeatureRemoved } from '@open-mercato/shared/security/featurePolicy'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('catalog')

export const CATALOG_PRICING_VIEW_FEATURES = ['catalog.pricing.view'] as const
// Deprecated bridge preserving existing catalog.pricing.manage API keys/roles during 0.12.x (earliest-removal=0.13.0).
export const LEGACY_CATALOG_PRICING_VIEW_FEATURES = ['catalog.pricing.manage'] as const

export type CatalogPricingViewAccess = {
  allowedOrganizationIds: Set<string>
  defaultAllowed: boolean
}

export const DENIED_PRICING_VIEW_ACCESS: CatalogPricingViewAccess = {
  allowedOrganizationIds: new Set<string>(),
  defaultAllowed: false,
}

export function isCatalogPricingViewAclAllowed(acl: {
  features: readonly string[]
  isSuperAdmin?: boolean
}): boolean {
  if (isAclFeatureRemoved('catalog.pricing.view')) return false
  return (
    authorizeFeatures(CATALOG_PRICING_VIEW_FEATURES, {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
    }) ||
    authorizeFeatures(LEGACY_CATALOG_PRICING_VIEW_FEATURES, {
      grantedFeatures: acl.features,
      unrestricted: acl.isSuperAdmin,
    })
  )
}

export async function resolveCatalogPricingViewAccess(params: {
  container: { resolve: <T = unknown>(key: string) => T }
  userId: string | null | undefined
  tenantId: string | null | undefined
  organizationIds: readonly string[] | null
  fallbackOrganizationId?: string | null
  selectionRejected?: boolean
  telemetryCode?: string
}): Promise<CatalogPricingViewAccess> {
  if (isAclFeatureRemoved('catalog.pricing.view')) return DENIED_PRICING_VIEW_ACCESS
  if (!params.userId || !params.tenantId || params.selectionRejected) {
    return DENIED_PRICING_VIEW_ACCESS
  }
  const candidateIds = params.organizationIds === null
    ? null
    : Array.from(
        new Set(
          [
            ...params.organizationIds,
            ...(params.fallbackOrganizationId ? [params.fallbackOrganizationId] : []),
          ]
            .filter((id): id is string => typeof id === 'string')
            .map((id) => id.trim())
            .filter((id) => id.length > 0),
        ),
      )
  if (candidateIds !== null && !candidateIds.length) return DENIED_PRICING_VIEW_ACCESS
  try {
    const rbac = params.container.resolve<RbacService>('rbacService')
    if (!rbac || typeof rbac.loadOrganizationAcls !== 'function') {
      return DENIED_PRICING_VIEW_ACCESS
    }
    const acls = await rbac.loadOrganizationAcls(params.userId, params.tenantId, candidateIds)
    const candidateSet = candidateIds === null ? null : new Set(candidateIds)
    const allowedOrganizationIds = new Set<string>()
    for (const [orgId, acl] of acls.entries()) {
      if (!orgId || (candidateSet && !candidateSet.has(orgId))) continue
      if (isCatalogPricingViewAclAllowed(acl)) {
        allowedOrganizationIds.add(orgId)
      }
    }
    const defaultAllowed = Boolean(
      params.fallbackOrganizationId && allowedOrganizationIds.has(params.fallbackOrganizationId),
    )
    return { allowedOrganizationIds, defaultAllowed }
  } catch (error) {
    logger.error('Failed to evaluate catalog.pricing.view access', { err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'catalog',
      code: params.telemetryCode ?? 'catalog.pricing_acl_check_failed',
    })
    return DENIED_PRICING_VIEW_ACCESS
  }
}

export function canViewCatalogPricingForOrg(
  organizationId: string | null | undefined,
  access: CatalogPricingViewAccess,
): boolean {
  if (typeof organizationId === 'string' && organizationId.trim().length > 0) {
    return access.allowedOrganizationIds.has(organizationId)
  }
  return access.defaultAllowed
}
