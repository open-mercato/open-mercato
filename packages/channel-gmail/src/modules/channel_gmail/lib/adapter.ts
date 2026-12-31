import type {
  ApplyInboundSourcesChangeInput,
  ApplyPushNotificationInput,
  InboundSourceIssue,
  InboundSourceOption,
  ListInboundSourcesInput,
  ChannelAdapter,
  ChannelNativeContent,
  ConvertOutboundInput,
  BuildOAuthAuthorizeUrlInput,
  BuildOAuthAuthorizeUrlResult,
  DeleteChannelMessageInput,
  ExchangeOAuthCodeInput,
  ExchangeOAuthCodeResult,
  FetchHistoryInput,
  GetMessageStatusInput,
  HistoryPage,
  ImportHistoryInput,
  ImportHistoryPage,
  InboundMessage,
  MessageStatus,
  NormalizedInboundMessage,
  PushRegistration,
  RefreshCredentialsInput,
  RefreshedCredentials,
  RegisterPushInput,
  ResolveContactInput,
  ContactHint,
  SendMessageInput,
  SendMessageResult,
  UnregisterPushInput,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { gmailCapabilities } from './capabilities'
import {
  gmailChannelStateSchema,
  gmailClientCredentialsSchema,
  gmailUserCredentialsSchema,
  parseScopes,
  type GmailChannelState,
  type GmailClientCredentials,
  type GmailUserCredentials,
} from './credentials'
import {
  decodeBase64Url,
  encodeBase64Url,
  getGmailApiClient,
  GmailApiError,
  type GmailApiClient,
  type GmailHistoryRecord,
  type GmailGetMessageHeadersResponse,
  type GmailGetMessageRawResponse,
} from './gmail-client'
import {
  getGoogleOAuthClient,
  tokenResponseToExpiresAt,
} from './oauth'
import {
  convertOutboundForGmail,
  prepareOutboundForGmail,
  type GmailEmailNativeMetadata,
} from './convert-outbound'
import { GMAIL_THREAD_REF_PREFIX, normalizeInboundGmailMessage } from './normalize-inbound'
import {
  GMAIL_INBOX,
  acceptsGmailMessage,
  buildGmailInboundSourceOptions,
  configuredGmailSources,
  intersectsSources,
  rebaseGmailStateForSources,
} from './inbound-sources'
import { emailResolveContact } from '@open-mercato/core/modules/communication_channels/lib/email-contact'
import { decodeCursor, encodeCursor, stripBrackets } from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import {
  IMPORT_HISTORY_DEFAULT_SINCE_DAYS,
  IMPORT_HISTORY_DEFAULT_MAX_MESSAGES,
  getImportHistoryMaxSinceDays,
  getImportHistoryMaxMessages,
} from '@open-mercato/core/modules/communication_channels/lib/import-history-limits'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('channel_gmail')

/**
 * Gmail `ChannelAdapter`. OAuth2-based, polling-driven (`realtimePush: false`).
 *
 * Credential shape on `CommunicationChannel.credentials`:
 *   - Per-user: `{ accessToken, refreshToken?, expiresAt?, scopes?, email? }`
 *   - Tenant OAuth client config sits on `IntegrationCredentials.credentials`
 *     for the `gmail` provider: `{ clientId, clientSecret, scopes? }`. The hub
 *     looks it up by `(tenantId, providerKey='gmail')` and passes it to
 *     `buildOAuthAuthorizeUrl` + `exchangeOAuthCode` + `refreshCredentials`.
 *
 * Sync model:
 *   - Connect reads `gmail.users.getProfile.historyId` and returns it as the
 *     initial cursor, so mail received after the connect is ingested.
 *   - A poll on a channel with no cursor reads the current `historyId` and
 *     persists it; no message fetch is done on that bootstrap call (the
 *     existing inbox is intentionally not back-filled, matching the spec).
 *   - Subsequent polls call `gmail.users.history.list?startHistoryId=…` and
 *     fetch each `messagesAdded` entry's RAW payload.
 *   - If the server returns `404` for the history id (Gmail keeps ~7 days),
 *     we fall back to `gmail.users.messages.list?labelIds=INBOX` and persist
 *     the new historyId from the next `getProfile` call.
 */
/**
 * Overall budget for the post-send Message-ID read-back. The send is already
 * accepted by Gmail but the hub has not persisted it yet, so this enrichment
 * must not hold the worker on Gmail's retry/backoff schedule: one attempt,
 * bounded by this deadline, and on expiry the client-built id is kept.
 */
export const SENT_MESSAGE_ID_READBACK_DEADLINE_MS = 5_000

function withReadBackDeadline(
  request: Promise<GmailGetMessageHeadersResponse>,
): Promise<GmailGetMessageHeadersResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new GmailApiError(
            `Gmail Message-ID read-back exceeded ${SENT_MESSAGE_ID_READBACK_DEADLINE_MS}ms`,
            599,
            'read-back deadline exceeded',
          ),
        ),
      SENT_MESSAGE_ID_READBACK_DEADLINE_MS,
    )
  })
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Gmail replaces the `Message-ID` of a message sent through `users.messages.send`
 * with one it mints itself, and the send response carries only `id`/`threadId`.
 * The recipient's reply, and Gmail's own copy picked up by the next poll, both
 * carry Gmail's id, so the hub must record that one for JWZ threading and
 * sent-folder dedup to resolve this message. Best-effort: on any failure the
 * caller falls back to the client-built id, and the failure is logged and
 * reported to telemetry so a persistent read-back problem stays visible.
 */
async function readSentMessageId(
  api: GmailApiClient,
  auth: { accessToken: string },
  gmailMessageId: string | undefined,
): Promise<string | undefined> {
  if (!gmailMessageId || typeof api.getMessageHeaders !== 'function') return undefined
  try {
    const message = await withReadBackDeadline(
      api.getMessageHeaders(auth, gmailMessageId, ['Message-ID'], {
        maxRetries: 0,
        timeoutMs: SENT_MESSAGE_ID_READBACK_DEADLINE_MS,
      }),
    )
    const header = message.payload?.headers?.find((entry) => entry.name.toLowerCase() === 'message-id')
    return stripBrackets(header?.value)
  } catch (error) {
    logger.warn('could not read back the Message-ID Gmail sent, keeping the client-built id', {
      gmailMessageId,
      err: error,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_gmail',
        code: 'channel_gmail.sent_message_id_readback_failed',
        attributes: { gmailMessageId },
      })
    } catch (telemetryError) {
      logger.warn('could not report a Message-ID read-back failure to telemetry', { err: telemetryError })
    }
    return undefined
  }
}

const CONNECT_PROFILE_LOOKUP_OPTIONS = { maxRetries: 1, timeoutMs: 10_000 } as const

/**
 * Resolves the address of the mailbox a Gmail OAuth connect just authorized.
 * The channel's `externalIdentifier` (the Pub/Sub push lookup key) and the
 * outbound `From` both depend on it, so a connect that cannot resolve it fails
 * instead of creating a channel without an address. Userinfo is asked first for
 * the display name; `users.getProfile` is the fallback when userinfo fails or
 * returns no email (custom scopes without `userinfo.email`).
 */
