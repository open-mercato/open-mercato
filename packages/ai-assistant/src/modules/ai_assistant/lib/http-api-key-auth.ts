import type { ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findApiKeyBySecret } from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { isSessionBoundApiKey, resolveVerifiedSessionKeyUserId } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { API_KEY_VERIFICATION_THROTTLE_HEADER, ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { resolveForcedLocale, resolveLocaleFromAcceptLanguage } from '@open-mercato/shared/lib/i18n/locale'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { reportAiAssistantError } from './report-ai-assistant-error'

const logger = createLogger('ai_assistant').child({ component: 'http-api-key-auth' })
const englishMessages = createRequire(import.meta.url)('../i18n/en.json') as typeof import('../i18n/en.json')

export type HttpApiKeyRejectReason = 'invalid_or_expired' | 'tenant_inactive' | 'throttled'

export type AuthenticateHttpApiKeyOptions = {
  onReject?: (reason: HttpApiKeyRejectReason) => void
}

export async function authenticateHttpApiKey(
  resolveEntityManager: () => EntityManager,
  secret: string,
  response: ServerResponse,
  acceptLanguage?: string,
  options?: AuthenticateHttpApiKeyOptions,
) {
  let rejectReason: HttpApiKeyRejectReason | null = null
  try {
    const em = resolveEntityManager()
    const record = await findApiKeyBySecret(em, secret)
    if (!record) {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'Invalid or expired API key' }))
      rejectReason = 'invalid_or_expired'
    } else if (!await isStaffTenantActive(em, record.tenantId)) {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'Invalid or expired API key' }))
      rejectReason = 'tenant_inactive'
    } else if (
      (typeof isSessionBoundApiKey === 'function'
        ? isSessionBoundApiKey(record)
        : Boolean(record.sessionTokenHash || record.sessionToken || record.sessionUserId || record.sessionSecretEncrypted || record.opencodeSessionId))
      && !(await resolveVerifiedSessionKeyUserId(em, record))
    ) {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'Invalid or expired API key' }))
      rejectReason = 'invalid_or_expired'
    } else {
      return record
    }
  } catch (error) {
    if (error instanceof ApiKeyVerificationRateLimitError) {
      const locale = resolveForcedLocale(process.env) ?? resolveLocaleFromAcceptLanguage(acceptLanguage) ?? defaultLocale
      const messages = await loadDictionary(locale)
      response.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)),
        [API_KEY_VERIFICATION_THROTTLE_HEADER]: '1',
      })
      response.end(JSON.stringify({
        error: messages['ai_assistant.errors.apiKeyVerificationThrottled'] ?? englishMessages['ai_assistant.errors.apiKeyVerificationThrottled'],
      }))
      rejectReason = 'throttled'
    } else {
      logger.error('MCP transport authentication lookup failed', { err: error })
      reportAiAssistantError(error, 'ai_assistant.mcp_transport_auth_lookup_failed')
      response.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Service temporarily unavailable' },
        id: null,
      }))
    }
  }
  if (rejectReason) {
    options?.onReject?.(rejectReason)
  }
  return null
}
