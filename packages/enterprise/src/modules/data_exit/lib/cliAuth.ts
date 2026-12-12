import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { DataExitError } from './tableJsonExporter'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type RbacServiceLike = {
  resolveFeatureOrganizationAccess?: (
    userId: string,
    features: readonly string[],
    scope: { tenantId: string },
  ) => Promise<{
    unrestricted: boolean
    filterOrganizationIds: (orgs: Array<{ id: string }>) => string[]
  }>
}

export type CliOperatorAuthInput = {
  actorUserId: string
  tenantId: string
  organizationId: string | null
  requiredFeatures: readonly string[]
}

/**
 * Verifies scoped RBAC grants for an authenticated CLI operator (`--actor <userId>`).
 * When a user UUID is supplied (or when `OM_DATA_EXIT_CLI_REQUIRE_ACTOR=true`),
 * checks that the operator holds every required feature for the target tenant/organization scope.
 */
export async function authorizeCliOperator(
  container: AwilixContainer,
  input: CliOperatorAuthInput,
): Promise<void> {
  const requireActor = process.env.OM_DATA_EXIT_CLI_REQUIRE_ACTOR === 'true'
  const isUuid = UUID_PATTERN.test(input.actorUserId)
  if (!isUuid) {
    if (requireActor) {
      throw new DataExitError('forbidden', 'An authenticated operator UUID (--actor <userId>) is required.')
    }
    return
  }

  const rbac = tryResolve<RbacServiceLike>(container, 'rbacService')
  if (!rbac || typeof rbac.resolveFeatureOrganizationAccess !== 'function') {
    if (requireActor) {
      throw new DataExitError('forbidden', 'RBAC service unavailable to verify operator permissions.')
    }
    return
  }

  const em = tryResolve<EntityManager>(container, 'em')
  const organizations = em
    ? ((await em
        .getConnection()
        .execute('select id from organizations where tenant_id = ? and deleted_at is null', [input.tenantId])) as Array<{
        id: string
      }>)
    : []

  const featureAccess = await rbac.resolveFeatureOrganizationAccess(input.actorUserId, input.requiredFeatures, {
    tenantId: input.tenantId,
  })
  const visible = new Set(featureAccess.filterOrganizationIds(organizations))
  const allowed = input.organizationId
    ? visible.has(input.organizationId)
    : organizations.length > 0
      ? organizations.every((org) => visible.has(org.id))
      : featureAccess.unrestricted

  if (!allowed) {
    throw new DataExitError(
      'forbidden',
      `Operator ${input.actorUserId} lacks required grant(s): ${input.requiredFeatures.join(', ')}`,
    )
  }
}