async function resolveConnectedMailbox(
  accessToken: string,
): Promise<{ email: string; name?: string; historyId?: string }> {
  let name: string | undefined
  try {
    const userInfo = await getGoogleOAuthClient().fetchUserInfo(accessToken)
    name = userInfo.name
    if (userInfo.email) return { email: userInfo.email, name }
  } catch (error) {
    logger.warn('Gmail userinfo lookup failed during connect, falling back to the Gmail profile', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_gmail',
        code: 'channel_gmail.userinfo_fetch_failed',
      })
    } catch (telemetryError) {
      logger.warn('could not report a userinfo lookup failure to telemetry', { err: telemetryError })
    }
  }
  const profile = await getGmailApiClient().getProfile({ accessToken }, CONNECT_PROFILE_LOOKUP_OPTIONS)
  if (!profile.emailAddress) {
    throw new Error('[internal] Gmail connect could not resolve the mailbox address')
  }
  return { email: profile.emailAddress, name, historyId: profile.historyId }
}

/**
 * Reads the mailbox cursor at connect time. Best-effort: on failure the connect
 * still succeeds and the first fetch bootstraps the cursor instead.
 */
async function readConnectHistoryId(accessToken: string): Promise<string | undefined> {
  try {
    const profile = await getGmailApiClient().getProfile({ accessToken }, CONNECT_PROFILE_LOOKUP_OPTIONS)
    return profile.historyId
  } catch (error) {
    logger.warn('could not read the Gmail history cursor during connect', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'channel_gmail',
        code: 'channel_gmail.connect_history_id_failed',
      })
    } catch (telemetryError) {
      logger.warn('could not report a connect history cursor failure to telemetry', { err: telemetryError })
    }
    return undefined
  }
}

class GmailChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'gmail'
  readonly channelType = 'email'
  readonly capabilities = gmailCapabilities

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const api = getGmailApiClient()
    const auth = { accessToken: userCredentials.accessToken }
    let fromAddress = userCredentials.email
    let submittedMessageId: string | undefined
    try {
      if (!fromAddress) {
        const profile = await api.getProfile(auth)
        const mailboxAddress = gmailUserCredentialsSchema.shape.email.safeParse(profile.emailAddress)
        if (!mailboxAddress.success || !mailboxAddress.data) {
          throw new Error('[internal] Gmail profile did not return a valid mailbox address')
        }
        fromAddress = mailboxAddress.data
      }

      const native = await convertOutboundForGmail({
        body: input.content.html ?? input.content.text ?? '',
        bodyFormat: input.content.bodyFormat ?? (input.content.html ? 'html' : 'text'),
        attachments: input.content.attachments,
        channelMetadata: input.metadata,
        fromAddress,
      })
      const metadata = native.metadata as unknown as GmailEmailNativeMetadata
      submittedMessageId = metadata.messageId
      const response = await api.sendRawMessage(auth, {
        rawBase64Url: encodeBase64Url(metadata.rawMessage),
        rawMessage: metadata.rawMessage,
        threadId: metadata.threadId,
      })
      if (!response?.id) throw new GmailApiError('delivery_outcome_unknown', 599, 'delivery_outcome_unknown', { transient: false })
      const sentMessageId = await readSentMessageId(api, auth, response.id)
      return {
        externalMessageId: metadata.messageId ?? response.id,
        conversationId: response.threadId ? `${GMAIL_THREAD_REF_PREFIX}${response.threadId}` : undefined,
        status: 'sent',
        metadata: {
          gmailMessageId: response.id,
          providerMessageId: response.id,
          gmailThreadId: response.threadId,
          labelIds: response.labelIds ?? [],
          ...(sentMessageId ? { messageId: sentMessageId } : {}),
        },
      }
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 401) {
        // `requires_reauth` is a protocol sentinel the hub keys on (see
        // communication_channels error-classification.isReauthError), not a
        // user/log message — do NOT prefix or translate it.
        return { externalMessageId: '', status: 'failed', error: 'requires_reauth' }
      }
      if (!fromAddress && error instanceof GmailApiError) {
        if (error.status >= 500 && error.status < 600) {
          throw Object.assign(error, { transient: true })
        }
        throw error
      }
      if (submittedMessageId && (!(error instanceof GmailApiError) || error.status === 408 || error.status >= 500)) {
        return {
          externalMessageId: '',
          status: 'failed',
          error: 'delivery_outcome_unknown',
          transient: false,
          metadata: { deliveryOutcome: 'unknown', messageId: submittedMessageId },
        }
      }
      const message = error instanceof Error ? error.message : 'Gmail send failed'
      return { externalMessageId: '', status: 'failed', error: message }
    }
  }

  async verifyWebhook(_input: VerifyWebhookInput): Promise<InboundMessage> {
    // Gmail Pub/Sub push (Spec C) is handled by the dedicated `/webhooks/gmail`
    // route + `applyPushNotification`, not this generic hub-webhook hook, so this
    // returns an unhandled event for the generic route to ack 2xx.
    return { raw: {}, eventType: 'other', metadata: { reason: 'gmail-uses-polling-not-push' } }
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    // Gmail exposes no per-message delivery-status API, so we return a
    // best-effort `'sent'` placeholder (a later bounce is not reflected here).
    // Mirrors the IMAP adapter's documented behavior.
    return { status: 'sent' }
  }

  async convertOutbound(input: ConvertOutboundInput): Promise<ChannelNativeContent> {
    return prepareOutboundForGmail(input)
  }

  async normalizeInbound(raw: InboundMessage): Promise<NormalizedInboundMessage> {
    const payload = raw.raw as {
      rawBase64Url?: unknown
      rawBody?: unknown
      gmailMessageId?: unknown
      gmailThreadId?: unknown
      labelIds?: unknown
      accountIdentifier?: unknown
    }
    const rawMessage = pickRawMimeBuffer(payload)
    const gmailMessageId = typeof payload.gmailMessageId === 'string' ? payload.gmailMessageId : 'unknown'
    const gmailThreadId = typeof payload.gmailThreadId === 'string' ? payload.gmailThreadId : gmailMessageId
    const labelIds = Array.isArray(payload.labelIds) ? (payload.labelIds.filter((v) => typeof v === 'string') as string[]) : []
    const accountIdentifier = typeof payload.accountIdentifier === 'string' ? payload.accountIdentifier : 'unknown@gmail'
    return normalizeInboundGmailMessage({
      rawMessage,
      gmailMessageId,
      gmailThreadId,
      gmailLabelIds: labelIds,
      accountIdentifier,
    })
  }

  async buildOAuthAuthorizeUrl(input: BuildOAuthAuthorizeUrlInput): Promise<BuildOAuthAuthorizeUrlResult> {
    const client = parseClientCredentialsOrThrow(input.credentials)
    const scopes = parseScopes(client.scopes)
    const url = getGoogleOAuthClient().buildAuthorizeUrl({
      clientId: client.clientId,
      redirectUri: input.redirectUri,
      state: input.state,
      scopes,
      loginHint: input.loginHint,
    })
    return { authorizeUrl: url, extra: { scopes } }
  }

  async exchangeOAuthCode(input: ExchangeOAuthCodeInput): Promise<ExchangeOAuthCodeResult> {
    const client = parseClientCredentialsOrThrow(input.credentials)
    const token = await getGoogleOAuthClient().exchangeCode({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      redirectUri: input.redirectUri,
      code: input.code,
    })
    const mailbox = await resolveConnectedMailbox(token.access_token)
    const { email, name } = mailbox
    const historyId = mailbox.historyId ?? (await readConnectHistoryId(token.access_token))
    const expiresAt = tokenResponseToExpiresAt(token)
    const credentials: GmailUserCredentials = {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: expiresAt?.toISOString(),
      scopes: token.scope ? token.scope.split(' ').filter(Boolean) : undefined,
      email,
    }
    return {
      credentials: credentials as unknown as Record<string, unknown>,
      externalIdentifier: email,
      displayName: name ?? email,
      expiresAt,
      ...(historyId ? { initialChannelState: { historyId } } : {}),
    }
  }

  async refreshCredentials(input: RefreshCredentialsInput): Promise<RefreshedCredentials> {
    const current = parseUserCredentialsOrThrow(input.credentials)
    if (!current.refreshToken) {
      throw new Error('requires_reauth')
    }
    // Spec A: OAuth client config comes only from `input.oauthClient` (resolved
    // by the hub from the `channel_gmail` integration's tenant-scoped row).
    const clientFromState = resolveGmailOAuthClient(input)
    const token = await getGoogleOAuthClient().refreshToken({
      clientId: clientFromState.clientId,
      clientSecret: clientFromState.clientSecret,
      refreshToken: current.refreshToken,
    })
    const expiresAt = tokenResponseToExpiresAt(token)
    const refreshed: GmailUserCredentials = {
      accessToken: token.access_token,
      // Google does NOT always return a new refresh token — keep the existing one.
      refreshToken: token.refresh_token ?? current.refreshToken,
      expiresAt: expiresAt?.toISOString(),
      scopes: token.scope ? token.scope.split(' ').filter(Boolean) : current.scopes,
      email: current.email,
    }
    return {
      credentials: refreshed as unknown as Record<string, unknown>,
      expiresAt,
    }
  }

  async listInboundSources(input: ListInboundSourcesInput): Promise<InboundSourceOption[]> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const api = getGmailApiClient()
    if (typeof api.listLabels !== 'function') {
      throw new Error('[internal] Gmail client cannot list labels')
    }
    const response = await api.listLabels({ accessToken: userCredentials.accessToken })
    return buildGmailInboundSourceOptions(response.labels ?? [])
  }

  applyInboundSourcesChange(input: ApplyInboundSourcesChangeInput): Record<string, unknown> {
    return rebaseGmailStateForSources(input)
  }

  async fetchHistory(input: FetchHistoryInput): Promise<HistoryPage> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const channelState = gmailChannelStateSchema.parse(input.channelState ?? {})
    const auth = { accessToken: userCredentials.accessToken }
    const api = getGmailApiClient()
    const limit = input.limit ?? 50
    const configured = configuredGmailSources(input.inboundSources)
    if (!configured) return this.fetchHistoryPage(api, auth, userCredentials, channelState, limit, null)
    const { sources, issues } = await resolveExistingLabels(api, auth, configured)
    const page = await this.fetchHistoryPage(api, auth, userCredentials, channelState, limit, sources, configured)
    return issues.length > 0 ? { ...page, sourceIssues: issues } : page
  }

  /**
   * One `fetchHistory` page. `sources` is `null` for the default INBOX scope
   * (the calls this adapter always made) or the selected label ids.
   */
  private async fetchHistoryPage(
    api: GmailApiClient,
    auth: { accessToken: string },
    userCredentials: GmailUserCredentials,
    channelState: GmailChannelState,
    limit: number,
    sources: string[] | null,
    labelOrder: string[] | null = sources,
  ): Promise<HistoryPage> {

    // L3 first-page retry: a prior fallback scan hard-failed on its FIRST page and
    // pinned only the history snapshot (no page token). Re-enter the fallback scan
    // from the first INBOX page so unprocessed messages are retried, not skipped by
    // the bootstrap path below.
    if (channelState.pendingMessagesHistoryIdSnapshot && !channelState.pendingMessagesPageToken) {
      return await this.startMessagesListFallback(
        api,
        auth,
        userCredentials.email ?? 'me',
        channelState.pendingMessagesHistoryIdSnapshot,
        limit,
        sources,
        sources ? channelState.pendingMessagesLabelIndex ?? 0 : 0,
        labelOrder,
      )
    }

    // Bootstrap path: no historyId yet → just persist current historyId and skip fetch.
    if (!channelState.historyId && !channelState.pendingMessagesPageToken) {
      const profile = await api.getProfile(auth)
      const nextState: GmailChannelState = {
        historyId: profile.historyId,
        lastSyncedAt: new Date().toISOString(),
      }
      return {
        messages: [],
        nextCursor: encodeCursor(nextState),
        hasMore: false,
      }
    }

    // Mid-drain fallback (404 path): we previously fell back to messages.list
    // for an expired historyId and still have pages to drain. Resume from the
    // stored pageToken without re-issuing the history.list call.
    if (channelState.pendingMessagesPageToken) {
      return await this.continueMessagesListDrain(
        api,
        auth,
        userCredentials.email ?? 'me',
        channelState,
        limit,
        sources,
        labelOrder,
      )
    }

    // Incremental path: history.list since stored historyId, walking
    // nextPageToken until either (a) all pages drained, or (b) we've collected
    // `limit` messages.
    // CRITICAL: terminal historyId is ONLY advanced after full drain. While a
    // pending pageToken exists in channelState, the original startHistoryId is
    // retained so the next tick re-enters the same history window.
    let messages: NormalizedInboundMessage[] = []
    try {
      return await this.continueHistoryListDrain(
        api,
        auth,
        userCredentials.email ?? 'me',
        channelState,
        String(channelState.historyId),
        limit,
        sources,
      )
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 404) {
        // Gmail history expired (~7-day retention). Fall back to a paged inbox
        // scan via messages.list. Snapshot the post-fallback historyId now so
        // we can advance it once the messages.list drain completes.
        const profile = await api.getProfile(auth)
        return await this.startMessagesListFallback(
          api,
          auth,
          userCredentials.email ?? 'me',
          profile.historyId,
          limit,
          sources,
          0,
          labelOrder,
        )
      }
      throw error
    }
  }

  /**
   * Spec C § Phase C2 — Register Gmail Pub/Sub watch.
   *
   * Calls `gmail.users.watch` with the operator-configured Pub/Sub topic.
   * Returns `historyId` (cursor for subsequent `history.list` calls) and
   * `expiration` (ms since epoch — Gmail caps at ~7 days). Persists both
   * onto `CommunicationChannel.channelState` via the hub's
   * `push.register` command.
   */
  async registerPush(input: RegisterPushInput): Promise<PushRegistration> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const auth = { accessToken: userCredentials.accessToken }
    const api = getGmailApiClient()
    const topicName = (input.providerConfig?.pubsubTopic as string | undefined) ?? ''
    if (!topicName) {
      return {
        providerKey: this.providerKey,
        status: 'failed',
        channelStatePatch: {
          pushStatus: 'failed',
          lastPushError: {
            code: 'missing_topic',
            message: 'Pub/Sub topic not configured',
            at: new Date().toISOString(),
          },
        },
        error: {
          code: 'missing_topic',
          message: 'OM_GMAIL_PUBSUB_TOPIC not configured for this tenant',
        },
      }
    }
    try {
      const configured = configuredGmailSources(input.inboundSources)
      const sources = configured ? (await resolveExistingLabels(api, auth, configured)).sources : null
      if (sources && sources.length === 0) {
        return {
          providerKey: this.providerKey,
          status: 'failed',
          channelStatePatch: {
            pushStatus: 'failed',
            lastPushError: { code: 'no_inbound_labels', message: 'None of the selected labels exists', at: new Date().toISOString() },
          },
          error: { code: 'no_inbound_labels', message: 'None of the selected labels exists' },
        }
      }
      const result = sources
        ? await api.watchInbox(auth, { topicName, labelIds: sources, labelFilterBehavior: 'include' })
        : await api.watchInbox(auth, { topicName, labelIds: ['INBOX'] })
      const expirationMs = Number(result.expiration)
      return {
        providerKey: this.providerKey,
        status: 'active',
        channelStatePatch: {
          historyId: result.historyId,
          watchExpirationMs: Number.isFinite(expirationMs) ? expirationMs : Date.now() + 6 * 24 * 3600 * 1000,
          pubsubTopic: topicName,
          pushStatus: 'active',
          lastPushError: null,
        },
        recommendedPollIntervalSeconds: 1800,
      }
    } catch (error) {
      const status = error instanceof GmailApiError ? error.status : 0
      const detail = error instanceof Error ? error.message : 'watch failed'
      return {
        providerKey: this.providerKey,
        status: 'failed',
        channelStatePatch: {
          pushStatus: 'failed',
          lastPushError: {
            code: `gmail_watch_${status || 'error'}`,
            message: detail.slice(0, 500),
            at: new Date().toISOString(),
          },
        },
        error: { code: `gmail_watch_${status || 'error'}`, message: detail },
      }
    }
  }

  /**
   * Spec C § Phase C2 — Tear down Gmail watch via `gmail.users.stop`.
   * Idempotent: a 404 (no active watch) is swallowed.
   */
  async unregisterPush(input: UnregisterPushInput): Promise<void> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const auth = { accessToken: userCredentials.accessToken }
    const api = getGmailApiClient()
    try {
      await api.stopWatch(auth)
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 404) return
      throw error
    }
  }

  /**
   * Spec C § Phase C2 — Convert a verified Pub/Sub notification into a
   * `HistoryPage`. The notification body itself is just `{ emailAddress,
   * historyId }`; the actual messages come from `history.list` against
   * `channelState.historyId`. We delegate to `fetchHistory` so the
   * pagination / 404-fallback logic stays in one place.
   */
  async applyPushNotification(input: ApplyPushNotificationInput): Promise<HistoryPage> {
    // The notification's `historyId` is informational — Gmail guarantees
    // it is `>= channelState.historyId`, but a multi-event batch may
    // advance further than what `history.list` returns in a single page.
    // Treat the call as "drain whatever is new since the stored cursor".
    // If `channelState.historyId` is absent (a push arrived before the cursor
    // was seeded), `fetchHistory` bootstraps — persists the current historyId
    // and returns zero messages — so this notification's delta is picked up on
    // the next call. In practice `registerPush` seeds the cursor before any
    // push flows, so this edge is not hit in the normal lifecycle.
    return this.fetchHistory({
      conversationId: 'INBOX',
      credentials: input.credentials,
      channelState: input.channelState,
      scope: input.scope,
      // Push notifications are bursty (1/s max per Gmail user); use a
      // smaller per-call limit so the worker drains quickly between
      // notifications without holding the API quota.
      limit: 50,
      ...(input.inboundSources ? { inboundSources: input.inboundSources } : {}),
    } as FetchHistoryInput)
  }

  private async continueHistoryListDrain(
    api: ReturnType<typeof getGmailApiClient>,
    auth: { accessToken: string },
    accountIdentifier: string,
    channelState: GmailChannelState,
    startHistoryId: string,
    limit: number,
    sources: string[] | null,
  ): Promise<HistoryPage> {
    const collected: Array<{ id: string; threadId: string; labelIds?: string[] }> = []
    const seen = new Set<string>()
    let pageToken: string | undefined = channelState.pendingHistoryPageToken
    let lastResponseHistoryId: string | undefined
    let drained = false
    let pagesRead = 0

    // Fully consume each page before deciding to stop: `pageToken` must only ever
    // advance past refs we have actually collected, otherwise a page carrying more
    // than `limit` new refs would silently drop the overflow. `collected` may
    // therefore exceed `limit` by up to one page — bounded and intentional.
    while (true) {
      const history = await api.listHistory(
        auth,
        sources
          ? { startHistoryId, pageToken, labelId: null, historyTypes: ['messageAdded', 'labelAdded'] }
          : { startHistoryId, pageToken },
      )
      lastResponseHistoryId = history.historyId ?? lastResponseHistoryId
      const refs = sources ? collectSourceMessageRefs(history.history ?? [], sources) : collectMessageRefs(history.history ?? [])
<<<<<<< HEAD
      for (const ref of refs) {
        if (seen.has(ref.id)) continue
        seen.add(ref.id)
        collected.push(ref)
=======
      const consumed = new Set(refs.filter((ref) => seen.has(ref.id)).map((ref) => ref.id))
      const pending = refs.filter((ref) => !consumed.has(ref.id))
      const { hardFailed, consumedCount } = await this.fetchAndNormalize(api, auth, pending, accountIdentifier, sources, batch)
      if (consumedCount < pending.length) {
        for (const ref of pending.slice(0, consumedCount)) consumed.add(ref.id)
        nextState.pendingHistoryPageToken = pageToken
        nextState.pendingPageProgress = { consumedIds: [...consumed] }
        return { messages: batch.messages, nextCursor: encodeCursor(nextState), hasMore: !hardFailed }
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
      }
      if (!history.nextPageToken) {
        drained = true
        break
      }
      pageToken = history.nextPageToken
      if (collected.length >= limit) break
      // Without `labelId` most history records belong to other labels and never
      // count toward `limit`; bound the pages read per tick so a busy mailbox
      // keeps its place (pendingHistoryPageToken) instead of walking it all.
      pagesRead += 1
      if (sources && pagesRead >= SOURCES_HISTORY_PAGES_PER_TICK) break
    }

    const { messages, hardFailed } = await this.fetchAndNormalize(api, auth, collected, accountIdentifier, sources)
    const nextState: GmailChannelState = {
      lastSyncedAt: new Date().toISOString(),
    }
    if (hardFailed) {
      // L3: a message failed transiently. Restart the window from startHistoryId
      // on the next tick (drop any page token) so every page — including the one
      // carrying the failed message — is re-read; already-ingested messages dedup
      // at the hub. Do NOT advance the terminal historyId or pin a forward token,
      // which would skip the failed message's page.
      nextState.historyId = startHistoryId
    } else if (drained) {
      // All pages drained — advance the terminal historyId.
      nextState.historyId = lastResponseHistoryId ?? startHistoryId
    } else {
      // Mid-drain — keep the prior startHistoryId pinned + remember the next
      // unconsumed pageToken so the following tick resumes without re-walking.
      nextState.historyId = startHistoryId
      nextState.pendingHistoryPageToken = pageToken
    }
    return {
      messages,
      nextCursor: encodeCursor(nextState),
      // Re-enqueue immediately when a transient failure left work behind.
      hasMore: hardFailed || !drained,
    }
  }

  private async startMessagesListFallback(
    api: ReturnType<typeof getGmailApiClient>,
    auth: { accessToken: string },
    accountIdentifier: string,
    historyIdSnapshot: string,
    limit: number,
    sources: string[] | null = null,
    labelIndex = 0,
    labelOrder: string[] | null = sources,
  ): Promise<HistoryPage> {
    if (sources) {
      return this.walkSourceLabelsFallback(api, auth, accountIdentifier, historyIdSnapshot, limit, sources, labelIndex, undefined, labelOrder ?? sources)
    }
    const list = await api.listMessages(auth, {
      labelIds: ['INBOX'],
      maxResults: limit,
    })
    const refs = (list.messages ?? []).map((m) => ({
      id: m.id,
      threadId: m.threadId,
      labelIds: ['INBOX'],
    }))
    const { messages, hardFailed } = await this.fetchAndNormalize(api, auth, refs, accountIdentifier)
    const drained = !list.nextPageToken
    const nextState: GmailChannelState = {
      lastSyncedAt: new Date().toISOString(),
    }
    if (hardFailed) {
      // L3: this is the FIRST fallback page (no prior page token), so there is
      // nothing to pin. Deliberately leave `historyId` unset so the cursor does
      // NOT advance past the unprocessed messages — the next tick re-enters the
      // same fallback scan and retries them.
      nextState.pendingMessagesHistoryIdSnapshot = historyIdSnapshot
    } else if (drained) {
      nextState.historyId = historyIdSnapshot
    } else {
      nextState.pendingMessagesPageToken = list.nextPageToken
      nextState.pendingMessagesHistoryIdSnapshot = historyIdSnapshot
    }
    return {
      messages,
      nextCursor: encodeCursor(nextState),
      hasMore: hardFailed || !drained,
    }
  }

  private async continueMessagesListDrain(
    api: ReturnType<typeof getGmailApiClient>,
    auth: { accessToken: string },
    accountIdentifier: string,
    channelState: GmailChannelState,
    limit: number,
    sources: string[] | null = null,
    labelOrder: string[] | null = sources,
  ): Promise<HistoryPage> {
    if (sources) {
      return this.walkSourceLabelsFallback(
        api,
        auth,
        accountIdentifier,
        channelState.pendingMessagesHistoryIdSnapshot ?? String(channelState.historyId ?? ''),
        limit,
        sources,
        channelState.pendingMessagesLabelIndex ?? 0,
        channelState.pendingMessagesPageToken,
        labelOrder ?? sources,
      )
    }
    const list = await api.listMessages(auth, {
      labelIds: ['INBOX'],
      maxResults: limit,
      pageToken: channelState.pendingMessagesPageToken,
    })
    const refs = (list.messages ?? []).map((m) => ({
      id: m.id,
      threadId: m.threadId,
      labelIds: ['INBOX'],
    }))
    const { messages, hardFailed } = await this.fetchAndNormalize(api, auth, refs, accountIdentifier)
    const drained = !list.nextPageToken
    const nextState: GmailChannelState = {
      lastSyncedAt: new Date().toISOString(),
    }
    if (hardFailed) {
      // L3: re-pin the SAME page token (not list.nextPageToken) so the next
      // tick re-fetches this page and retries the unprocessed messages.
      nextState.pendingMessagesPageToken = channelState.pendingMessagesPageToken
      nextState.pendingMessagesHistoryIdSnapshot = channelState.pendingMessagesHistoryIdSnapshot
    } else if (drained) {
      nextState.historyId = channelState.pendingMessagesHistoryIdSnapshot ?? channelState.historyId
    } else {
      nextState.pendingMessagesPageToken = list.nextPageToken
      nextState.pendingMessagesHistoryIdSnapshot = channelState.pendingMessagesHistoryIdSnapshot
    }
    return {
      messages,
      nextCursor: encodeCursor(nextState),
      hasMore: hardFailed || !drained,
    }
  }

  /**
   * `messages.list` fallback over the selected labels. `labelIds` is AND-ed, so
   * labels are walked one by one; the drain state keeps the label index next to
   * the page token, and the history snapshot becomes `historyId` once the last
   * label is drained. A transient failure re-reads the same label page.
   */
  private async walkSourceLabelsFallback(
    api: ReturnType<typeof getGmailApiClient>,
    auth: { accessToken: string },
    accountIdentifier: string,
    historyIdSnapshot: string,
    limit: number,
    sources: string[],
    labelIndex: number,
    pageToken: string | undefined,
    labelOrder: string[],
  ): Promise<HistoryPage> {
    const nextState: GmailChannelState = { lastSyncedAt: new Date().toISOString() }
    // The index points into the configured order, which is stable between ticks;
    // a label deleted since the last tick is skipped together with its page token.
    let index = labelIndex
    let token = pageToken
    while (index < labelOrder.length && !sources.includes(labelOrder[index])) {
      index += 1
      token = undefined
    }
    if (index >= labelOrder.length) {
      nextState.historyId = historyIdSnapshot
      return { messages: [], nextCursor: encodeCursor(nextState), hasMore: false }
    }
    const label = labelOrder[index]
    const list = await api.listMessages(auth, {
      labelIds: [label],
      maxResults: limit,
      ...(token ? { pageToken: token } : {}),
    })
<<<<<<< HEAD
    const refs = (list.messages ?? []).map((m) => ({ id: m.id, threadId: m.threadId, labelIds: [label] }))
    const { messages, hardFailed } = await this.fetchAndNormalize(api, auth, refs, accountIdentifier, sources)
    if (hardFailed) {
      nextState.pendingMessagesHistoryIdSnapshot = historyIdSnapshot
      nextState.pendingMessagesLabelIndex = index
      if (token) nextState.pendingMessagesPageToken = token
      return { messages, nextCursor: encodeCursor(nextState), hasMore: true }
=======
    const seen = new Set(progress?.consumedIds)
    const refs = (list.messages ?? []).map(({ id }) => ({ id, labelIds: [label] }))
    const pending = refs.filter((ref) => !seen.has(ref.id))
    const batch: GmailInboundBatch = { messages: [], bytes: 0 }
    const { hardFailed, consumedCount } = await this.fetchAndNormalize(api, auth, pending, accountIdentifier, sources, batch)
    if (consumedCount < pending.length) {
      nextState.pendingMessagesPageToken = pageToken
      nextState.pendingMessagesHistoryIdSnapshot = terminalHistoryId?.toString()
      if (sources) nextState.pendingMessagesLabelIndex = index
      nextState.pendingPageProgress = {
        maxResults,
        consumedIds: [
          ...refs.filter((ref) => seen.has(ref.id)).map((ref) => ref.id),
          ...pending.slice(0, consumedCount).map((ref) => ref.id),
        ],
      }
      if (hardFailed) return { messages: batch.messages, nextCursor: encodeCursor(nextState), hasMore: false }
    } else if (list.nextPageToken || index + 1 < labels.length) {
      nextState.pendingMessagesPageToken = list.nextPageToken
      nextState.pendingMessagesHistoryIdSnapshot = terminalHistoryId?.toString()
      if (sources) nextState.pendingMessagesLabelIndex = list.nextPageToken ? index : index + 1
    } else {
      nextState.historyId = terminalHistoryId
      return { messages: batch.messages, nextCursor: encodeCursor(nextState), hasMore: false }
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
    }
    if (list.nextPageToken) {
      nextState.pendingMessagesPageToken = list.nextPageToken
      nextState.pendingMessagesHistoryIdSnapshot = historyIdSnapshot
      nextState.pendingMessagesLabelIndex = index
      return { messages, nextCursor: encodeCursor(nextState), hasMore: true }
    }
    if (index + 1 < labelOrder.length) {
      nextState.pendingMessagesHistoryIdSnapshot = historyIdSnapshot
      nextState.pendingMessagesLabelIndex = index + 1
      return { messages, nextCursor: encodeCursor(nextState), hasMore: true }
    }
    nextState.historyId = historyIdSnapshot
    return { messages, nextCursor: encodeCursor(nextState), hasMore: false }
  }

  /**
   * Operator-triggered backlog import (Spec B § Phase B6).
   *
   * Reaches BACKWARD in time over `gmail.users.messages.list?q=…`, independent
   * of the forward-polling `historyId` cursor — nothing here reads or writes
   * `GmailChannelState`, so a multi-year backfill can never move the live poll
   * cursor.
   *
   * Scale contract: the cursor carries Gmail's own `nextPageToken` plus a
   * collected counter and the frozen query, so it stays a few hundred bytes for
   * a 50k-message mailbox. Message ids are never enumerated up front.
   */
  async importHistory(input: ImportHistoryInput): Promise<ImportHistoryPage> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const auth = { accessToken: userCredentials.accessToken }
    const api = getGmailApiClient()
    const accountIdentifier = userCredentials.email ?? 'me'

    const maxMessages = clampImportMaxMessages(input.maxMessages)
    const pageSize = resolveImportPageSize()
    const concurrency = resolveImportConcurrency()

    const cursor = decodeGmailImportCursor(input.cursor)
    const afterTerm = cursor?.after ?? buildAfterTerm(clampImportSinceDays(input.sinceDays))
    const queries = buildImportQueries(afterTerm, input.contactEmails)
    const configured = configuredGmailSources(input.inboundSources)
    const issues: InboundSourceIssue[] = []
    let labels: string[] | null = null
    if (configured && cursor?.labels) {
      labels = cursor.labels
    } else if (configured) {
      const resolved = await resolveExistingLabels(api, auth, configured)
      labels = resolved.sources
      issues.push(...resolved.issues)
    }
    const withIssues = () => (issues.length > 0 ? { sourceIssues: issues } : {})
    if (labels && labels.length === 0) return { messages: [], hasMore: false, ...withIssues() }

    let queryIndex = cursor ? cursor.queryIndex : 0
    let labelIndex = labels ? Math.min(cursor?.labelIndex ?? 0, labels.length - 1) : 0
    let pageToken = cursor?.pageToken
    const collectedSoFar = cursor?.collected ?? 0
    let activeQuery: string | undefined = cursor?.query ?? queries[queryIndex]

    const budget = Math.max(0, maxMessages - collectedSoFar)
    if (budget === 0 || queryIndex >= queries.length) {
      return { messages: [], hasMore: false, ...withIssues() }
    }

    const perPage = Math.min(pageSize, budget)
    const refs: Array<{ id: string; threadId: string }> = []
    let listCalls = 0
    const advanceLabel = () => {
      pageToken = undefined
      if (labels && labelIndex + 1 < labels.length) {
        labelIndex += 1
        return
      }
      labelIndex = 0
      queryIndex += 1
      activeQuery = queries[queryIndex]
    }
    while (refs.length < perPage && queryIndex < queries.length && listCalls < IMPORT_MAX_LIST_CALLS_PER_PAGE) {
      listCalls += 1
      let list: Awaited<ReturnType<GmailApiClient['listMessages']>>
      try {
        list = await api.listMessages(auth, {
          query: activeQuery,
          labelIds: labels ? [labels[labelIndex]] : ['INBOX'],
          pageToken,
          maxResults: perPage - refs.length,
        })
      } catch (error) {
        if (!labels || !(await labelDeletedSince(api, auth, error, labels[labelIndex]))) throw error
        // The label list is frozen in the cursor, so the page token always
        // belongs to this label; a label deleted mid-import is skipped with it.
        logger.warn('skipping a Gmail label deleted during history import', { label: labels[labelIndex] })
        issues.push({ source: labels[labelIndex], code: 'not_found' })
        labels.splice(labelIndex, 1)
        pageToken = undefined
        if (labels.length === 0) {
          queryIndex = queries.length
          break
        }
        if (labelIndex >= labels.length) {
          labelIndex = 0
          queryIndex += 1
          activeQuery = queries[queryIndex]
        }
        continue
      }
      for (const message of list.messages ?? []) {
        if (labels && refs.some((ref) => ref.id === message.id)) continue
        refs.push({ id: message.id, threadId: message.threadId })
      }
      if (list.nextPageToken) {
        pageToken = list.nextPageToken
        continue
      }
      advanceLabel()
    }

    const messages = await this.fetchAndNormalizeForImport(api, auth, refs, accountIdentifier, concurrency, labels)

    const collected = collectedSoFar + messages.length
    const exhausted = pageToken === undefined && queryIndex >= queries.length
    const hasMore = !exhausted && collected < maxMessages
    const nextCursor = hasMore
      ? encodeCursor({
          v: labels ? GMAIL_IMPORT_LABELS_CURSOR_VERSION : GMAIL_IMPORT_CURSOR_VERSION,
          after: afterTerm,
          query: queries[queryIndex] ?? activeQuery ?? queries[queries.length - 1],
          queryIndex,
          pageToken,
          collected,
          ...(labels ? { labels, labelIndex } : {}),
        } satisfies GmailImportCursor)
      : undefined

    return { messages, nextCursor, hasMore, ...withIssues() }
  }

  /**
   * Import-path fetch. Diverges from `fetchAndNormalize` deliberately: the
   * forward path stops at the first hard failure to protect the polling cursor,
   * whereas a backlog import has no cursor to protect and must not abandon a
   * multi-year sweep over one unreadable message — so a per-message failure is
   * skipped and logged. Only credential/permission failures (401/403), which
   * would fail every remaining message too, abort the page.
   */
  private async fetchAndNormalizeForImport(
    api: ReturnType<typeof getGmailApiClient>,
    auth: { accessToken: string },
    refs: Array<{ id: string; threadId: string }>,
    accountIdentifier: string,
    concurrency: number,
    sources: string[] | null = null,
  ): Promise<NormalizedInboundMessage[]> {
    const results = new Array<NormalizedInboundMessage | null>(refs.length).fill(null)
    let nextIndex = 0
    const workerCount = Math.max(1, Math.min(concurrency, refs.length))

    const runWorker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex
        nextIndex += 1
        if (index >= refs.length) return
        const ref = refs[index]
        try {
          const raw = await api.getMessageRaw(auth, ref.id)
          if (sources && !acceptsGmailMessage(raw.labelIds, sources)) continue
          const receivedAt = raw.internalDate ? new Date(Number(raw.internalDate)) : undefined
          results[index] = await normalizeInboundGmailMessage({
            rawMessage: decodeBase64Url(raw.raw),
            gmailMessageId: raw.id,
            gmailThreadId: raw.threadId,
            gmailLabelIds: raw.labelIds ?? [],
            accountIdentifier,
            receivedAt,
          })
        } catch (error) {
<<<<<<< HEAD
          if (isFatalGmailImportError(error)) throw error
          logger.warn('skipping unreadable message during history import', {
            gmailMessageId: ref.id,
            reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown error',
          })
        }
=======
          const vanished = error instanceof GmailApiError && (error.status === 404 || error.status === 410)
          if (!vanished && !(error instanceof GmailInboundSizeError)) throw error
          reportSkippedMessage(ref, error, 'skipping unreadable message during history import')
          return null
        }
      }))
      // A revoked grant aborts the entire slice, including any earlier results.
      for (const result of results) {
        if (result.status === 'rejected' && !isRetryableGmailReadError(result.reason)) throw result.reason
      }
      for (const result of results) {
        if (result.status === 'rejected') {
          if (count === 0 && batch.messages.length === 0) throw result.reason
          return count
        }
        if (!appendInbound(batch, result.value)) return count
        count += 1
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    return results.filter((message): message is NormalizedInboundMessage => message !== null)
  }

  async deleteMessage(input: DeleteChannelMessageInput): Promise<void> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const api = getGmailApiClient()
    // Gmail's "delete" capability is delivered as Trash to match the user's
    // mental model and avoid permanent loss on accidental clicks. The user can
    // restore from Trash in the Gmail web UI within 30 days.
    await api.trashMessage({ accessToken: userCredentials.accessToken }, input.externalMessageId)
  }

  async resolveContact(input: ResolveContactInput): Promise<ContactHint | null> {
    return emailResolveContact(input)
  }

  private async fetchAndNormalize(
    api: ReturnType<typeof getGmailApiClient>,
    auth: { accessToken: string },
    refs: Array<{ id: string; threadId: string; labelIds?: string[] }>,
    accountIdentifier: string,
    sources: string[] | null = null,
  ): Promise<{ messages: NormalizedInboundMessage[]; hardFailed: boolean }> {
    const out: NormalizedInboundMessage[] = []
    for (const ref of refs) {
      let raw: GmailGetMessageRawResponse
      try {
        raw = await api.getMessageRaw(auth, ref.id)
      } catch (error) {
<<<<<<< HEAD
        // 404/410: the message is gone — skip it and keep draining.
        if (error instanceof GmailApiError && (error.status === 404 || error.status === 410)) continue
        // Any other failure is potentially transient. Stop here without
        // advancing past the unprocessed messages so the next tick retries them.
        return { messages: out, hardFailed: true }
=======
        if (error instanceof GmailApiError && (error.status === 404 || error.status === 410)) {
          consumedCount += 1
          continue
        }
        if (error instanceof GmailInboundSizeError) {
          reportSkippedMessage(ref, error, 'skipping oversized Gmail inbound message')
          consumedCount += 1
          continue
        }
        if (!isRetryableGmailReadError(error) || (consumedCount === 0 && batch.messages.length === 0)) throw error
        return { consumedCount, hardFailed: true }
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
      }
      const labelIds = raw.labelIds ?? ref.labelIds ?? []
      if (labelIds.includes('DRAFT')) continue
      if (sources && !acceptsGmailMessage(raw.labelIds, sources)) continue
      const rawBuffer = decodeBase64Url(raw.raw)
      // `internalDate` is when Gmail received the message; the MIME Date header
      // is the sender's and must not date the platform message (#6095).
      const receivedAt = raw.internalDate ? new Date(Number(raw.internalDate)) : undefined
      const normalized = await normalizeInboundGmailMessage({
        rawMessage: rawBuffer,
        gmailMessageId: raw.id,
        gmailThreadId: raw.threadId,
        gmailLabelIds: labelIds,
        accountIdentifier,
        receivedAt,
      })
      out.push(normalized)
    }
    return { messages: out, hardFailed: false }
  }
}

