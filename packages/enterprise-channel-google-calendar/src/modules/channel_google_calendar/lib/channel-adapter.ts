import { createHash, randomBytes } from 'node:crypto'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  OAuthAuthorizeInput,
  OAuthExchangeInput,
  OAuthExchangeResult,
  OAuthRefreshInput,
  OAuthRefreshResult,
  PushRegistration,
  RegisterPushInput,
  UnregisterPushInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { buildCalendarSyncWebhookUrl } from '@open-mercato/calendar-sync/modules/calendar_sync/lib/config'
import {
  CalendarAuthError,
  CalendarProviderUnavailableError,
  CalendarRateLimitError,
  type CalendarProviderTransport,
} from '@open-mercato/calendar-sync/modules/calendar_sync/lib/provider'
import {
  fetchGoogleUserInfo,
  getGoogleOAuthClient,
  GoogleHttpError,
  googleUserCredentialsSchema,
  isInsufficientScope403,
  isRateLimit403,
  parseRetryAfterSeconds,
  tokenResponseToExpiresAt,
} from '@open-mercato/google-auth'
import { GOOGLE_CALENDAR_SCOPES, readGoogleCalendarConfig } from './config'
import { assertEnterpriseModulesEnabled } from './enterprise-gate'
import { GoogleCalendarClient } from './google-calendar-client'

const PUSH_STATE_KEYS = [
  'watchChannelId',
  'watchResourceId',
  'pushTokenHash',
  'pushExpiresAt',
] as const

export class GoogleCalendarChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'google_calendar'
  readonly channelType = 'calendar' as const
  readonly integrationId = 'channel_google_calendar'
  readonly label = 'Google Calendar'
  readonly oauthClientFallbackProviderKeys = ['gmail'] as const
  readonly pushStateKeys = PUSH_STATE_KEYS
  readonly userCredentialsSchema = googleUserCredentialsSchema
  readonly capabilities: ChannelCapabilities = {
    sendMessage: false,
    receiveMessage: false,
    attachments: false,
    threading: false,
    typingIndicator: false,
    readReceipts: false,
    realtimePush: true,
    deleteMessage: false,
  }

  private readonly transport?: CalendarProviderTransport
  private readonly client: GoogleCalendarClient

  constructor(options?: { transport?: CalendarProviderTransport }) {
    assertEnterpriseModulesEnabled()
    this.transport = options?.transport
    this.client = new GoogleCalendarClient({ transport: options?.transport })
  }

  async getOAuthAuthorizeUrl(input: OAuthAuthorizeInput): Promise<string> {
    const cfg = readGoogleCalendarConfig()
    const oauth = getGoogleOAuthClient()
    return oauth.buildAuthorizeUrl({
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      state: input.state,
      scopes: [...GOOGLE_CALENDAR_SCOPES],
      loginHint: input.loginHint,
      authorizeUrl: cfg.oauthAuthorizeUrl,
    })
  }

  async exchangeOAuthCode(input: OAuthExchangeInput): Promise<OAuthExchangeResult> {
    const cfg = readGoogleCalendarConfig()
    const oauth = getGoogleOAuthClient()
    const token = await oauth.exchangeCode({
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      redirectUri: input.redirectUri,
      code: input.code,
      tokenUrl: cfg.oauthTokenUrl,
      errorLabel: 'Google Calendar OAuth code exchange failed',
    })

    let email: string | undefined
    let displayName: string | undefined
    try {
      const info = await fetchGoogleUserInfo(token.access_token, {
        transport: this.transport,
        timeoutMs: cfg.requestTimeoutMs,
        userinfoUrl: cfg.oauthUserinfoUrl,
      })
      email = info.email?.trim() || undefined
      displayName = info.name?.trim() || email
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
        scopes: [...GOOGLE_CALENDAR_SCOPES],
        ...(email ? { email } : {}),
      },
      externalIdentifier: email ?? 'primary',
      displayName: displayName ?? 'Google Calendar',
      ...(expiresAt ? { expiresAt } : {}),
    }
  }

  async refreshOAuthToken(input: OAuthRefreshInput): Promise<OAuthRefreshResult> {
    const cfg = readGoogleCalendarConfig()
    const oauth = getGoogleOAuthClient()
    const token = await oauth.refreshToken({
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      refreshToken: input.refreshToken,
      tokenUrl: cfg.oauthTokenUrl,
      errorLabel: 'Google Calendar OAuth token refresh failed',
    })
    const expiresAt = tokenResponseToExpiresAt(token)
    return {
      credentials: {
        accessToken: token.access_token,
        refreshToken: token.refresh_token ?? input.refreshToken,
        ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}),
      },
      ...(expiresAt ? { expiresAt } : {}),
    }
  }

  resolvePushNotificationUrl(): string | null {
    return buildCalendarSyncWebhookUrl(this.providerKey)
  }

  async registerPush(input: RegisterPushInput): Promise<PushRegistration> {
    const webhookUrl = input.notificationUrl || this.resolvePushNotificationUrl()
    if (!webhookUrl) {
      return {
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
        status: 'active',
        channelStatePatch: {
          pushStatus: 'active',
          watchChannelId: res?.id ?? watchChannelId,
          watchResourceId: res?.resourceId ?? null,
          pushTokenHash,
          pushExpiresAt: expiresAtIso,
        },
        recommendedPollIntervalSeconds: 900,
      }
    } catch (err) {
      return {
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
    } catch {
      // Best-effort stop (404/410 when already expired)
    }
  }

  async sendMessage(): Promise<never> {
    throw new Error('[internal] Google Calendar channel does not support sendMessage')
  }

  async normalizeInbound(): Promise<never> {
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
