import type { ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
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

type HttpApiKeyErrorMessageKey =
  | 'ai_assistant.errors.apiKeyVerificationThrottled'
  | 'ai_assistant.errors.invalidOrExpiredApiKey'

async function resolveAuthErrorMessage(
  key: HttpApiKeyErrorMessageKey,
  acceptLanguage?: string,
): Promise<string> {
  const locale = resolveForcedLocale(process.env) ?? resolveLocaleFromAcceptLanguage(acceptLanguage) ?? defaultLocale
  const messages = await loadDictionary(locale)
  return messages[key] ?? englishMessages[key]
}

export type HttpApiKeyRejectReason = 'invalid_or_expired' | 'tenant_inactive' | 'throttled'

export type AuthenticateHttpApiKeyOptions = {
  /**
   * Called on authentication rejection before the HTTP error response is sent.
   * `verifiedApiKey` is supplied only when bcrypt verification succeeded and the
   * rejection happened afterward (`tenant_inactive`); never for unverified keys.
   * Returned promises are awaited; non-promise return values are ignored.
   */
  onReject?: (reason: HttpApiKeyRejectReason, verifiedApiKey?: ApiKey) => unknown
}

export async function authenticateHttpApiKey(
  resolveEntityManager: () => EntityManager,
  secret: string,
  response: ServerResponse,
  acceptLanguage?: string,
  options?: AuthenticateHttpApiKeyOptions,
) {
  let rejectReason: HttpApiKeyRejectReason | null = null
  let verifiedApiKey: ApiKey | undefined
  let sendResponse: (() => void) | null = null
  try {
    const em = resolveEntityManager()
    const record = await findApiKeyBySecret(em, secret)
    if (!record) {
      rejectReason = 'invalid_or_expired'
    } else if (!await isStaffTenantActive(em, record.tenantId)) {
      rejectReason = 'tenant_inactive'
      verifiedApiKey = record
    } else if (
      (typeof isSessionBoundApiKey === 'function'
        ? isSessionBoundApiKey(record)
        : Boolean(record.sessionTokenHash || record.sessionToken || record.sessionUserId || record.sessionSecretEncrypted || record.opencodeSessionId))
      && !(await resolveVerifiedSessionKeyUserId(em, record))
    ) {
      rejectReason = 'invalid_or_expired'
    } else {
      return record
    }
    const errorMessage = await resolveAuthErrorMessage('ai_assistant.errors.invalidOrExpiredApiKey', acceptLanguage)
    sendResponse = () => {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: errorMessage }))
    }
  } catch (error) {
    if (error instanceof ApiKeyVerificationRateLimitError) {
      const errorMessage = await resolveAuthErrorMessage('ai_assistant.errors.apiKeyVerificationThrottled', acceptLanguage)
      const retryAfter = String(Math.ceil(error.retryAfterMs / 1000))
      rejectReason = 'throttled'
      sendResponse = () => {
        response.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': retryAfter,
          [API_KEY_VERIFICATION_THROTTLE_HEADER]: '1',
        })
        response.end(JSON.stringify({ error: errorMessage }))
      }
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
    try {
      await options?.onReject?.(
        rejectReason,
        rejectReason === 'tenant_inactive' ? verifiedApiKey : undefined,
      )
    } catch (error) {
      logger.warn('MCP transport auth rejection callback failed', { reason: rejectReason, err: error })
      reportAiAssistantError(error, 'ai_assistant.mcp_transport_auth_reject_callback_failed')
    }
  }
  sendResponse?.()
  return null
}