// ── Backlog import (importHistory) helpers ───────────────────

const GMAIL_IMPORT_CURSOR_VERSION = 1
/** History pages read per `fetchHistory` call when selected labels are configured. */
const SOURCES_HISTORY_PAGES_PER_TICK = 10
const GMAIL_IMPORT_LABELS_CURSOR_VERSION = 2
const IMPORT_SINCE_DAYS_MIN = 1
const IMPORT_SINCE_DAYS_DEFAULT = IMPORT_HISTORY_DEFAULT_SINCE_DAYS
const IMPORT_MAX_MESSAGES_MIN = 1
const IMPORT_MAX_MESSAGES_DEFAULT = IMPORT_HISTORY_DEFAULT_MAX_MESSAGES
const IMPORT_PAGE_SIZE_DEFAULT = 100
/** `users.messages.list` rejects `maxResults` above 500. */
const IMPORT_PAGE_SIZE_MAX = 500
const IMPORT_CONCURRENCY_DEFAULT = 5
const IMPORT_CONCURRENCY_MAX = 20
/** Senders per `from:(… OR …)` group — keeps each `q` well inside Gmail's URL budget. */
const IMPORT_SENDER_CHUNK_SIZE = 25
/** Matches the hub's `contactEmails` ceiling; bounds the number of query groups. */
const IMPORT_SENDER_MAX = 200
/** Bounds `messages.list` round-trips inside a single page when groups come back empty. */
const IMPORT_MAX_LIST_CALLS_PER_PAGE = 25

