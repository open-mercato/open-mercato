import { createLogger } from '@open-mercato/shared/lib/logger'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import { buildAdaptiveCard } from './adaptive-card'
import type { SendActivityInput, SendActivityResult } from './connector-client'
import { teamsCredentialsSchema, type TeamsCredentials } from './credentials'
import {
  InboundAuthError,
  verifyBotFrameworkRequest,
  type VerifyBotRequestDeps,
} from './jwt-verify'
import { issueLinkToken, type TeamsLinkRepository, type TeamsLinkScope, type TeamsUserLinkRecord } from './link-tokens'
import { botRouteParamsSchema, teamsInboundActivitySchema, type TeamsInboundActivity } from './schemas'
import { normalizeServiceUrl } from './service-url'

const logger = createLogger('channel_teams').child({ component: 'bot-endpoint' })

export const BOT_ENDPOINT_MAX_BODY_BYTES = 256 * 1024
// Never matches a real Bot Framework audience; lets an unknown scope run the same verification path as a bad token.
const UNCONFIGURED_PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000'
const PERSONAL_CONVERSATION = 'personal'
const MAX_DISPLAY_NAME_CHARS = 256

export type TeamsBotMessages = {
  connectTitle: string
  connectBody: string
  connectAction: string
  alreadyConnectedTitle: string
  alreadyConnectedBody: string
  connectedTitle: string
  connectedBody: string
}

export type SendActivityFn = (input: SendActivityInput) => Promise<SendActivityResult>

export type InboundBotDeps = {
  loadCredentials: (scope: TeamsLinkScope) => Promise<TeamsCredentials | null>
  getRepository: () => Promise<TeamsLinkRepository> | TeamsLinkRepository
  sendActivity: SendActivityFn
  getMessages: () => Promise<TeamsBotMessages> | TeamsBotMessages
  connectBaseUrl: (credentials: TeamsCredentials) => string
  verifyDeps?: VerifyBotRequestDeps
  now?: () => Date
  maxBodyBytes?: number
}

export type BotEndpointResult = {
  status: number
  body: Record<string, unknown>
  /** For logs/tests only; never sent to the caller. */
  outcome: string
}

const UNAUTHORIZED = { error: 'unauthorized' }

function reply(status: number, body: Record<string, unknown>, outcome: string): BotEndpointResult {
  return { status, body, outcome }
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  return !!left && !!right && left.toLowerCase() === right.toLowerCase()
}

export function toCardActivity(card: ReturnType<typeof buildAdaptiveCard>): Record<string, unknown> {
  return {
    type: 'message',
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }],
  }
}

