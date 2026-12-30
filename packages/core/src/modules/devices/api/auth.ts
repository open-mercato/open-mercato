import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isExplicitlyEmptyOrganizationScope,
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { assertActorCanModifySuperAdminUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isOrganizationReadAccessAllowed } from '@open-mercato/core/modules/directory/utils/organizationScopeGuard'
import { UserDevice } from '../data/entities'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

/**
 * Resolves the acting user id for device routes. Device ownership is per-user, so API-key
 * principals (which have no human user) are not valid device actors and yield null. Mirrors the
 * `auth.isApiKey ? null : auth.sub` convention used across the codebase; the target user id is
 * validated as a UUID by the command schemas downstream.
 */
export function resolveDeviceActorUserId(auth: AuthContext | null): string | null {
  if (!auth || auth.isApiKey) return null
  const subjectId = typeof auth.sub === 'string' ? auth.sub.trim() : ''
  return subjectId || null
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function deriveScopeOrganizationId(scope: OrganizationScope): string | null {
  if (isExplicitlyEmptyOrganizationScope(scope) || scope.selectionRejected === true) {
    return null
  }
  const selectedId = normalizeOptionalId(scope.selectedId)
  if (selectedId) return selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) {
    return normalizeOptionalId(scope.filterIds[0])
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) {
    return normalizeOptionalId(scope.allowedIds[0])
  }
  return null
}

function isOrganizationOutsideScope(organizationId: string | null, scope: OrganizationScope): boolean {
  if (organizationId === null) return false
  return (
    (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(organizationId))
    || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(organizationId))
  )
}

export type ResolvedDeviceAdminOrganizationScope = {
  scope: OrganizationScope
  organizationId: string | null
  tenantId: string
}

/**
 * Resolves and validates the authorized organization scope for admin device routes.
 * Fails closed with:
 * - 403 on missing/mismatched tenant, explicitly empty organization scope, feature-scope-rejected
 *   selection, or inconsistent derived organization;
 * - 422 (`organization_selection_invalid`) on unavailable/stale organization selections, expiring
 *   `om_selected_org` on GET requests only while preserving cookies on mutations.
 */
export async function resolveDeviceAdminOrganizationScope(input: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<ResolvedDeviceAdminOrganizationScope> {
  const scope = await resolveOrganizationScopeForRequest({
    container: input.container,
    auth: input.auth,
    request: input.request,
  })
  const effectiveTenantId = normalizeOptionalId(input.auth.tenantId)
  const scopeTenantId = normalizeOptionalId(scope.tenantId)
  const hasEmptyAllowedScope = Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0
  const tenantMismatch = !effectiveTenantId || !scopeTenantId || scopeTenantId !== effectiveTenantId
  if (tenantMismatch || hasEmptyAllowedScope) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }

  if (scope.selectionRejected === true) {
    const { translate } = await resolveTranslations()
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
      throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
    }
    const headers = input.request.method.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }

  const organizationId = deriveScopeOrganizationId(scope)
  if (isExplicitlyEmptyOrganizationScope(scope) || isOrganizationOutsideScope(organizationId, scope)) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }

  return {
    scope,
    organizationId,
    tenantId: effectiveTenantId,
  }
}

async function createOrganizationScopeRequiredError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(400, {
    error: translate('api.errors.organizationRequired', 'Organization context is required'),
    code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  })
}

async function assertVerifiedRegistrationOrganization(input: {
  em: EntityManager
  scope: OrganizationScope
  auth: NonNullable<AuthContext>
  tenantId: string
  organizationId: string
}): Promise<void> {
  if (!isOrganizationReadAccessAllowed({ scope: input.scope, auth: input.auth, organizationId: input.organizationId })) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }
  const existingOrganization = await input.em.findOne(
    Organization,
    { id: input.organizationId, tenant: input.tenantId, deletedAt: null },
    { fields: ['id'] },
  )
  if (!existingOrganization) {
    throw await createOrganizationScopeRequiredError()
  }
}

