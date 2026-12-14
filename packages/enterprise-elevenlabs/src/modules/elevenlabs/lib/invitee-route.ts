import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import type { ElevenLabsConversation } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID } from './constants'
import { isElevenLabsEnterpriseEnabled } from './enterprise'
import { checkInvitee } from './invitee'
import { loadConversation, type ServiceResolver } from './conversation-service'
import { jsonError, readRouteParam, type RouteParams } from './route-context'

export const CONVERSATION_LINK_HEADER = 'x-om-conversation-link'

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

/**
 * Resolves a conversation for its invitee. These routes have no session requirement (a link
 * invitee has no OM account), so authorization happens here: the request must present the bound
 * user session, the bound API key, or the link token (header or body `token`). Tenant and
 * organization come from the stored conversation, never from the request.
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
  const body = inviteeRequestBodySchema.safeParse((await readJsonSafe<unknown>(req, {})) ?? {})
  const headerToken = req.headers.get(CONVERSATION_LINK_HEADER)
  const linkToken = headerToken?.trim() || (body.success ? body.data.token ?? null : null)

  const container = (await createRequestContainer()) as unknown as ServiceResolver
  const em = container.resolve<EntityManager>('em').fork()
  const conversation = await loadConversation(em, id)
  const notFound = jsonError(404, 'conversation_not_found', translate('elevenlabs.errors.conversationNotFound', 'Conversation not found.'))
  if (!conversation) return { ok: false, response: notFound }

  const auth = await getAuthFromRequest(req)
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
  if (!check.ok) {
    if (check.reason === 'unauthenticated') {
      return { ok: false, response: jsonError(401, 'unauthorized', translate('elevenlabs.errors.unauthorized', 'Unauthorized')) }
    }
    return { ok: false, response: jsonError(403, 'not_invitee', translate('elevenlabs.errors.notInvitee', 'This conversation is meant for someone else.')) }
  }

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