interface GmailImportCursor {
  v: number
  /** Frozen `after:<epochSeconds>` term so later pages cannot drift with wall-clock. */
  after: string
  /** Frozen full query for the group the next page resumes on. */
  query: string
  queryIndex: number
  pageToken?: string
  collected: number
  /** Selected label ids frozen at the first page (version 2 cursors only). */
  labels?: string[]
  labelIndex?: number
}

function clampImportSinceDays(value: number): number {
  const raw = Number.isFinite(value) ? Math.trunc(value) : IMPORT_SINCE_DAYS_DEFAULT
  return Math.max(IMPORT_SINCE_DAYS_MIN, Math.min(getImportHistoryMaxSinceDays(), raw))
}

function clampImportMaxMessages(value: number | undefined): number {
  const raw = Number.isFinite(value) ? Math.trunc(value as number) : IMPORT_MAX_MESSAGES_DEFAULT
  return Math.max(IMPORT_MAX_MESSAGES_MIN, Math.min(getImportHistoryMaxMessages(), raw))
}

function resolveEnvInt(name: string, fallback: number, max: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, max)
}

function resolveImportPageSize(): number {
  return resolveEnvInt('OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE', IMPORT_PAGE_SIZE_DEFAULT, IMPORT_PAGE_SIZE_MAX)
}

