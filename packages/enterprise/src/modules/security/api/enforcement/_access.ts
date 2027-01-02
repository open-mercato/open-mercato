import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { EnforcementAudience } from '../../data/constants'
import {
  canAccessFeatureOrganization,
  hasAnyFeatureOrganizationAccess,
  resolveAllowedFeatureOrganizationIds,
  type FeatureOrganizationRbacService,
} from '../../lib/feature-organization-scope'

export const SECURITY_ADMIN_MANAGE_FEATURE = 'security.admin.manage'
export const PORTAL_MFA_POLICY_MANAGE_FEATURE = 'security.portal_mfa.manage'

type EnforcementAccessRbacService = FeatureOrganizationRbacService & {
  userHasAllFeatures: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

export type EnforcementAccessContext = {
  auth: { sub: string; tenantId?: string | null; orgId?: string | null }
  container: SoftResolver & { resolve: <T = unknown>(name: string) => T }
  organizationScope?: (Pick<OrganizationScope, 'selectedId'> & { filterIds?: readonly string[] | null }) | null
}

export type EnforcementAudienceAccess = {
  backoffice: boolean
  portal: boolean
}

function normalizeId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export async function resolveEnforcementAudienceAccess(
  ctx: EnforcementAccessContext,
): Promise<EnforcementAudienceAccess> {
  const rbacService = ctx.container.resolve<EnforcementAccessRbacService>('rbacService')
  const tenantId = normalizeId(ctx.auth.tenantId)
  const selectedOrganizationId = normalizeId(ctx.organizationScope?.selectedId)
  const scopedFilterIds = Array.isArray(ctx.organizationScope?.filterIds)
    ? ctx.organizationScope.filterIds
        .map((value) => normalizeId(value))
        .filter((value): value is string => value !== null)
    : null
  if (tenantId && typeof rbacService?.resolveFeatureOrganizationAccess === 'function') {
    if (selectedOrganizationId) {
      const canManageBackoffice = await canAccessFeatureOrganization(
        ctx.container,
        ctx.auth.sub,
        tenantId,
        selectedOrganizationId,
        [[SECURITY_ADMIN_MANAGE_FEATURE]],
      )
      if (canManageBackoffice) return { backoffice: true, portal: true }
      const canManagePortal = await canAccessFeatureOrganization(
        ctx.container,
        ctx.auth.sub,
        tenantId,
        selectedOrganizationId,
        [[PORTAL_MFA_POLICY_MANAGE_FEATURE]],
      )
      return { backoffice: false, portal: canManagePortal }
    }
    if (scopedFilterIds !== null) {
      if (scopedFilterIds.length === 0) return { backoffice: false, portal: false }
      const filterSet = new Set(scopedFilterIds)
      const backofficeAllowed = await resolveAllowedFeatureOrganizationIds(
        ctx.container,
        ctx.auth.sub,
        tenantId,
        [[SECURITY_ADMIN_MANAGE_FEATURE]],
      )
      if (backofficeAllowed === null || backofficeAllowed.some((id) => filterSet.has(id))) {
        return { backoffice: true, portal: true }
      }
      const portalAllowed = await resolveAllowedFeatureOrganizationIds(
        ctx.container,
        ctx.auth.sub,
        tenantId,
        [[PORTAL_MFA_POLICY_MANAGE_FEATURE]],
      )
      return {
        backoffice: false,
        portal: portalAllowed === null || portalAllowed.some((id) => filterSet.has(id)),
      }
    }
    const canManageBackoffice = await hasAnyFeatureOrganizationAccess(
      ctx.container,
      ctx.auth.sub,
      tenantId,
      [[SECURITY_ADMIN_MANAGE_FEATURE]],
    )
    if (canManageBackoffice) return { backoffice: true, portal: true }
    const canManagePortal = await hasAnyFeatureOrganizationAccess(
      ctx.container,
      ctx.auth.sub,
      tenantId,
      [[PORTAL_MFA_POLICY_MANAGE_FEATURE]],
    )
    return { backoffice: false, portal: canManagePortal }
  }
  const fallbackOrganizationId = ctx.organizationScope !== undefined
    ? (selectedOrganizationId ?? (scopedFilterIds?.length === 1 ? scopedFilterIds[0] : null))
    : normalizeId(ctx.auth.orgId)
  const scope = {
    tenantId,
    organizationId: fallbackOrganizationId,
  }
  const canManageBackoffice = await rbacService.userHasAllFeatures(ctx.auth.sub, [SECURITY_ADMIN_MANAGE_FEATURE], scope)
  if (canManageBackoffice) return { backoffice: true, portal: true }
  const canManagePortal = await rbacService.userHasAllFeatures(ctx.auth.sub, [PORTAL_MFA_POLICY_MANAGE_FEATURE], scope)
  return { backoffice: false, portal: canManagePortal }
}

export function canAccessEnforcementAudience(
  access: EnforcementAudienceAccess,
  audience: EnforcementAudience,
): boolean {
  return audience === EnforcementAudience.PORTAL ? access.portal : access.backoffice
}

export async function assertEnforcementAudienceAccess(
  ctx: EnforcementAccessContext,
  audience: EnforcementAudience,
): Promise<void> {
  const access = await resolveEnforcementAudienceAccess(ctx)
  if (!canAccessEnforcementAudience(access, audience)) {
    throw forbidden('Forbidden')
  }
}
