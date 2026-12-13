import type { AwilixContainer } from 'awilix'
import { createRecordReadGuard, type RecordReadGuard, type RecordReadGuardOptions } from './route'
import { buildAccessSubject } from './subject'
import type { AccessSubject } from './types'

export type AiToolAccessContext = {
  tenantId: string | null
  organizationId: string | null
  userId: string | null
  container: AwilixContainer
  apiKeyId?: string | null
  principalApiKeyId?: string
  apiKeyUserId?: string
  tool?: { requiredFeatures?: readonly string[] }
}

const API_KEY_SUBJECT_PREFIX = 'api_key:'

export function buildAiToolAccessSubject(
  ctx: AiToolAccessContext,
  requiredFeatures?: readonly string[] | null,
): AccessSubject | null {
  if (!ctx.userId || !ctx.tenantId) return null
  const subjectApiKeyId = ctx.userId.startsWith(API_KEY_SUBJECT_PREFIX)
    ? ctx.userId.slice(API_KEY_SUBJECT_PREFIX.length)
    : null
  const apiKeyId = ctx.principalApiKeyId || ctx.apiKeyId || subjectApiKeyId
  const apiKeyUserId = ctx.principalApiKeyId ? ctx.apiKeyUserId ?? null : null
  return buildAccessSubject({
    auth: {
      sub: apiKeyId ? `${API_KEY_SUBJECT_PREFIX}${apiKeyId}` : ctx.userId,
      tenantId: ctx.tenantId,
      orgId: ctx.organizationId ?? null,
      ...(apiKeyId
        ? { isApiKey: true, keyId: apiKeyId, ...(apiKeyUserId ? { userId: apiKeyUserId } : {}) }
        : { userId: ctx.userId }),
    },
    requiredFeatures: requiredFeatures ?? ctx.tool?.requiredFeatures ?? [],
    effectiveOrganizationId: ctx.organizationId ?? null,
  })
}

export function resolveAiToolRecordReadGuard(
  ctx: AiToolAccessContext,
  requiredFeatures?: readonly string[] | null,
  options?: RecordReadGuardOptions,
): RecordReadGuard {
  return createRecordReadGuard(ctx.container, () => buildAiToolAccessSubject(ctx, requiredFeatures), options)
}
