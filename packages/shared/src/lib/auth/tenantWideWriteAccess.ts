import { CrudHttpError } from '../crud/errors'
import { resolveTranslations } from '../i18n/server'
import { getTelemetryRuntime } from '../telemetry/runtime'

/**
 * Tenant-wide settings writes require the manage feature for every organization
 * in the tenant. Copy of `requireTenantDealStatusManageAccess`.
 *
 * Display-only exception: `auth/api/sidebar/preferences` (user and role sidebar
 * chrome) stays writable by a limited admin. Per-user notification preferences
 * are also out of this check.
 */

type FeatureOrganizationAccess = {
  unrestricted: boolean
}

type RbacLike = {
  resolveFeatureOrganizationAccess: (
    userId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<FeatureOrganizationAccess>
}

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
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'auth',
      code: 'auth.tenant_wide_write_rbac_unavailable',
    })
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
