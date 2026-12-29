import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'

export type AttachmentRequestScope = {
  /**
   * The caller's organization scope resolved to an explicitly empty set, so they can
   * reach no attachment at all. Routes MUST answer with their own not-found response:
   * widening back to `auth.orgId` would reopen the fail-open hole, and letting the
   * resolver throw turns the deny into an unhandled 500 (the file/image routes have no
   * `CrudHttpError` handler of their own).
   */
  denied: boolean
  organizationId: string | null
  /**
   * Organizations the caller is authorized to read in this request:
   * - `null`: all organizations in the caller's tenant (e.g. "All organizations"
   *   selected by a tenant-wide principal or superadmin).
   * - `string[]`: explicit set of authorized organization IDs (selected org +
   *   descendants, or bounded role organizations).
   */
  organizationIds?: string[] | null
}

/**
 * Resolve the organization an attachment request should act within.
 *
 * `auth.orgId` alone is NOT selected-organization aware for non-superadmin
 * principals: `applySuperAdminScope` only rewrites `orgId` from the
 * `om_selected_org` cookie for superadmins, so a regular multi-org admin who
 * switches the header organization keeps `auth.orgId` pinned to their own home
 * organization. The CRUD factory and other org-scoped routes derive the active
 * organization via `resolveOrganizationScopeForRequest` (cookie-driven and
 * RBAC-validated for ALL users, falling back to the home org when the selection
 * is absent or inaccessible). Attachments must do the same so uploaded files
 * land under — and are read back from — the currently selected organization
 * rather than the uploader's home organization (#3765). Without a selection, the
 * home organization is used only when the caller may access it; otherwise the
 * organization the API dispatcher checked the route's features in is used.
 *
 * For read paths, `organizationIds` preserves the resolved multi-organization
 * scope (`null` when "All organizations" is authorized across the tenant, or
 * the deduplicated list of authorized organization IDs) so cross-organization
 * reads under "All organizations" are not collapsed back to the home
 * organization (#14717).
 */
function normalizeOrganizationIds(ids: readonly string[]): string[] {
  return Array.from(
    new Set(
      ids
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id.length > 0),
    ),
  )
}

export async function resolveAttachmentRequestScope(
  container: AwilixContainer,
  auth: AuthContext,
  request: Request,
): Promise<AttachmentRequestScope> {
  if (!auth) return { denied: false, organizationId: null, organizationIds: null }
  const { organizationId, scope } = await resolveFeatureCheckContext({ container, auth, request })
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { denied: true, organizationId: null, organizationIds: [] }
  }
  const selectedId = typeof scope.selectedId === 'string' && scope.selectedId.trim().length > 0
    ? scope.selectedId.trim()
    : null
  const organizationIds = Array.isArray(scope.filterIds)
    ? normalizeOrganizationIds(scope.filterIds)
    : selectedId
      ? [selectedId]
      : Array.isArray(scope.allowedIds)
        ? normalizeOrganizationIds(scope.allowedIds)
        : null
  if (Array.isArray(organizationIds) && organizationIds.length === 0) {
    return { denied: true, organizationId: null, organizationIds: [] }
  }
  return { denied: false, organizationId, organizationIds }
}

/**
 * @deprecated Use {@link resolveAttachmentRequestScope}, which reports a denied
 * scope instead of throwing so each route can answer with its own status. Kept
 * for third-party callers; it fails closed on a denied scope rather than
 * returning `null`, because every in-repo consumer reads `null` as "no
 * organization filter" — i.e. the whole tenant.
 */
export async function resolveAttachmentOrganizationId(
  container: AwilixContainer,
  auth: AuthContext,
  request: Request,
): Promise<string | null> {
  const scope = await resolveAttachmentRequestScope(container, auth, request)
  if (scope.denied) throw forbidden()
  return scope.organizationId
}
