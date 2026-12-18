import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { loadInvokerAcl } from '../access/agentInvokeAccess'
import { invokerFromAuth } from '../access/invokeDenial'

const logger = createLogger('agent_orchestrator').child({ component: 'identity/userDisplayNames' })

const userIdSchema = z.string().uuid()

export const USER_DISPLAY_NAME_FEATURES = {
  users: 'auth.users.list',
  apiKeys: 'api_keys.view',
} as const

export type UserDisplayNames = Record<string, string>

export type UserDisplayNameScope = {
  tenantId: string
  organizationId?: string | null
  organizationIds?: string[] | null
}

export type UserDisplayNameOptions = {
  includeUsers?: boolean
  includeApiKeys?: boolean
  userOrganizationIds?: string[] | null
  apiKeyOrganizationIds?: string[] | null
}

export type UserDisplayNameAccess = {
  includeUsers: boolean
  includeApiKeys: boolean
  userOrganizationIds?: string[] | null
  apiKeyOrganizationIds?: string[] | null
}

type RbacServiceLike = {
  loadAcl?: (
    principalId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations?: string[] | null }>
  userHasAllFeatures?: (
    principalId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
  resolveFeatureOrganizationAccess?: (
    principalId: string,
    features: string[],
    scope: { tenantId: string | null },
  ) => Promise<{
    unrestricted: boolean
    filterOrganizationIds?: (
      organizations: ReadonlyArray<{ id: string; ancestorIds?: readonly string[] | null }>,
    ) => string[]
  }>
}

function principalIdForAuth(auth: Exclude<AuthContext, null>): string {
  const invoker = invokerFromAuth(auth)
  if (invoker.kind === 'api_key') return `api_key:${invoker.apiKeyId}`
  if (invoker.kind === 'user') return invoker.userId
  if (invoker.kind === 'workflow') return invoker.actingUserId
  return invoker.agentUserId
}

async function resolveFeatureDisplayNameScope(
  container: AwilixContainer,
  rbac: RbacServiceLike,
  auth: Exclude<AuthContext, null>,
  feature: string,
  scope: { tenantId: string; organizationId: string | null; organizationIds?: string[] | null },
  loadOrganizations: () => Promise<Array<{ id: string; ancestorIds: string[] }>>,
): Promise<{ allowed: boolean; organizationIds: string[] | null }> {
  const principalId = principalIdForAuth(auth)

  const checkInOrg = async (organizationId: string): Promise<boolean> => {
    if (typeof rbac.loadAcl === 'function') {
      const acl = await loadInvokerAcl(container, invokerFromAuth(auth), {
        tenantId: scope.tenantId,
        organizationId,
      })
      return authorizeFeatures([feature], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
      })
    }
    if (typeof rbac.userHasAllFeatures === 'function') {
      return rbac
        .userHasAllFeatures(principalId, [feature], { tenantId: scope.tenantId, organizationId })
        .then((allowed) => allowed === true)
        .catch((err) => {
          logger.warn('Failed to evaluate display-name feature access; failing closed', { feature, err })
          reportTelemetryError(err, {
            module: 'agent_orchestrator',
            code: 'agent_orchestrator.user_display_names_feature_check_failed',
            attributes: { feature },
          })
          return false
        })
    }
    return false
  }

  if (scope.organizationId) {
    const allowed = await checkInOrg(scope.organizationId)
    return allowed
      ? { allowed: true, organizationIds: [scope.organizationId] }
      : { allowed: false, organizationIds: [] }
  }

  if (scope.organizationIds?.length === 0) return { allowed: false, organizationIds: [] }

  if (typeof rbac.resolveFeatureOrganizationAccess === 'function') {
    try {
      const access = await rbac.resolveFeatureOrganizationAccess(principalId, [feature], {
        tenantId: scope.tenantId,
      })
      if (access.unrestricted) {
        return { allowed: true, organizationIds: scope.organizationIds ?? null }
      }
      const filtered = access.filterOrganizationIds?.(await loadOrganizations()) ?? []
      return { allowed: filtered.length > 0, organizationIds: filtered }
    } catch (err) {
      logger.warn('Failed to resolve display-name organization access; failing closed', { feature, err })
      reportTelemetryError(err, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.user_display_names_feature_check_failed',
        attributes: { feature },
      })
      return { allowed: false, organizationIds: [] }
    }
  }

  if (scope.organizationIds) {
    const allowed = await Promise.all(scope.organizationIds.map(checkInOrg))
    const scoped = scope.organizationIds.filter((_organizationId, index) => allowed[index])
    return { allowed: scoped.length > 0, organizationIds: scoped }
  }

  if (typeof rbac.loadAcl === 'function') {
    try {
      const acl = await rbac.loadAcl(principalId, {
        tenantId: scope.tenantId,
        organizationId: null,
      })
      const allowed = authorizeFeatures([feature], {
        grantedFeatures: acl.features ?? [],
        unrestricted: acl.isSuperAdmin === true,
      })
      if (!allowed) return { allowed: false, organizationIds: [] }
      if (acl.organizations == null) return { allowed: true, organizationIds: null }
      return { allowed: acl.organizations.length > 0, organizationIds: [...acl.organizations] }
    } catch (err) {
      logger.warn('Failed to load tenant-wide display-name ACL; failing closed', { feature, err })
      reportTelemetryError(err, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.user_display_names_feature_check_failed',
        attributes: { feature },
      })
      return { allowed: false, organizationIds: [] }
    }
  }

  return { allowed: false, organizationIds: [] }
}

