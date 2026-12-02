import type { EntityManager } from '@mikro-orm/postgresql'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import {
  isSessionBoundApiKey,
  resolveVerifiedSessionKeyUserId,
} from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  authorizeDatabaseUsagePrincipal,
  DATABASE_USAGE_VIEW_FEATURE,
  type DatabaseUsageAuthorizationResult,
} from './authorization'

const API_KEY_SUBJECT_PREFIX = 'api_key:'

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function resolveToolContextApiKeyId(ctx: McpToolContext): string | null {
  const principalKeyId = readTrimmedString(ctx.principalApiKeyId)
  if (principalKeyId) return principalKeyId
  const requesterKeyId = readTrimmedString(ctx.apiKeyId)
  if (requesterKeyId) return requesterKeyId
  const subject = readTrimmedString(ctx.userId)
  if (subject?.startsWith(API_KEY_SUBJECT_PREFIX)) {
    return readTrimmedString(subject.slice(API_KEY_SUBJECT_PREFIX.length))
  }
  return null
}

async function buildApiKeyAuth(
  container: AppContainer,
  apiKeyId: string,
): Promise<AuthContext | null> {
  const em = container.resolve<EntityManager>('em')
  const key = await findOneWithDecryption(em, ApiKey, { id: apiKeyId, deletedAt: null }, { refresh: true })
  if (!key) return null
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null
  const tenantId = readTrimmedString(key.tenantId)
  if (!tenantId) return null

  const sessionBound = isSessionBoundApiKey(key)
  const boundUserId = sessionBound
    ? await resolveVerifiedSessionKeyUserId(em, key)
    : readTrimmedString(key.createdBy)
  if (!boundUserId) return null

  return {
    sub: `${API_KEY_SUBJECT_PREFIX}${key.id}`,
    tenantId,
    orgId: sessionBound ? null : readTrimmedString(key.organizationId),
    isApiKey: true,
    keyId: String(key.id),
    userId: boundUserId,
  }
}

export async function authorizeDatabaseUsageToolContext(
  ctx: McpToolContext,
  requiredFeatures: readonly string[] = [DATABASE_USAGE_VIEW_FEATURE],
  env: NodeJS.ProcessEnv = process.env,
): Promise<DatabaseUsageAuthorizationResult> {
  const container = ctx.container as unknown as AppContainer
  const apiKeyId = resolveToolContextApiKeyId(ctx)
  if (apiKeyId) {
    const auth = await buildApiKeyAuth(container, apiKeyId).catch(() => null)
    if (!auth) return { ok: false, status: 403, reason: 'forbidden' }
    return authorizeDatabaseUsagePrincipal({ auth, container, requiredFeatures, env })
  }

  const userId = readTrimmedString(ctx.userId)
  const tenantId = readTrimmedString(ctx.tenantId)
  if (!userId || !tenantId) {
    return authorizeDatabaseUsagePrincipal({ auth: null, container, requiredFeatures, env })
  }
  const auth: AuthContext = { sub: userId, tenantId, actorTenantId: tenantId, orgId: null }
  return authorizeDatabaseUsagePrincipal({
    auth,
    container,
    requiredFeatures,
    requireAutomation: true,
    env,
  })
}