function resolveImportConcurrency(): number {
  return resolveEnvInt('OM_CHANNEL_GMAIL_IMPORT_CONCURRENCY', IMPORT_CONCURRENCY_DEFAULT, IMPORT_CONCURRENCY_MAX)
}

/**
 * Gmail accepts `after:` as either `YYYY/MM/DD` — resolved in the mailbox
 * owner's display timezone, so the boundary day is ambiguous — or as a Unix
 * timestamp in seconds, which is not. We emit the timestamp form.
 *
 * Either form filters on Gmail's INTERNAL date (when Gmail received the
 * message), not the `Date:` header, so a message with an old header that was
 * recently delivered or migrated into the mailbox counts as recent.
 */
function buildAfterTerm(sinceDays: number): string {
  const epochSeconds = Math.floor((Date.now() - sinceDays * 24 * 60 * 60 * 1000) / 1000)
  return `after:${Math.max(0, epochSeconds)}`
}

function normalizeImportSenders(contactEmails: string[] | undefined): string[] {
  const seen = new Set<string>()
  for (const raw of contactEmails ?? []) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed.includes('@') || /[\s"()]/.test(trimmed)) continue
    seen.add(trimmed)
    if (seen.size >= IMPORT_SENDER_MAX) break
  }
  return Array.from(seen)
}