export function buildConnectUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/backend/channel_teams/connect?token=${encodeURIComponent(token)}`
}

/**
 * The full inbound pipeline for `POST /api/channel_teams/bot/{tenantId}/{organizationId}`.
 * Order matters: everything decidable without the tenant (content type, size, shape) is answered
 * first and identically for every tenant; after that, every failure is the same generic 401.
 */
export async function handleBotRequest(
  request: Request,
  params: unknown,
  deps: InboundBotDeps,
): Promise<BotEndpointResult> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/json\b/i.test(contentType.trim())) {
    return reply(415, { error: 'unsupported_media_type' }, 'unsupported_media_type')
  }

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(request, { maxBytes: deps.maxBodyBytes ?? BOT_ENDPOINT_MAX_BODY_BYTES })
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) return reply(413, { error: 'payload_too_large' }, 'payload_too_large')
    throw error
  }

  let json: unknown
  try {
    json = JSON.parse(rawBody)
  } catch {
    return reply(400, { error: 'invalid_body' }, 'invalid_json')
  }
  const parsedActivity = teamsInboundActivitySchema.safeParse(json)
  if (!parsedActivity.success) return reply(400, { error: 'invalid_body' }, 'invalid_activity')
  const activity = parsedActivity.data

  const parsedParams = botRouteParamsSchema.safeParse(params)
  const scope: TeamsLinkScope | null = parsedParams.success ? parsedParams.data : null

  let credentials: TeamsCredentials | null = null
  if (scope) {
    try {
      credentials = await deps.loadCredentials(scope)
    } catch (error) {
      logger.warn('Teams credentials could not be resolved for inbound activity', {
        error: error instanceof Error ? error.name : 'unknown',
      })
      credentials = null
    }
  }

  // Unknown tenant and bad token must be indistinguishable, so the verifier always runs.
  try {
    await verifyBotFrameworkRequest(
      {
        authorization: request.headers.get('authorization'),
        appId: credentials?.appId ?? UNCONFIGURED_PLACEHOLDER_ID,
        entraTenantId: credentials?.entraTenantId ?? UNCONFIGURED_PLACEHOLDER_ID,
        serviceUrl: activity.serviceUrl,
        channelId: activity.channelId,
      },
      deps.verifyDeps,
    )
  } catch (error) {
    if (error instanceof InboundAuthError) {
      logger.info('Teams inbound request rejected', { code: error.code })
      return reply(401, UNAUTHORIZED, `auth_${error.code}`)
    }
    throw error
  }
  if (!scope || !credentials) {
    logger.info('Teams inbound request rejected', { code: 'not_configured' })
    return reply(401, UNAUTHORIZED, 'auth_not_configured')
  }

  const activityTenant = activity.channelData?.tenant?.id ?? activity.conversation.tenantId ?? null
  if (!sameId(activityTenant, credentials.entraTenantId)) {
    logger.info('Teams inbound request rejected', { code: 'activity_tenant_mismatch' })
    return reply(401, UNAUTHORIZED, 'auth_activity_tenant_mismatch')
  }
  if (activity.conversation.tenantId && !sameId(activity.conversation.tenantId, credentials.entraTenantId)) {
    logger.info('Teams inbound request rejected', { code: 'activity_tenant_mismatch' })
    return reply(401, UNAUTHORIZED, 'auth_activity_tenant_mismatch')
  }

  return handleVerifiedActivity(activity, { scope, credentials }, deps)
}

type VerifiedContext = { scope: TeamsLinkScope; credentials: TeamsCredentials }

type ActivityIntent = 'install' | 'remove' | 'message' | 'ignore'

export function classifyActivity(activity: TeamsInboundActivity, botId: string | null): ActivityIntent {
  const isBot = (member: { id: string }) => !!botId && member.id === botId
  switch (activity.type) {
    case 'installationUpdate':
      if (activity.action === 'add') return 'install'
      if (activity.action === 'remove') return 'remove'
      return 'ignore'
    case 'conversationUpdate':
      if (activity.membersRemoved?.some(isBot)) return 'remove'
      if (activity.membersAdded?.some(isBot)) return 'install'
      return 'ignore'
    case 'message':
      return 'message'
    default:
      return 'ignore'
  }
}

export async function handleVerifiedActivity(
  activity: TeamsInboundActivity,
  context: VerifiedContext,
  deps: InboundBotDeps,
): Promise<BotEndpointResult> {
  const botId = activity.recipient?.id ?? null
  const intent = classifyActivity(activity, botId)
  if (intent === 'ignore') return reply(200, {}, 'ignored')
  // Only 1:1 chats: a link token posted into a group chat would be readable by every member.
  if (activity.conversation.conversationType !== PERSONAL_CONVERSATION) return reply(200, {}, 'ignored_not_personal')
  const aadObjectId = activity.from.aadObjectId
  if (!aadObjectId) return reply(200, {}, 'ignored_no_aad_object_id')

  const serviceUrl = normalizeServiceUrl(activity.serviceUrl)
  if (!serviceUrl) {
    logger.warn('Teams activity carried a serviceUrl outside the allowlist')
    return reply(400, { error: 'invalid_service_url' }, 'rejected_service_url')
  }

  const repo = await deps.getRepository()
  const existing = await repo.findByAadObjectId(context.scope.tenantId, aadObjectId)
  if (existing && existing.organizationId !== context.scope.organizationId) {
    // The unique (tenant, aad) index spans organizations; never move another organization's link.
    logger.warn('Teams user is already linked in another organization of this tenant')
    return reply(200, {}, 'ignored_foreign_organization')
  }

  if (intent === 'remove') {
    if (!existing) return reply(200, {}, 'removed_unknown')
    await repo.update(existing, { status: 'uninstalled', linkTokenHash: null, linkTokenExpiresAt: null })
    return reply(200, {}, 'removed')
  }

  const reference = {
    teamsTenantId: context.credentials.entraTenantId,
    teamsUserId: activity.from.id,
    conversationId: activity.conversation.id,
    serviceUrl,
    displayName: activity.from.name ? activity.from.name.slice(0, MAX_DISPLAY_NAME_CHARS) : existing?.displayName ?? null,
  }
  const messages = await deps.getMessages()

  if (existing && existing.status === 'active' && existing.userId) {
    const link = await repo.update(existing, reference)
    await sendBestEffort(deps, context, link, buildAdaptiveCard({
      title: messages.alreadyConnectedTitle,
      body: messages.alreadyConnectedBody,
    }))
    return reply(200, {}, 'already_connected')
  }

  const now = deps.now?.() ?? new Date()
  const issued = issueLinkToken(now)
  const pending = {
    ...reference,
    status: 'pending' as const,
    userId: null,
    linkedAt: null,
    lastError: null,
    linkTokenHash: issued.hash,
    linkTokenExpiresAt: issued.expiresAt,
  }
  const link = existing
    ? await repo.update(existing, pending)
    : await repo.create({ ...pending, tenantId: context.scope.tenantId, organizationId: context.scope.organizationId, aadObjectId })

  const card = buildAdaptiveCard({
    title: messages.connectTitle,
    body: messages.connectBody,
    linkHref: buildConnectUrl(deps.connectBaseUrl(context.credentials), issued.token),
    linkLabel: messages.connectAction,
  })
  const sent = await sendBestEffort(deps, context, link, card)
  if (!sent) await repo.update(link, { lastError: 'connect_card_send_failed' })
  return reply(200, {}, intent === 'install' ? 'link_issued_on_install' : 'link_issued_on_message')
}

async function sendBestEffort(
  deps: Pick<InboundBotDeps, 'sendActivity'>,
  context: VerifiedContext,
  link: TeamsUserLinkRecord,
  card: ReturnType<typeof buildAdaptiveCard>,
): Promise<boolean> {
  try {
    await deps.sendActivity({
      credentials: context.credentials,
      scope: context.scope,
      serviceUrl: link.serviceUrl,
      conversationId: link.conversationId,
      activity: toCardActivity(card),
    })
    return true
  } catch (error) {
    const detail = error as { reason?: unknown; status?: unknown }
    logger.warn('Teams bot reply could not be sent', {
      reason: typeof detail.reason === 'string' ? detail.reason : 'unknown',
      status: typeof detail.status === 'number' ? detail.status : null,
    })
    return false
  }
}

const MESSAGE_KEYS: Record<keyof TeamsBotMessages, [string, string]> = {
  connectTitle: ['channel_teams.bot.connect.title', 'Connect your Open Mercato account'],
  connectBody: [
    'channel_teams.bot.connect.body',
    'Open the link below while signed in to Open Mercato to receive your notifications here. The link works once and expires in 30 minutes.',
  ],
  connectAction: ['channel_teams.bot.connect.action', 'Connect account'],
  alreadyConnectedTitle: ['channel_teams.bot.alreadyConnected.title', 'Already connected'],
  alreadyConnectedBody: [
    'channel_teams.bot.alreadyConnected.body',
    'This Teams account is connected to Open Mercato. To disconnect it, open your profile in Open Mercato.',
  ],
  connectedTitle: ['channel_teams.bot.connected.title', 'Connected'],
  connectedBody: [
    'channel_teams.bot.connected.body',
    'Your Open Mercato account is now connected. Notifications you enable for Teams will appear in this chat.',
  ],
}

export function translateBotMessages(t: (key: string, fallback: string) => string): TeamsBotMessages {
  const entries = Object.entries(MESSAGE_KEYS).map(([field, [key, fallback]]) => [field, t(key, fallback)])
  return Object.fromEntries(entries) as TeamsBotMessages
}

type ServiceResolver = { resolve: <T = unknown>(name: string) => T }
type CredentialsServiceLike = {
  resolve: (integrationId: string, scope: { organizationId: string; tenantId: string }) => Promise<Record<string, unknown> | null>
}

/** The tenant's bot credentials, resolved strictly from the given scope. `null` when absent or invalid. */
export async function loadTeamsCredentials(
  container: ServiceResolver,
  scope: TeamsLinkScope,
): Promise<TeamsCredentials | null> {
  let service: CredentialsServiceLike
  try {
    service = container.resolve<CredentialsServiceLike>('integrationCredentialsService')
  } catch {
    return null
  }
  const raw = await service.resolve('channel_teams', { tenantId: scope.tenantId, organizationId: scope.organizationId })
  const bag = (raw ?? {}) as Record<string, unknown>
  // The schema is strict; pick its own keys so unrelated bag entries cannot fail the parse.
  const parsed = teamsCredentialsSchema.safeParse({
    appId: bag.appId,
    clientSecret: bag.clientSecret,
    entraTenantId: bag.entraTenantId,
    publicBaseUrl: bag.publicBaseUrl,
    botDisplayName: bag.botDisplayName,
  })
  return parsed.success ? parsed.data : null
}

type IntegrationStateLike = {
  isEnabled: (integrationId: string, scope: { organizationId: string; tenantId: string }) => Promise<boolean>
}

/** The integration's on/off switch for the scope. Fails closed: an unresolvable state service reads as disabled. */
export async function isTeamsIntegrationEnabled(container: ServiceResolver, scope: TeamsLinkScope): Promise<boolean> {
  try {
    const state = container.resolve<IntegrationStateLike>('integrationStateService')
    return await state.isEnabled('channel_teams', { tenantId: scope.tenantId, organizationId: scope.organizationId })
  } catch {
    return false
  }
}

/**
 * Credentials for runtime use (bot endpoint, linking, test message, delivery): `null` unless the
 * integration is enabled for the scope, matching how disabled payment gateways read as unconfigured.
 * Admin setup surfaces use {@link loadTeamsCredentials} so the app package can be prepared before enabling.
 */
export async function loadActiveTeamsCredentials(
  container: ServiceResolver,
  scope: TeamsLinkScope,
): Promise<TeamsCredentials | null> {
  if (!(await isTeamsIntegrationEnabled(container, scope))) return null
  return loadTeamsCredentials(container, scope)
}

/** Best-effort "connected" confirmation after a successful link confirm. Never throws. */
export async function sendConnectedCard(
  deps: Pick<InboundBotDeps, 'sendActivity'>,
  context: VerifiedContext,
  link: TeamsUserLinkRecord,
  messages: Pick<TeamsBotMessages, 'connectedTitle' | 'connectedBody'>,
): Promise<boolean> {
  return sendBestEffort(deps, context, link, buildAdaptiveCard({ title: messages.connectedTitle, body: messages.connectedBody }))
}