/**
 * Fail-closed RBAC check for resolving user and API-key display names in trace views.
 * Returns `{ includeUsers: false, includeApiKeys: false }` when `rbacService` is
 * unavailable or throws. For multi-organization and tenant-wide reads, binds each
 * directory lookup to the exact organizations authorized by its own feature grant
 * (requiring unrestricted authority before running a tenant-wide lookup).
 */
export async function resolveUserDisplayNameAccess(
  container: AwilixContainer,
  auth: Exclude<AuthContext, null>,
  scope: { tenantId: string; organizationId: string | null; organizationIds?: string[] | null },
): Promise<UserDisplayNameAccess> {
  let rbac: RbacServiceLike | null = null
  try {
    rbac = container.resolve('rbacService') as RbacServiceLike | null
  } catch (err) {
    logger.warn('Failed to resolve rbacService for user display names; failing closed', { err })
    reportTelemetryError(err, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.user_display_names_rbac_unavailable',
    })
    return { includeUsers: false, includeApiKeys: false }
  }
  if (!rbac || typeof rbac !== 'object') {
    return { includeUsers: false, includeApiKeys: false }
  }

  let organizations: Promise<Array<{ id: string; ancestorIds: string[] }>> | undefined
  const loadOrganizations = () => {
    organizations ??= findWithDecryption(
      container.resolve<EntityManager>('em'),
      Organization,
      {
        tenant: scope.tenantId,
        deletedAt: null,
        ...(scope.organizationIds ? { id: { $in: scope.organizationIds } } : {}),
      },
      { fields: ['id', 'ancestorIds'] },
      { tenantId: scope.tenantId },
    ).then((rows) => rows.map((org) => ({ id: org.id, ancestorIds: org.ancestorIds ?? [] })))
    return organizations
  }
  const [usersAccess, apiKeysAccess] = await Promise.all([
    resolveFeatureDisplayNameScope(container, rbac, auth, USER_DISPLAY_NAME_FEATURES.users, scope, loadOrganizations),
    resolveFeatureDisplayNameScope(container, rbac, auth, USER_DISPLAY_NAME_FEATURES.apiKeys, scope, loadOrganizations),
  ])

  const includeScopedLists = !scope.organizationId
  return {
    includeUsers: usersAccess.allowed,
    includeApiKeys: apiKeysAccess.allowed,
    ...(includeScopedLists
      ? {
          userOrganizationIds: usersAccess.organizationIds,
          apiKeyOrganizationIds: apiKeysAccess.organizationIds,
        }
      : {}),
  }
}

