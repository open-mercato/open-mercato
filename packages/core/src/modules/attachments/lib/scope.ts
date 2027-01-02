import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from './access'

export type AttachmentScopePair = {
  organizationId: string | null
  tenantId: string | null
}

export type AttachmentScopeCandidate = {
  organizationId?: string | null
  tenantId?: string | null
}

export type AttachmentReadRequestScope = {
  denied: boolean
  organizationId: string | null
  organizationIds?: string[] | null
}

function normalizeScopeValue(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return value ?? null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function isValidAttachmentScopePair(candidate: AttachmentScopeCandidate): boolean {
  const organizationId = normalizeScopeValue(candidate.organizationId)
  const tenantId = normalizeScopeValue(candidate.tenantId)
  return (organizationId === null) === (tenantId === null)
}

/**
 * Returns the first candidate whose tenant/organization columns form a valid
 * "both set or both null" scope pair (blank/whitespace treated as null), or
 * `null` when no candidate satisfies the invariant. Copy/clone sites use this
 * to carry a scope pair across as a unit instead of coalescing the two columns
 * independently, which is what allows a partial-null row to be constructed.
 */
export function resolveAttachmentScopePair(
  ...candidates: Array<AttachmentScopeCandidate | null | undefined>
): AttachmentScopePair | null {
  for (const candidate of candidates) {
    if (!candidate) continue
    const organizationId = normalizeScopeValue(candidate.organizationId)
    const tenantId = normalizeScopeValue(candidate.tenantId)
    if ((organizationId === null) === (tenantId === null)) {
      return { organizationId, tenantId }
    }
  }
  return null
}

/**
 * Resolves the set of organization IDs an attachment read route may access:
 * - `null`: all organizations in the caller's tenant (explicitly resolved "All
 *   organizations" scope, superadmin, or anonymous).
 * - `string[]`: bounded set of authorized organization IDs (`[]` = deny-all).
 *
 * Legacy callers/mocks that omit `organizationIds` stay single-org when
 * `organizationId` is set and fail closed (`[]`) for authenticated
 * non-superadmin callers with no resolved organization.
 */
export function resolveAttachmentReadOrganizationIds(
  requestScope: AttachmentReadRequestScope,
  auth: AuthContext | null | undefined,
): string[] | null {
  if (requestScope.denied) return []
  if (requestScope.organizationIds !== undefined) {
    return requestScope.organizationIds
  }
  if (requestScope.organizationId) {
    return [requestScope.organizationId]
  }
  if (!auth || isSuperAdminAuth(auth)) {
    return null
  }
  return []
}

/**
 * Builds the `organizationId` predicate for attachment read queries.
 * When reading across all organizations for a non-superadmin (`null`), requires
 * `organizationId: { $ne: null }` so invalid partial-null rows (#2107) stay
 * unreachable even at the lookup boundary.
 */
export function buildAttachmentReadOrganizationFilter(
  organizationIds: readonly string[] | null,
  options?: { isSuperAdmin?: boolean },
): Record<string, unknown> {
  if (organizationIds === null) {
    return options?.isSuperAdmin ? {} : { organizationId: { $ne: null } }
  }
  if (organizationIds.length === 1) {
    return { organizationId: organizationIds[0] }
  }
  return { organizationId: { $in: [...organizationIds] } }
}

/**
 * Binds `auth.orgId` to the attachment's own organization when (and only when)
 * the attachment is fully scoped to the caller's tenant and its organization is
 * authorized by `requestScope`. Downstream `checkAttachmentAccess`, live RBAC
 * subject projection, parent-entity ACL checks, and owner resolvers then
 * evaluate in the attachment's actual organization rather than the caller's
 * home organization (#14717).
 */
export function bindAttachmentAuthToAuthorizedOrganization<T extends AuthContext>(
  auth: T,
  requestScope: AttachmentReadRequestScope,
  attachment: AttachmentScopeCandidate,
): T {
  if (!auth) return auth
  const fallbackAuth = { ...auth, orgId: requestScope.organizationId } as T
  if (requestScope.denied) return fallbackAuth
  const attachmentOrgId = normalizeScopeValue(attachment.organizationId)
  const attachmentTenantId = normalizeScopeValue(attachment.tenantId)
  const authTenantId = normalizeScopeValue(auth.tenantId)
  if (!attachmentOrgId || !attachmentTenantId || !authTenantId || attachmentTenantId !== authTenantId) {
    return fallbackAuth
  }
  const readOrgIds = resolveAttachmentReadOrganizationIds(requestScope, auth)
  if (readOrgIds === null || readOrgIds.includes(attachmentOrgId)) {
    return { ...auth, orgId: attachmentOrgId } as T
  }
  return fallbackAuth
}