/**
 * Build the ordered list of Gmail queries this import walks.
 *
 * Gmail's `q` rides in the request URL, so a 200-address `from:(… OR …)` chain
 * would blow past a practical URL budget. Senders are therefore split into
 * groups of `IMPORT_SENDER_CHUNK_SIZE` and the groups are walked SEQUENTIALLY
 * across pages (the cursor records which group is active). Groups are disjoint
 * by construction — a message has exactly one `From` — so no cross-group dedup
 * is needed. With no sender hint a single date-only query is returned.
 */
function buildImportQueries(afterTerm: string, contactEmails: string[] | undefined): string[] {
  const senders = normalizeImportSenders(contactEmails)
  if (senders.length === 0) return [afterTerm]
  const queries: string[] = []
  for (let index = 0; index < senders.length; index += IMPORT_SENDER_CHUNK_SIZE) {
    const group = senders.slice(index, index + IMPORT_SENDER_CHUNK_SIZE)
    queries.push(`${afterTerm} from:(${group.join(' OR ')})`)
  }
  return queries
}

function decodeGmailImportCursor(value: string | undefined): GmailImportCursor | null {
  const parsed = decodeCursor(value)
  if (!parsed || typeof parsed !== 'object') return null
  const candidate = parsed as Partial<Record<keyof GmailImportCursor, unknown>>
  if (candidate.v !== GMAIL_IMPORT_CURSOR_VERSION && candidate.v !== GMAIL_IMPORT_LABELS_CURSOR_VERSION) return null
  if (typeof candidate.after !== 'string' || typeof candidate.query !== 'string') return null
  const queryIndex = typeof candidate.queryIndex === 'number' && candidate.queryIndex >= 0 ? Math.trunc(candidate.queryIndex) : 0
  const collected = typeof candidate.collected === 'number' && candidate.collected >= 0 ? Math.trunc(candidate.collected) : 0
  const pageToken = typeof candidate.pageToken === 'string' && candidate.pageToken.length > 0 ? candidate.pageToken : undefined
  const labels =
    candidate.v === GMAIL_IMPORT_LABELS_CURSOR_VERSION && Array.isArray(candidate.labels)
      ? candidate.labels.filter((label): label is string => typeof label === 'string' && label.length > 0)
      : undefined
  const labelIndex =
    labels && typeof candidate.labelIndex === 'number' && candidate.labelIndex >= 0 ? Math.trunc(candidate.labelIndex) : 0
  return {
    v: candidate.v,
    after: candidate.after,
    query: candidate.query,
    queryIndex,
    pageToken,
    collected,
    ...(labels ? { labels, labelIndex } : {}),
  }
}

