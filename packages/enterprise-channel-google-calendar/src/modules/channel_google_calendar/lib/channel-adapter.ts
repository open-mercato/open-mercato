import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createHash, randomBytes } from 'node:crypto'
import type {
  BuildOAuthAuthorizeUrlInput,
  BuildOAuthAuthorizeUrlResult,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelNativeContent,
  ConvertOutboundInput,
  ExchangeOAuthCodeInput,
  ExchangeOAuthCodeResult,
  GetMessageStatusInput,
  InboundMessage,
  MessageStatus,
  NormalizedInboundMessage,
  PushRegistration,
  RefreshCredentialsInput,
  RefreshedCredentials,
  RevokeCredentialsInput,
  RegisterPushInput,
  SendMessageInput,
  SendMessageResult,
  UnregisterPushInput,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { buildCalendarSyncWebhookUrl } from '@open-mercato/calendar-sync/modules/calendar_sync/lib/config'
import {
  CalendarAuthError,
  CalendarNotFoundError,
  CalendarProviderUnavailableError,
  CalendarRateLimitError,
  type CalendarProviderTransport,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import {
  fetchGoogleUserInfo,
  getGoogleOAuthClient,
  googleClientCredentialsSchema,
  GoogleHttpError,
  googleUserCredentialsSchema,
  isInsufficientScope403,
  isRateLimit403,
  parseRetryAfterSeconds,
  parseScopes,
  tokenResponseToExpiresAt,
} from '@open-mercato/google-auth'
import { GOOGLE_CALENDAR_SCOPES, readGoogleCalendarConfig } from './config'
import { assertEnterpriseModulesEnabled } from './enterprise-gate'
import { GoogleCalendarClient } from './google-calendar-client'

const logger = createLogger('channel_google_calendar')

const PUSH_STATE_KEYS = [
  'watchChannelId',
  'watchResourceId',
  'pushTokenHash',
  'pushExpiresAt',
  'watchExpirationMs',
] as const

export class GoogleCalendarChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'google_calendar'
  readonly channelType = 'calendar' as const
  readonly requiredConnectFeatures = ['calendar_sync.connect'] as const
  readonly oauthClientFallbackProviderKeys = ['gmail'] as const
  readonly pushStateKeys = PUSH_STATE_KEYS
  readonly capabilities: ChannelCapabilities = {
    threading: false,
    richText: false,
    fileSharing: false,
    readReceipts: false,
    deliveryReceipts: false,
    typingIndicators: false,
    reactions: false,
    multiReactionPerUser: false,
    editMessage: false,
    deleteMessage: false,
    presence: false,
    richBlocks: false,
    interactiveComponents: false,
    inlineImages: false,
    conversationHistory: false,
    contactCards: false,
    locationSharing: false,
    voiceNotes: false,
    stickers: false,
    supportedBodyFormats: ['text'],
    realtimePush: true,
  }

  private readonly transport?: CalendarProviderTransport
  private readonly client: GoogleCalendarClient

  constructor(options?: { transport?: CalendarProviderTransport }) {
    assertEnterpriseModulesEnabled()
    this.transport = options?.transport
    this.client = new GoogleCalendarClient({ transport: options?.transport })
  }

  async buildOAuthAuthorizeUrl(input: BuildOAuthAuthorizeUrlInput): Promise<BuildOAuthAuthorizeUrlResult> {
    const client = googleClientCredentialsSchema.parse(input.credentials)
    const cfg = readGoogleCalendarConfig()
    const oauth = getGoogleOAuthClient()
    const scopes = [...GOOGLE_CALENDAR_SCOPES]
    const authorizeUrl = oauth.buildAuthorizeUrl({
      clientId: client.clientId,
      redirectUri: input.redirectUri,
      state: input.state,
      scopes,
      loginHint: input.loginHint,
      authorizeUrl: cfg.oauthAuthorizeUrl,
    })
    return { authorizeUrl, extra: { scopes } }
  }

  async exchangeOAuthCode(input: ExchangeOAuthCodeInput): Promise<ExchangeOAuthCodeResult> {
    const client = googleClientCredentialsSchema.parse(input.credentials)
    const cfg = readGoogleCalendarConfig()
    const oauth = getGoogleOAuthClient()
    const token = await oauth.exchangeCode({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      redirectUri: input.redirectUri,
      code: input.code,
      tokenUrl: cfg.oauthTokenUrl,
      errorLabel: 'Google Calendar OAuth code exchange failed',
    })

    let email: string | undefined
    let displayName: string | undefined
    let providerSubject: string | undefined
    try {
      const info = await fetchGoogleUserInfo(token.access_token, {
        transport: this.transport,
        timeoutMs: cfg.requestTimeoutMs,
        userinfoUrl: cfg.oauthUserinfoUrl,
      })
      email = info.email?.trim() || undefined
      displayName = info.name?.trim() || email
      providerSubject = info.sub?.trim() || undefined
    } catch (err) {
      if (err instanceof GoogleHttpError) {
        if (err.status === 401 || (err.status === 403 && isInsufficientScope403(err.body))) {
          throw new CalendarAuthError(err.message)
        }
        if (err.status === 429 || (err.status === 403 && isRateLimit403(err.body))) {
          throw new CalendarRateLimitError(err.message, {
            retryAfter: parseRetryAfterSeconds(err.headers.get('retry-after')),
          })
        }
        if (err.status >= 500) {
          throw new CalendarProviderUnavailableError(err.message)
        }
      }
      throw err
    }

    const expiresAt = tokenResponseToExpiresAt(token)
    return {
      credentials: {
        accessToken: token.access_token,
        ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
        ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
        scopes: parseScopes(token.scope, GOOGLE_CALENDAR_SCOPES),
        ...(email ? { email } : {}),
      },
      externalIdentifier: email ?? 'primary',
      ...(providerSubject ? { providerSubject } : {}),
      displayName: displayName ?? 'Google Calendar',
      ...(expiresAt ? { expiresAt } : {}),
      ...(providerSubject ? { initialChannelState: { providerSubject } } : {}),
    }
  }

  async refreshCredentials(input: RefreshCredentialsInput): Promise<RefreshedCredentials> {
    const current = googleUserCredentialsSchema.parse(input.credentials)
    if (!current.refreshToken) {
      throw new Error('requires_reauth')
    }
    if (!input.oauthClient?.clientId) {
      throw new Error('Google Calendar OAuth client configuration is missing')
    }
    const cfg = readGoogleCalendarConfig()
    const oauth = getGoogleOAuthClient()
    const token = await oauth.refreshToken({
      clientId: input.oauthClient.clientId,
      clientSecret: input.oauthClient.clientSecret ?? '',
      refreshToken: current.refreshToken,
      tokenUrl: cfg.oauthTokenUrl,
      errorLabel: 'Google Calendar OAuth token refresh failed',
    })
    const expiresAt = tokenResponseToExpiresAt(token)
    return {
      credentials: {
        accessToken: token.access_token,
        refreshToken: token.refresh_token ?? current.refreshToken,
        ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
        ...(token.scope || current.scopes ? { scopes: parseScopes(token.scope, current.scopes) } : {}),
        ...(current.email ? { email: current.email } : {}),
      },
      ...(expiresAt ? { expiresAt } : {}),
    }
  }

  async revokeCredentials(input: RevokeCredentialsInput): Promise<void> {
    const parsed = googleUserCredentialsSchema.safeParse(input.credentials)
    const token = parsed.success
      ? parsed.data.refreshToken?.trim() || parsed.data.accessToken?.trim()
      : (typeof input.credentials.refreshToken === 'string' && input.credentials.refreshToken.trim())
        || (typeof input.credentials.accessToken === 'string' && input.credentials.accessToken.trim())
        || ''
    if (!token) return
    const cfg = readGoogleCalendarConfig()
    await getGoogleOAuthClient().revokeToken?.({
      token,
      revokeUrl: cfg.oauthRevokeUrl,
      transport: this.transport,
      timeoutMs: Math.min(cfg.requestTimeoutMs, 8_000),
      errorLabel: 'Google Calendar OAuth token revocation failed',
    })
  }

  resolvePushNotificationUrl(): string | null {
    return buildCalendarSyncWebhookUrl(this.providerKey)
  }

  async registerPush(input: RegisterPushInput): Promise<PushRegistration> {
    const webhookUrl = input.notificationUrl || this.resolvePushNotificationUrl()
    if (!webhookUrl) {
      return {
        providerKey: this.providerKey,
        status: 'failed',
        channelStatePatch: { pushStatus: 'failed' },
        error: { code: 'push_not_configured', message: 'OM_CALENDAR_SYNC_WEBHOOK_BASE_URL is not configured' },
      }
    }

    const watchChannelId = `${input.channelId}.${randomBytes(8).toString('hex')}`
    const rawToken = randomBytes(24).toString('hex')
    const pushTokenHash = createHash('sha256').update(rawToken, 'utf8').digest('hex')
    const accessToken =
      typeof input.credentials.accessToken === 'string' ? input.credentials.accessToken : null

    try {
      const res = await this.client.request<{
        id?: string
        resourceId?: string
        expiration?: string
      }>({
        method: 'POST',
        path: '/calendars/primary/events/watch',
        body: {
          id: watchChannelId,
          type: 'web_hook',
          address: webhookUrl,
          token: rawToken,
        },
        accessToken,
        signal: AbortSignal.timeout(30_000),
        deadline: Date.now() + 30_000,
      })

      const expiresAtIso = res?.expiration
        ? new Date(Number(res.expiration)).toISOString()
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()

      return {
        providerKey: this.providerKey,
        status: 'active',
        channelStatePatch: {
          pushStatus: 'active',
          watchChannelId: res?.id ?? watchChannelId,
          watchResourceId: res?.resourceId ?? null,
          pushTokenHash,
          pushExpiresAt: expiresAtIso,
          watchExpirationMs: Date.parse(expiresAtIso),
        },
        recommendedPollIntervalSeconds: 900,
      }
    } catch (err) {
      return {
        providerKey: this.providerKey,
        status: 'failed',
        channelStatePatch: { pushStatus: 'failed' },
        error: {
          code: 'google_calendar_watch_failed',
          message: err instanceof Error ? err.message : 'Google Calendar watch registration failed',
        },
      }
    }
  }

  async unregisterPush(input: UnregisterPushInput): Promise<void> {
    const state = (input.channelState ?? {}) as Record<string, unknown>
    const watchChannelId = typeof state.watchChannelId === 'string' ? state.watchChannelId : null
    const watchResourceId = typeof state.watchResourceId === 'string' ? state.watchResourceId : null
    if (!watchChannelId || !watchResourceId) return

    const accessToken =
      typeof input.credentials.accessToken === 'string' ? input.credentials.accessToken : null
    try {
      await this.client.request<void>({
        method: 'POST',
        path: '/channels/stop',
        body: { id: watchChannelId, resourceId: watchResourceId },
        accessToken,
        signal: AbortSignal.timeout(15_000),
        deadline: Date.now() + 15_000,
      })
    } catch (error) {
      if (error instanceof CalendarNotFoundError) return
      const code = 'google_calendar_watch_stop_failed'
      const failure = new Error('[internal] Google Calendar watch cancellation failed')
      logger.error(failure.message, { code })
      getTelemetryRuntime()?.reportError(failure, { module: 'channel_google_calendar', code })
    }
  }

  async sendMessage(_input: SendMessageInput): Promise<SendMessageResult> {
    throw new Error('[internal] Google Calendar channel does not support sendMessage')
  }

  async verifyWebhook(_input: VerifyWebhookInput): Promise<InboundMessage> {
    // Calendar webhooks are handled exclusively by /api/calendar_sync/webhook/google_calendar;
    // fail closed if ever routed through the messaging webhook path.
    throw new Error('[internal] Google Calendar webhooks are served by /api/calendar_sync/webhook/google_calendar')
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    throw new Error('[internal] Google Calendar channel does not support getStatus')
  }

  async convertOutbound(_input: ConvertOutboundInput): Promise<ChannelNativeContent> {
    throw new Error('[internal] Google Calendar channel does not support convertOutbound')
  }

  async normalizeInbound(_raw: InboundMessage): Promise<NormalizedInboundMessage> {
    throw new Error('[internal] Google Calendar channel does not support normalizeInbound')
  }
}

let cachedChannelAdapter: GoogleCalendarChannelAdapter | null = null

export function getGoogleCalendarChannelAdapter(): GoogleCalendarChannelAdapter {
  assertEnterpriseModulesEnabled()
  if (!cachedChannelAdapter) {
    cachedChannelAdapter = new GoogleCalendarChannelAdapter()
  }
  return cachedChannelAdapter
}

export function createGoogleCalendarChannelAdapter(options?: {
  transport?: CalendarProviderTransport
}): GoogleCalendarChannelAdapter {
  return new GoogleCalendarChannelAdapter(options)
}
