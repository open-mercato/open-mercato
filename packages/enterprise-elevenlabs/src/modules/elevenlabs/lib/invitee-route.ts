import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { STAFF_AUTH_COOKIE_NAME, readUniqueSessionCookieFromHeader } from '@open-mercato/shared/lib/auth/cookies'
import { resolveAuthFromRequestDetailed, TRUSTED_AUTH_CONTEXT_SYMBOL, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY, type RateLimiterContainer } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import {
  acquireUntrustedAdmission,
  buildPublicRequestFingerprint,
  chargeUnverifiedFailure,
  rewardUntrustedAdmission,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import type { ElevenLabsConversation } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID } from './constants'
import { isElevenLabsEnterpriseEnabled } from './enterprise'
import { checkInvitee, isValidLinkTokenShape } from './invitee'
import { loadConversation, type ServiceResolver } from './conversation-service'
import {
  buildElevenLabsScopedBucketKey,
  ELEVENLABS_INVITEE_ADMISSION_SCOPE,
  ELEVENLABS_RATE_LIMITS,
  enforceElevenLabsTrustedIpRateLimit,
  enforceElevenLabsVerifiedRateLimit,
} from './rate-limit'
import { jsonError, readRouteParam, type RouteParams } from './route-context'

export const CONVERSATION_LINK_HEADER = 'x-om-conversation-link'

/** The invitee routes take at most a link token; anything larger is refused before parsing. */
export const INVITEE_MAX_BODY_BYTES = 4 * 1024

export const inviteeRequestBodySchema = z.object({ token: z.string().trim().min(1).max(256).optional() }).loose()

export type InviteeRouteContext = {
  container: ServiceResolver
  em: EntityManager
  conversation: ElevenLabsConversation
  translate: (key: string, fallback: string, params?: Record<string, string | number>) => string
}

type IntegrationStateServiceLike = {
  isEnabled: (integrationId: string, scope: IntegrationScope) => Promise<boolean>
}

class InviteeBodyTooLargeError extends Error {
  constructor() {
    super('[internal] invitee request body too large')
    this.name = 'InviteeBodyTooLargeError'
  }
}

async function readInviteeBody(req: Request): Promise<unknown> {
  let raw: string
  try {
    raw = await readBoundedRequestBody(req, { maxBytes: INVITEE_MAX_BODY_BYTES })
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) throw new InviteeBodyTooLargeError()
    throw error
  }
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return {}
  }
}

const TRUSTED_AUTH_KEY = TRUSTED_AUTH_CONTEXT_SYMBOL ?? Symbol.for('open-mercato.auth.trustedContext')

function readPresentedInviteeAuthCredential(req: Request): {
  hasCredential: boolean
  fingerprintParts: string[]
} {
  const carrier = req as unknown as Record<symbol, { auth?: AuthContext } | undefined>
  const trustedAuth = carrier[TRUSTED_AUTH_KEY]?.auth ?? null
  if (trustedAuth && typeof trustedAuth.sub === 'string' && trustedAuth.sub.length > 0) {
    return {
      hasCredential: true,
      fingerprintParts: [
        'trusted',
        trustedAuth.tenantId ?? '',
        trustedAuth.sub,
        trustedAuth.isApiKey ? 'api_key' : 'user',
        typeof trustedAuth.keyId === 'string' ? trustedAuth.keyId : '',
      ],
    }
  }

  const parts: string[] = []
  const authHeader = (req.headers.get('authorization') || '').trim()
  const lowerAuth = authHeader.toLowerCase()
  let hasBearer = false
  if (lowerAuth.startsWith('bearer ') && authHeader.slice(7).trim().length > 0) {
    parts.push(`bearer:${authHeader.slice(7).trim()}`)
    hasBearer = true
  } else if (lowerAuth.startsWith('apikey ') && authHeader.slice(7).trim().length > 0) {
    parts.push(`apikey:${authHeader.slice(7).trim()}`)
  }
  const apiKeyHeader = (req.headers.get('x-api-key') || '').trim()
  if (apiKeyHeader.length > 0) {
    parts.push(`x-api-key:${apiKeyHeader}`)
  }
  if (!hasBearer) {
    const sessionCookie = readUniqueSessionCookieFromHeader(req.headers.get('cookie'), STAFF_AUTH_COOKIE_NAME)
    if (sessionCookie.status === 'present') {
      parts.push(`cookie:${sessionCookie.value}`)
    }
  }
  return {
    hasCredential: parts.length > 0,
    fingerprintParts: parts,
  }
}

/**
 * Resolves a conversation for its invitee. These routes have no session requirement (a link
 * invitee has no OM account), so authorization happens here: the request must present the bound
 * user session, the bound API key, or the link token (header or body `token`). Tenant and
 * organization come from the stored conversation, never from the request. A per-IP ceiling applies
 * before any lookup when a trusted proxy IP is available; at `trustProxyDepth=0`, failed
 * attempts charge a dedicated unverified bucket and lookups are bounded by untrusted admission
 * while verified callers get a per-conversation bucket. The body is read with a 4 KB cap, and an
 * unknown conversation, a missing credential and a wrong invitee all answer the same 404 so the
 * routes are no existence oracle.
 */
