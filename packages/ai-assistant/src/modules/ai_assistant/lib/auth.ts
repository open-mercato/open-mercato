import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { resolveForcedLocale } from '@open-mercato/shared/lib/i18n/locale'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

const logger = createLogger('ai_assistant')

async function resolveInvalidApiKeyMessage(): Promise<string> {
  const locale = resolveForcedLocale(process.env) ?? defaultLocale
  const translate = createFallbackTranslator(await loadDictionary(locale))
  return translate('ai_assistant.errors.invalidOrExpiredApiKey', 'Invalid or expired API key')
}

/**
 * Successful authentication result.
 */
export type McpAuthSuccess = {
  success: true
  keyId: string
  keyName: string
  keySessionUserId?: string | null
  keyCreatedBy?: string | null
  tenantId: string | null
  organizationId: string | null
  userId: string
  /** The verified user a session-bound key acts for; absent for regular keys. */
  apiKeyUserId?: string
  features: string[]
  isSuperAdmin: boolean
}

/**
 * Failed authentication result.
 */
export type McpAuthFailure = {
  success: false
  error: string
}

/**
 * Result from MCP authentication.
 */
export type McpAuthResult = McpAuthSuccess | McpAuthFailure

/**
 * Authenticate an MCP request using an API key.
 *
 * This function validates the API key secret and loads the associated
 * ACL (features, organizations, super admin status) from the key's roles.
 *
 * @param apiKeySecret - The full API key secret (e.g., 'omk_xxxx.yyyy...')
 * @param container - Awilix DI container with 'em' and 'rbacService'
 * @returns Authentication result with user context or error
 */
export async function authenticateMcpRequest(
  apiKeySecret: string,
  container: AwilixContainer
): Promise<McpAuthResult> {
  if (!apiKeySecret || typeof apiKeySecret !== 'string') {
    return { success: false, error: 'API key is required' }
  }

  const trimmedSecret = apiKeySecret.trim()
  if (!trimmedSecret) {
    return { success: false, error: 'API key is required' }
  }

  if (!trimmedSecret.startsWith('omk_')) {
    return { success: false, error: 'Invalid API key format' }
  }

  try {
    const em = container.resolve('em') as EntityManager

    const { findApiKeyBySecret } = await import(
      '@open-mercato/core/modules/api_keys/services/apiKeyService'
    )
    const { isSessionBoundApiKey, resolveVerifiedSessionKeyUserId } = await import(
      '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
    )

    const apiKey = await findApiKeyBySecret(em, trimmedSecret)
    const sessionBound = apiKey
      ? (typeof isSessionBoundApiKey === 'function'
          ? isSessionBoundApiKey(apiKey)
          : Boolean(apiKey.sessionTokenHash || apiKey.sessionToken || apiKey.sessionUserId || apiKey.sessionSecretEncrypted || apiKey.opencodeSessionId))
      : false
    const apiKeyUserId = apiKey ? await resolveVerifiedSessionKeyUserId(em, apiKey) : null

    if (!apiKey || (sessionBound && !apiKeyUserId)) {
      return { success: false, error: await resolveInvalidApiKeyMessage() }
    }

    const { isStaffTenantActive } = await import('@open-mercato/core/modules/auth/lib/tenantEligibility')
    if (!await isStaffTenantActive(em, apiKey.tenantId)) {
      return { success: false, error: 'Invalid or expired API key' }
    }

    const userId = `api_key:${apiKey.id}`

    const rbacService = container.resolve('rbacService') as {
      loadAcl: (
        userId: string,
        scope: { tenantId: string | null; organizationId: string | null }
      ) => Promise<{
        isSuperAdmin: boolean
        features: string[]
        organizations: string[] | null
      }>
    }

    const acl = await rbacService.loadAcl(userId, {
      tenantId: apiKey.tenantId ?? null,
      organizationId: apiKey.organizationId ?? null,
    })

    try {
      apiKey.lastUsedAt = new Date()
      await em.persist(apiKey).flush()
    } catch {
      // Best-effort update; ignore write failures
    }

    return {
      success: true,
      keyId: apiKey.id,
      keyName: apiKey.name,
      keySessionUserId: apiKey.sessionUserId ?? null,
      keyCreatedBy: apiKey.createdBy ?? null,
      tenantId: apiKey.tenantId ?? null,
      organizationId: apiKey.organizationId ?? null,
      userId,
      ...(apiKeyUserId ? { apiKeyUserId } : {}),
      features: acl.features,
      isSuperAdmin: acl.isSuperAdmin,
    }
  } catch (error) {
    if (error instanceof ApiKeyVerificationRateLimitError) throw error
    const message = error instanceof Error ? error.message : String(error)
    logger.error('MCP authentication failed', { err: error })
    return { success: false, error: 'Authentication failed' }
  }
}

/**
 * Check if user has the required features for a resource.
 *
 * Supports:
 * - Super admin bypass (always returns true)
 * - Direct feature match (e.g., 'customers.view')
 * - Global wildcard ('*' grants all features)
 * - Prefix wildcard (e.g., 'customers.*' grants 'customers.people.view' and the
 *   bare 'customers' segment itself)
 *
 * @param requiredFeatures - List of features required for access
 * @param userFeatures - List of features the user has
 * @param isSuperAdmin - Whether the user is a super admin
 * @param rbacService - Optional RbacService to delegate feature matching
 * @returns True if user has access
 */
export function hasRequiredFeatures(
  requiredFeatures: string[] | undefined,
  userFeatures: string[],
  isSuperAdmin: boolean,
  rbacService?: RbacService
): boolean {
  void rbacService
  return authorizeFeatures(requiredFeatures ?? [], {
    grantedFeatures: userFeatures,
    unrestricted: isSuperAdmin,
  })
}

/**
 * Extract API key from HTTP request headers.
 *
 * Supports two header formats:
 * - x-api-key: <secret>
 * - Authorization: ApiKey <secret>
 *
 * @param headers - Request headers (Map, Headers, or plain object)
 * @returns The API key secret or null if not found
 */
export function extractApiKeyFromHeaders(
  headers: Headers | Map<string, string> | Record<string, string | undefined>
): string | null {
  const getHeader = (name: string): string | null => {
    if (headers instanceof Headers) {
      return headers.get(name)
    }
    if (headers instanceof Map) {
      return headers.get(name) ?? null
    }
    const value = headers[name] ?? headers[name.toLowerCase()]
    return typeof value === 'string' ? value : null
  }

  const xApiKey = getHeader('x-api-key')?.trim()
  if (xApiKey) {
    return xApiKey
  }

  const authHeader = getHeader('authorization')?.trim()
  if (authHeader && authHeader.toLowerCase().startsWith('apikey ')) {
    return authHeader.slice(7).trim()
  }

  return null
}
