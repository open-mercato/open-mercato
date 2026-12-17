import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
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
}

export type UserDisplayNameOptions = {
  includeUsers?: boolean
  includeApiKeys?: boolean
}

export type UserDisplayNameAccess = {
  includeUsers: boolean
  includeApiKeys: boolean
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
}

/**
 * Fail-closed RBAC check for resolving user and API-key display names in trace views.
 * Returns `{ includeUsers: false, includeApiKeys: false }` when `rbacService` is
 * unavailable or throws.
 */
export async function resolveUserDisplayNameAccess(
  container: AwilixContainer,
  auth: Exclude<AuthContext, null>,
  scope: { tenantId: string; organizationId: string | null },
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

  if (typeof rbac.loadAcl === 'function') {
    const acl = await loadInvokerAcl(container, invokerFromAuth(auth), {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    return {
      includeUsers: authorizeFeatures([USER_DISPLAY_NAME_FEATURES.users], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
      }),
      includeApiKeys: authorizeFeatures([USER_DISPLAY_NAME_FEATURES.apiKeys], {
        grantedFeatures: acl.features,
        unrestricted: acl.isSuperAdmin,
      }),
    }
  }

  if (typeof rbac.userHasAllFeatures === 'function') {
    const invoker = invokerFromAuth(auth)
    const principalId =
      invoker.kind === 'api_key'
        ? `api_key:${invoker.apiKeyId}`
        : invoker.kind === 'user'
          ? invoker.userId
          : invoker.kind === 'workflow'
            ? invoker.actingUserId
            : invoker.agentUserId
    const rbacScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const [includeUsers, includeApiKeys] = await Promise.all([
      rbac
        .userHasAllFeatures(principalId, [USER_DISPLAY_NAME_FEATURES.users], rbacScope)
        .then((allowed) => allowed === true)
        .catch((err) => {
          logger.warn('Failed to evaluate user display-name feature access; failing closed', {
            feature: USER_DISPLAY_NAME_FEATURES.users,
            err,
          })
          reportTelemetryError(err, {
            module: 'agent_orchestrator',
            code: 'agent_orchestrator.user_display_names_feature_check_failed',
            attributes: { feature: USER_DISPLAY_NAME_FEATURES.users },
          })
          return false
        }),
      rbac
        .userHasAllFeatures(principalId, [USER_DISPLAY_NAME_FEATURES.apiKeys], rbacScope)
        .then((allowed) => allowed === true)
        .catch((err) => {
          logger.warn('Failed to evaluate API-key display-name feature access; failing closed', {
            feature: USER_DISPLAY_NAME_FEATURES.apiKeys,
            err,
          })
          reportTelemetryError(err, {
            module: 'agent_orchestrator',
            code: 'agent_orchestrator.user_display_names_feature_check_failed',
            attributes: { feature: USER_DISPLAY_NAME_FEATURES.apiKeys },
          })
          return false
        }),
    ])
    return { includeUsers, includeApiKeys }
  }

  return { includeUsers: false, includeApiKeys: false }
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

  const organizationFilter = scope.organizationId ? { organizationId: scope.organizationId } : {}
  const decryptionScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
  const names: UserDisplayNames = {}

  if (includeUsers) {
    const users = await findWithDecryption(
      em,
      User,
      { id: { $in: [...ids] }, tenantId: scope.tenantId, ...organizationFilter, deletedAt: null },
      undefined,
      decryptionScope,
    )
    for (const user of users) {
      const display = typeof user.name === 'string' && user.name.length ? user.name : user.email
      if (display) names[String(user.id)] = display
    }
  }

  if (!includeApiKeys) return names
  const unresolved = [...ids].filter((id) => !names[id])
  if (unresolved.length === 0 || !getEntityIds(false).api_keys?.api_key) return names
  const apiKeys = await findWithDecryption(
    em,
    ApiKey,
    { id: { $in: unresolved }, tenantId: scope.tenantId, ...organizationFilter },
    undefined,
    decryptionScope,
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