/**
 * Resolves the concrete organization key for admin device registration.
 * - When the request scope already names a concrete organization, preserves it as-is.
 * - When an unrestricted admin registers from "All organizations" (`scopeOrganizationId === null`):
 *   1. If the `(tenantId, userId, deviceId)` tuple already exists under a single organization key
 *      (preferring active rows over soft-deleted ones), preserves that verified organization key so
 *      re-registration updates the existing row and push token instead of inserting a duplicate
 *      null-org row.
 *   2. If the same device exists under multiple distinct organization keys, fails closed with 400
 *      `organization_scope_required` so the caller must pick a concrete organization.
 *   3. For a fresh device, derives and verifies `targetUserOrganizationId` (falling back to `null`
 *      only for tenant-level users with no home organization).
 */
export async function resolveAdminDeviceRegistrationOrganizationId(input: {
  em: EntityManager
  scope: OrganizationScope
  auth: NonNullable<AuthContext>
  tenantId: string
  scopeOrganizationId: string | null
  targetUserId: string
  targetUserOrganizationId: string | null
  deviceId: string
}): Promise<string | null> {
  if (input.scopeOrganizationId !== null) {
    return input.scopeOrganizationId
  }

  // Only non-encrypted identity/scope columns are selected, so no decryption is needed.
  const existingRows = await input.em.find(
    UserDevice,
    { tenantId: input.tenantId, userId: input.targetUserId, deviceId: input.deviceId },
    { fields: ['id', 'organizationId', 'deletedAt'] },
  )
  const activeRows = existingRows.filter((row) => row.deletedAt == null)
  const matchingRows = activeRows.length > 0 ? activeRows : existingRows
  if (matchingRows.length > 0) {
    const distinctOrgIds = Array.from(
      new Set(matchingRows.map((row) => normalizeOptionalId(row.organizationId))),
    )
    if (distinctOrgIds.length > 1) {
      throw await createOrganizationScopeRequiredError()
    }
    const existingOrgId = distinctOrgIds[0] ?? null
    if (existingOrgId !== null) {
      await assertVerifiedRegistrationOrganization({
        em: input.em,
        scope: input.scope,
        auth: input.auth,
        tenantId: input.tenantId,
        organizationId: existingOrgId,
      })
    }
    return existingOrgId
  }

  const targetUserOrgId = normalizeOptionalId(input.targetUserOrganizationId)
  if (targetUserOrgId !== null) {
    await assertVerifiedRegistrationOrganization({
      em: input.em,
      scope: input.scope,
      auth: input.auth,
      tenantId: input.tenantId,
      organizationId: targetUserOrgId,
    })
    return targetUserOrgId
  }

  return null
}

type DeviceAdminTargetInput = {
  container: { resolve: (name: string) => unknown }
  auth: NonNullable<AuthContext>
  actorUserId: string
  targetUserId: string
  organizationId?: string | null
  tenantId?: string | null
}

/**
 * Admin device writes decide where another user's push notifications are delivered, so a caller who
 * is not a super administrator must not bind a device (and its push token) to a super administrator,
 * nor change or deactivate one of theirs. Reuses the platform's super-admin target guard (user edits
 * and deletes, ACL edits, MFA reset) and re-labels its 403 with a devices message. Acting on your own
 * devices is never restricted.
 */
export async function assertDeviceAdminCanTargetUser(input: DeviceAdminTargetInput): Promise<void> {
  if (input.targetUserId === input.actorUserId) return
  try {
    await assertActorCanModifySuperAdminUserTarget({
      em: input.container.resolve('em') as EntityManager,
      rbacService: input.container.resolve('rbacService') as RbacService,
      actorUserId: input.actorUserId,
      tenantId: normalizeOptionalId(input.tenantId) ?? normalizeOptionalId(input.auth.tenantId),
      organizationId: normalizeOptionalId(input.organizationId),
      targetUserId: input.targetUserId,
    })
  } catch (err) {
    if (!isCrudHttpError(err) || err.status !== 403) throw err
    const { translate } = await resolveTranslations()
    throw forbidden(translate(
      'devices.errors.superadmin_target_forbidden',
      'Only super administrators can register or change devices of super administrator accounts',
    ))
  }
}
