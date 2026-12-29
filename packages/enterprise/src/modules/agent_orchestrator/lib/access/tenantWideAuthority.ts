import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('agent_orchestrator').child({ component: 'tenant-wide-authority' })

type OrganizationCandidate = { id: string; ancestorIds?: readonly string[] | null }

type FeatureOrganizationAccessLike = {
  unrestricted: boolean
  filterOrganizationIds: (organizations: readonly OrganizationCandidate[]) => string[]
}

type RbacServiceLike = {
  resolveFeatureOrganizationAccess?: (
    principalId: string,
    required: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<FeatureOrganizationAccessLike>
}

type OrganizationRow = { id: string; ancestorIds: unknown }

function toAncestorIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string')
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try {
      return toAncestorIds(JSON.parse(value))
    } catch {
      return []
    }
  }
  return []
}

async function listLiveTenantOrganizations(container: AwilixContainer, tenantId: string): Promise<OrganizationCandidate[]> {
  const em = container.resolve('em') as EntityManager
  const rows = (await em
    .getConnection()
    .execute(
      'select id, ancestor_ids as "ancestorIds" from organizations where tenant_id = ? and deleted_at is null',
      [tenantId],
    )) as OrganizationRow[]
  return rows.map((row) => ({ id: String(row.id), ancestorIds: toAncestorIds(row.ancestorIds) }))
}

/**
 * Whether the principal holds every listed feature across the WHOLE tenant: it
 * is unrestricted (super admin, or a grant not limited to organizations) or the
 * features are granted in every live organization of the tenant. Settings that
 * apply to the whole tenant require this; holding the features only in the
 * selected organization is not enough. Fails closed on any error.
 */
export async function hasTenantWideFeatures(
  container: AwilixContainer,
  auth: AuthContext | null | undefined,
  tenantId: string | null | undefined,
  features: readonly string[],
): Promise<boolean> {
  if (!auth || !auth.sub || !tenantId) return false
  if (auth.tenantId && auth.tenantId !== tenantId) return false
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike
    if (typeof rbac?.resolveFeatureOrganizationAccess !== 'function') return false
    const access = await rbac.resolveFeatureOrganizationAccess(auth.sub, features, { tenantId })
    if (access.unrestricted) return true
    const organizations = await listLiveTenantOrganizations(container, tenantId)
    if (organizations.length === 0) return false
    const granted = new Set(access.filterOrganizationIds(organizations))
    return organizations.every((organization) => granted.has(organization.id))
  } catch (err) {
    logger.warn('failed to resolve tenant-wide feature access; treating as not granted', {
      tenantId,
      error: err instanceof Error ? err.message : String(err),
    })
    getTelemetryRuntime()?.reportError(err, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.tenant_wide_access_failed',
    })
    return false
  }
}
