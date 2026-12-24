import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

/**
 * Tenant-wide settings writes require the manage feature for every organization
 * in the tenant. Copy of `requireTenantDealStatusManageAccess`.
 *
 * Display-only exception: `auth/api/sidebar/preferences` (user and role sidebar
 * chrome) stays writable by a limited admin. Per-user notification preferences
 * are also out of this check.
 */

type RbacLike = Pick<RbacService, 'resolveFeatureOrganizationAccess'>

export type TenantWideWriteAccessInput = {
  container: { resolve: <T = unknown>(name: string) => T }
  userId: string | null | undefined
  tenantId: string | null | undefined
  features: readonly string[]
  systemActor?: boolean
}

export async function requireTenantWideWriteAccess(input: TenantWideWriteAccessInput): Promise<void> {
  if (input.systemActor === true) return
  const { translate } = await resolveTranslations()
  if (!input.userId || !input.tenantId) {
    throw new CrudHttpError(401, { error: translate('api.errors.unauthorized', 'Unauthorized') })
  }

  let rbac: RbacLike | undefined
  try {
    rbac = input.container.resolve<RbacLike>('rbacService')
  } catch {
    rbac = undefined
  }
  if (!rbac || typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
    throw new CrudHttpError(403, {
      error: translate(
        'auth.errors.tenantWideWriteRequiresAllOrganizations',
        'Changing this tenant-wide setting requires access to all organizations.',
      ),
    })
  }

  const access = await rbac.resolveFeatureOrganizationAccess(input.userId, input.features, {
    tenantId: input.tenantId,
  })
  if (!access.unrestricted) {
    throw new CrudHttpError(403, {
      error: translate(
        'auth.errors.tenantWideWriteRequiresAllOrganizations',
        'Changing this tenant-wide setting requires access to all organizations.',
      ),
    })
  }
}