function isRetryableGmailReadError(error: unknown): boolean {
  return error instanceof GmailApiError && (error.transient ?? (error.status === 408 || error.status === 429 || error.status >= 500))
}

function collectMessageRefs(
  history: Array<{
    messagesAdded?: Array<{ message: { id: string; threadId: string; labelIds?: string[] } }>
  }>,
): Array<{ id: string; threadId: string; labelIds?: string[] }> {
  const seen = new Set<string>()
  const refs: Array<{ id: string; threadId: string; labelIds?: string[] }> = []
  for (const entry of history) {
    for (const added of entry.messagesAdded ?? []) {
      if (seen.has(added.message.id)) continue
      seen.add(added.message.id)
      refs.push({ id: added.message.id, threadId: added.message.threadId, labelIds: added.message.labelIds })
    }
  }
  return refs
}

/**
 * History candidates for selected labels. History entries usually carry only
 * `id` / `threadId` (and `labelsAdded` only the added labels), so this is a
 * pre-filter; the labels returned by `messages.get` decide what is ingested.
 */
function collectSourceMessageRefs(
  history: GmailHistoryRecord[],
  sources: string[],
): Array<{ id: string; threadId: string; labelIds?: string[] }> {
  const seen = new Set<string>()
  const refs: Array<{ id: string; threadId: string; labelIds?: string[] }> = []
  const add = (message: { id: string; threadId: string; labelIds?: string[] }) => {
    if (seen.has(message.id)) return
    seen.add(message.id)
    refs.push({ id: message.id, threadId: message.threadId, labelIds: message.labelIds })
  }
  for (const entry of history) {
    for (const added of entry.messagesAdded ?? []) {
      const labelIds = added.message.labelIds
      if (Array.isArray(labelIds) && !intersectsSources(labelIds, sources)) continue
      add(added.message)
    }
    for (const labelled of entry.labelsAdded ?? []) {
      if (!intersectsSources(labelled.labelIds, sources)) continue
      add({ id: labelled.message.id, threadId: labelled.message.threadId })
    }
  }
  return refs
}

/**
 * `true` when `messages.list` rejected `label` and `labels.list` confirms it is
 * gone; any other failure (or a failing `labels.list`) is left to the caller.
 */
async function labelDeletedSince(
  api: GmailApiClient,
  auth: { accessToken: string },
  error: unknown,
  label: string,
): Promise<boolean> {
  if (label === GMAIL_INBOX || !(error instanceof GmailApiError) || (error.status !== 400 && error.status !== 404)) return false
  if (typeof api.listLabels !== 'function') return false
  try {
    const response = await api.listLabels(auth)
    return !(response.labels ?? []).some((candidate) => candidate.id === label)
  } catch (listError) {
    logger.warn('could not list Gmail labels to check a failed label read', { err: listError })
    try {
      getTelemetryRuntime()?.reportError(listError, { module: 'channel_gmail', code: 'channel_gmail.labels_list_failed' })
    } catch {
      logger.warn('could not report a Gmail labels listing failure')
    }
    return false
  }
}

/**
 * Drops configured labels that no longer exist (reported as source issues) so
 * the other labels keep syncing. A failing `labels.list` keeps the whole set.
 */
async function resolveExistingLabels(
  api: GmailApiClient,
  auth: { accessToken: string },
  configured: string[],
): Promise<{ sources: string[]; issues: InboundSourceIssue[] }> {
  if (typeof api.listLabels !== 'function') return { sources: configured, issues: [] }
  let ids: Set<string>
  try {
    const response = await api.listLabels(auth)
    ids = new Set((response.labels ?? []).map((label) => label.id))
  } catch (error) {
    logger.warn('could not list Gmail labels; reading the configured labels as they are', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'channel_gmail', code: 'channel_gmail.labels_list_failed' })
    } catch {
      logger.warn('could not report a Gmail labels listing failure')
    }
    return { sources: configured, issues: [] }
  }
  const sources: string[] = []
  const issues: InboundSourceIssue[] = []
  for (const label of configured) {
    if (label === GMAIL_INBOX || ids.has(label)) sources.push(label)
    else issues.push({ source: label, code: 'not_found' })
  }
  return { sources, issues }
}

function parseUserCredentialsOrThrow(value: unknown): GmailUserCredentials {
  const parsed = gmailUserCredentialsSchema.safeParse(value)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    throw new Error(`Invalid Gmail credentials: ${first?.message ?? 'unknown validation error'}`)
  }
  return parsed.data
}

function parseClientCredentialsOrThrow(value: unknown): GmailClientCredentials {
  const parsed = gmailClientCredentialsSchema.safeParse(value)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    throw new Error(`Invalid Gmail OAuth client credentials: ${first?.message ?? 'unknown validation error'}`)
  }
  return parsed.data
}

/**
 * Resolve the OAuth client config for a Gmail refresh from
 * `RefreshCredentialsInput.oauthClient` (Spec A,
 * .ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md).
 *
 * Client-app config must come from this trusted hub-supplied slot only —
 * never from a per-user credentials blob.
 */
function resolveGmailOAuthClient(input: RefreshCredentialsInput): GmailClientCredentials {
  if (!input.oauthClient) {
    throw new Error(
      '[internal] Invalid Gmail OAuth client credentials: oauthClient is required on RefreshCredentialsInput',
    )
  }
  const client = input.oauthClient
  if (!client.clientId) {
    throw new Error('[internal] Invalid Gmail OAuth client credentials: OAuth Client ID required')
  }
  if (!client.clientSecret) {
    throw new Error('[internal] Invalid Gmail OAuth client credentials: clientSecret required')
  }
  return {
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    // Spec A's `OAuthClientConfig.scopes` is `string[]`; `GmailClientCredentials.scopes`
    // is a comma/space-separated string. `parseScopes` accepts either separator.
    ...(client.scopes !== undefined ? { scopes: client.scopes.join(' ') } : {}),
  }
}

function pickRawMimeBuffer(payload: { rawBase64Url?: unknown; rawBody?: unknown }): Buffer {
  if (typeof payload.rawBase64Url === 'string') return decodeBase64Url(payload.rawBase64Url)
  const value = payload.rawBody
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf-8')
  throw new Error('[internal] Gmail normalizeInbound requires `raw.rawBase64Url` or `raw.rawBody`')
}

let cachedAdapter: GmailChannelAdapter | null = null

export function getGmailChannelAdapter(): GmailChannelAdapter {
  if (!cachedAdapter) cachedAdapter = new GmailChannelAdapter()
  return cachedAdapter
}

export { GmailChannelAdapter }