/**
 * Display names (user name, else email, else API-key label) for user ids recorded on
 * a run's records. Names are encrypted at rest, so they are resolved server-side.
 * The lookup is bound to the caller's tenant (and organization when provided): ids
 * can come from ingested span attributes, so an id of a user or API key outside the
 * scope resolves to nothing.
 * Non-uuid markers (e.g. `rule:threshold`) are skipped; an id with no resolvable
 * name is absent from the map.
 */
export async function loadUserDisplayNames(
  em: EntityManager,
  scope: UserDisplayNameScope,
  userIds: Iterable<string | null | undefined>,
  options: UserDisplayNameOptions = {},
): Promise<UserDisplayNames> {
  const includeUsers = options.includeUsers ?? true
  const includeApiKeys = options.includeApiKeys ?? true
  if (!includeUsers && !includeApiKeys) return {}

  const ids = new Set<string>()
  for (const id of userIds) {
    const parsed = userIdSchema.safeParse(id)
    if (parsed.success) ids.add(parsed.data)
  }
  if (ids.size === 0) return {}

  const resolveOrganizationFilter = (
    explicitIds: string[] | null | undefined,
  ): { skip: boolean; filter: Record<string, unknown>; decryptionOrgId: string | null } => {
    const effectiveIds =
      explicitIds !== undefined
        ? explicitIds
        : scope.organizationId
          ? [scope.organizationId]
          : (scope.organizationIds ?? null)
    if (effectiveIds === null) {
      return { skip: false, filter: {}, decryptionOrgId: null }
    }
    if (effectiveIds.length === 0) {
      return { skip: true, filter: {}, decryptionOrgId: null }
    }
    if (effectiveIds.length === 1) {
      return { skip: false, filter: { organizationId: effectiveIds[0] }, decryptionOrgId: effectiveIds[0] }
    }
    return { skip: false, filter: { organizationId: { $in: effectiveIds } }, decryptionOrgId: null }
  }

  const names: UserDisplayNames = {}

  if (includeUsers) {
    const userScope = resolveOrganizationFilter(options.userOrganizationIds)
    if (!userScope.skip) {
      const users = await findWithDecryption(
        em,
        User,
        { id: { $in: [...ids] }, tenantId: scope.tenantId, ...userScope.filter, deletedAt: null },
        undefined,
        { tenantId: scope.tenantId, organizationId: userScope.decryptionOrgId },
      )
      for (const user of users) {
        const display = typeof user.name === 'string' && user.name.length ? user.name : user.email
        if (display) names[String(user.id)] = display
      }
    }
  }

  if (!includeApiKeys) return names
  const unresolved = [...ids].filter((id) => !names[id])
  if (unresolved.length === 0 || !getEntityIds(false).api_keys?.api_key) return names
  const apiKeyScope = resolveOrganizationFilter(options.apiKeyOrganizationIds)
  if (apiKeyScope.skip) return names
  const apiKeys = await findWithDecryption(
    em,
    ApiKey,
    { id: { $in: unresolved }, tenantId: scope.tenantId, ...apiKeyScope.filter },
    undefined,
    { tenantId: scope.tenantId, organizationId: apiKeyScope.decryptionOrgId },
  )
  if (apiKeys.length === 0) return names
  const { translate } = await resolveTranslations()
  for (const apiKey of apiKeys) {
    names[String(apiKey.id)] = apiKey.deletedAt
      ? translate('audit_logs.actor.api_key_revoked', 'API key: {name} (revoked)', { name: apiKey.name })
      : translate('audit_logs.actor.api_key', 'API key: {name}', { name: apiKey.name })
  }
  return names
}

export function displayNameOf(names: UserDisplayNames, userId: string | null | undefined): string | null {
  return userId ? names[userId] ?? null : null
}