export async function resolveInviteeRoute(
  req: Request,
  routeCtx: RouteParams,
): Promise<{ ok: true; ctx: InviteeRouteContext } | { ok: false; response: Response }> {
  const { translate } = await resolveTranslations()
  if (!isElevenLabsEnterpriseEnabled()) {
    return { ok: false, response: jsonError(404, 'enterprise_disabled', translate('elevenlabs.errors.enterpriseDisabled', 'ElevenLabs voice agents are not available.')) }
  }
  const id = await readRouteParam(routeCtx, 'id')
  if (!id || !z.uuid().safeParse(id).success) {
    return { ok: false, response: jsonError(400, 'invalid_id', translate('elevenlabs.errors.invalidConversationId', 'Invalid conversation id.')) }
  }
  const container = (await createRequestContainer()) as unknown as ServiceResolver
  const rateLimitContainer = container as unknown as RateLimiterContainer
  const rateLimitMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
  const limited = await enforceElevenLabsTrustedIpRateLimit(
    container,
    req,
    ELEVENLABS_RATE_LIMITS.inviteePerIp,
    rateLimitMessage,
    'elevenlabs.invitee_rate_limit_failed',
  )
  if (limited) return { ok: false, response: limited }

  let rawBody: unknown
  try {
    rawBody = await readInviteeBody(req)
  } catch (error) {
    if (error instanceof InviteeBodyTooLargeError) {
      return { ok: false, response: jsonError(413, 'payload_too_large', translate('elevenlabs.errors.requestTooLarge', 'Request body too large.')) }
    }
    throw error
  }
  const body = inviteeRequestBodySchema.safeParse(rawBody ?? {})
  const headerToken = req.headers.get(CONVERSATION_LINK_HEADER)
  const linkToken = headerToken?.trim() || (body.success ? body.data.token ?? null : null)
  const notFound = () => jsonError(404, 'conversation_not_found', translate('elevenlabs.errors.conversationNotFound', 'Conversation not found.'))

  const hasValidLinkToken = isValidLinkTokenShape(linkToken)
  const presentedAuth = readPresentedInviteeAuthCredential(req)
  if (!presentedAuth.hasCredential && !hasValidLinkToken) {
    const unverifiedLimited = await chargeUnverifiedFailure(
      rateLimitContainer,
      req,
      ELEVENLABS_INVITEE_ADMISSION_SCOPE,
      null,
    )
    if (unverifiedLimited) return { ok: false, response: unverifiedLimited }
    return { ok: false, response: notFound() }
  }

  const requestFingerprint = buildPublicRequestFingerprint('elevenlabs:invitee', [
    id,
    hasValidLinkToken ? linkToken! : '',
    ...presentedAuth.fingerprintParts,
  ])
  const admission = await acquireUntrustedAdmission(
    rateLimitContainer,
    req,
    ELEVENLABS_INVITEE_ADMISSION_SCOPE,
    requestFingerprint,
  )
  if (!admission.allowed) return { ok: false, response: admission.response }

  let em: EntityManager | null = null
  let conversation: ElevenLabsConversation | null = null
  let authorized = false
  let authResolutionUnavailable = false
  try {
    let auth: AuthContext = null
    if (presentedAuth.hasCredential) {
      const authResolution = await resolveAuthFromRequestDetailed(req)
      auth = authResolution.auth
      authResolutionUnavailable = authResolution.status === 'error'
    }
    if (auth || hasValidLinkToken) {
      // Forked EntityManager isolates unauthenticated conversation resolution from ambient identity state.
      em = container.resolve<EntityManager>('em').fork()
      conversation = await loadConversation(em, id)
      if (conversation) {
        const check = checkInvitee(conversation, {
          auth: auth
            ? {
                sub: auth.sub,
                tenantId: auth.tenantId ?? null,
                isApiKey: auth.isApiKey === true,
                keyId: typeof auth.keyId === 'string' ? auth.keyId : undefined,
              }
            : null,
          linkToken,
        })
        authorized = check.ok
      }
    }
  } finally {
    admission.release()
  }

  if (!em || !conversation || !authorized) {
    if (authResolutionUnavailable) {
      return { ok: false, response: notFound() }
    }
    const unverifiedLimited = await chargeUnverifiedFailure(
      rateLimitContainer,
      req,
      ELEVENLABS_INVITEE_ADMISSION_SCOPE,
      requestFingerprint,
    )
    if (unverifiedLimited) return { ok: false, response: unverifiedLimited }
    return { ok: false, response: notFound() }
  }

  await rewardUntrustedAdmission(rateLimitContainer, ELEVENLABS_INVITEE_ADMISSION_SCOPE, admission)

  const verifiedLimited = await enforceElevenLabsVerifiedRateLimit(
    container,
    req,
    ELEVENLABS_RATE_LIMITS.inviteeVerified,
    buildElevenLabsScopedBucketKey([conversation.tenantId, conversation.organizationId, conversation.id]),
    rateLimitMessage,
    'elevenlabs.invitee_rate_limit_failed',
  )
  if (verifiedLimited) return { ok: false, response: verifiedLimited }

  const stateService = container.resolve<IntegrationStateServiceLike>('integrationStateService')
  const enabled = await stateService.isEnabled(ELEVENLABS_INTEGRATION_ID, {
    tenantId: conversation.tenantId,
    organizationId: conversation.organizationId,
  })
  if (!enabled) {
    return { ok: false, response: jsonError(409, 'integration_disabled', translate('elevenlabs.errors.integrationDisabled', 'Enable the ElevenLabs integration first.')) }
  }
  return { ok: true, ctx: { container, em, conversation, translate } }
}
