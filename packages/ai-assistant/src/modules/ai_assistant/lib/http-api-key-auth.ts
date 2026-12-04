import type { ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findApiKeyBySecret } from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { isStaffTenantActive } from '@open-mercato/core/modules/auth/lib/tenantEligibility'
import { API_KEY_VERIFICATION_THROTTLE_HEADER, ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { resolveForcedLocale, resolveLocaleFromAcceptLanguage } from '@open-mercato/shared/lib/i18n/locale'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { reportAiAssistantError } from './report-ai-assistant-error'

const logger = createLogger('ai_assistant').child({ component: 'http-api-key-auth' })
const englishMessages = createRequire(import.meta.url)('../i18n/en.json') as typeof import('../i18n/en.json')

export async function authenticateHttpApiKey(resolveEntityManager: () => EntityManager, secret: string, response: ServerResponse, acceptLanguage?: string) {
  try {
    const em = resolveEntityManager()
    let record = await findApiKeyBySecret(em, secret)
    if (record && !await isStaffTenantActive(em, record.tenantId)) record = null
    if (record) return record
    response.writeHead(401, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: 'Invalid or expired API key' }))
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
  return null
}
