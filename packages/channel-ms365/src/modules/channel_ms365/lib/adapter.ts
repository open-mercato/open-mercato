import { createHash } from 'node:crypto'
import type {
  BuildOAuthAuthorizeUrlInput,
  BuildOAuthAuthorizeUrlResult,
  ChannelAdapter,
  ChannelNativeContent,
  ContactHint,
  ConvertOutboundInput,
  DeleteChannelMessageInput,
  ExchangeOAuthCodeInput,
  ExchangeOAuthCodeResult,
  FailedInboundMessage,
  FetchHistoryInput,
  GetMessageStatusInput,
  HistoryPage,
  ImportHistoryInput,
  ImportHistoryPage,
  InboundMessage,
  MessageStatus,
  NormalizedInboundMessage,
  RefreshCredentialsInput,
  RefreshedCredentials,
  ResolveContactInput,
  SendMessageInput,
  SendMessageResult,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { emailResolveContact } from '@open-mercato/core/modules/communication_channels/lib/email-contact'
import { decodeCursor, encodeCursor, ensureBrackets, htmlToText } from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import { classifyOutboundError } from '@open-mercato/core/modules/communication_channels/lib/error-classification'
import {
  buildFailedInboundMessage,
  createPageParseBudget,
  createSanitizedParseTelemetryError,
} from '@open-mercato/core/modules/communication_channels/lib/parse-mime'
import { getImportHistoryMaxSinceDays } from '@open-mercato/core/modules/communication_channels/lib/import-history-limits'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ms365Capabilities } from './capabilities'
import {
  MS365_DEFAULT_TENANT,
  ms365ChannelStateSchema,
  ms365ClientCredentialsSchema,
  ms365UserCredentialsSchema,
  parseScopes,
  type Ms365ChannelState,
  type Ms365ClientCredentials,
  type Ms365UserCredentials,
} from './credentials'
import { convertOutboundForMs365, type Ms365EmailNativeMetadata } from './convert-outbound'
import {
  escapeODataString,
  getGraphMailClient,
  GRAPH_MESSAGE_TOO_LARGE_CODE,
  GraphApiError,
  isResyncRequiredError,
  resolveGraphMaxPageBytes,
  resolveGraphPageSize,
  type GraphAuth,
  type GraphDeltaPage,
  type GraphMailClient,
  type GraphMessageStub,
} from './graph-client'
import { normalizeInboundMs365Message } from './normalize-inbound'
import {
  decodeIdTokenClaims,
  generatePkcePair,
  getMicrosoftOAuthClient,
  tokenResponseToExpiresAt,
} from './oauth'

const logger = createLogger('channel_ms365')

/**
 * Protocol sentinel the hub keys on (see `communication_channels`
 * `error-classification.isReauthError`) — never prefix, translate, or wrap it.
 */
const REQUIRES_REAUTH = 'requires_reauth'

/**
 * How far back the bootstrap delta looks. A mail received a second before the
 * delta token is minted is neither in a `receivedDateTime ge now` initial page
 * nor in any later change page (it never changes again), so a zero-width
 * bootstrap would lose it. The initial pages are therefore filtered from
 * `now - overlap` AND ingested (not just drained), which closes that race at
 * the cost of importing at most two minutes of already-present mail on
 * connect; the hub dedups by message id.
 */
const BOOTSTRAP_OVERLAP_MS = 2 * 60_000

/** Lower bound for the import look-back; the ceiling is the hub's deployment-wide limit. */
const IMPORT_SINCE_DAYS_MIN = 1

/** Graph `$filter` length is bounded; chunk sender lists into OR groups of this size. */
const IMPORT_SENDER_CHUNK_SIZE = 15

/** Length of an import cursor's stub digest: 96 bits, no realistic collision within one import. */
const IMPORT_DONE_KEY_LENGTH = 16

/** Well-known folder id accepted by `POST /me/messages/{id}/move`. */
const DELETED_ITEMS_FOLDER = 'deleteditems'

/**
 * Graph error codes that mean the mailbox cannot be used at all (no licence,
 * REST disabled, consent missing). Permanent — never retried.
 */
const PERMANENT_ACCESS_ERROR_CODES = new Set([
  'erroraccessdenied',
  'mailboxnotenabledforrestapi',
  'errorinvaliduser',
])

type ImportCursor = {
  nextLink?: string
  chunkIndex: number
  /** Unique messages imported so far (never counts a replayed message twice). */
  fetched: number
  /**
   * Lower `receivedDateTime` bound pinned on the first page, so every page and
   * sender chunk of a long import covers the same window.
   */
  since?: string
  /**
   * Upper `receivedDateTime` bound pinned on the first page, so mail arriving
   * during the import cannot shift a re-listed first page.
   */
  until?: string
  /**
   * Digests of every stub already dealt with (imported or skipped) in this
   * import. Kept across pages and sender chunks, so a message displaced onto a
   * later page or a replay is neither re-fetched nor counted twice. Digests
   * rather than Graph ids keep the cursor small at the hub's `maxMessages`
   * ceiling.
   */
  doneKeys: string[]
}

/** Stable diagnostic code logged when a channel has no mailbox identity. */
const MISSING_MAILBOX_IDENTITY_CODE = 'ms365.missing_mailbox_identity'

/** 429 / 5xx / timeout Graph failures — the hub retries these with backoff. */
function isTransientGraphError(error: unknown): boolean {
  return error instanceof GraphApiError && error.transient
}

/**
 * Microsoft 365 `ChannelAdapter`. OAuth2 (Entra ID v2.0 + PKCE), polling-driven
 * through the Graph Inbox delta query (`realtimePush: false`).
 *
 * Credential shapes:
 *   - Per-user (`IntegrationCredentials` at user scope): `{ accessToken,
 *     refreshToken?, expiresAt?, scopes?, email?, displayName?, tenantId? }`.
 *   - Tenant OAuth client config (`IntegrationCredentials` at tenant scope for
 *     `channel_ms365`): `{ clientId, clientSecret, tenantId?, scopes? }`. The hub
 *     resolves it and hands it to `buildOAuthAuthorizeUrl` / `exchangeOAuthCode`
 *     as `credentials`, and to `refreshCredentials` as `oauthClient`.
 *
 * Sync model (spec § Inbound sync model):
 *   - Connect: `exchangeOAuthCode` returns `receivedWatermark` set to
 *     `BOOTSTRAP_OVERLAP_MS` before the connect, so a late first poll loses
 *     nothing received since then.
 *   - Bootstrap: drain an unfiltered Inbox delta to avoid Graph's 5,000-message
 *     limit on filtered delta queries. Store the lower timestamp bound as
 *     `deltaFloor` and apply it before fetching MIME on every page.
 *   - Incremental: follow `nextLink` or `deltaLink`. The bound stays fixed for
 *     the lifetime of that delta sequence, so messages moved into the Inbox
 *     after bootstrap can still qualify even if older than the high watermark.
 *     Flag/read updates are deduped by the hub on message id.
 *   - The stored link only advances after every message of the page was
 *     normalized; a transient failure keeps the previous link so the next tick
 *     re-reads the same page (hub dedups by message id).
 *   - `410 Gone` / `syncStateNotFound`: re-bootstrap from `receivedWatermark`.
 */
class Ms365ChannelAdapter implements ChannelAdapter {
  readonly providerKey = 'ms365'
  readonly channelType = 'email'
  readonly capabilities = ms365Capabilities

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    if (!userCredentials.email) {
      // A channel without a mailbox address cannot send; the only remedy is
      // reconnecting, so surface the hub's sentinel (translated by the hub's
      // requires_reauth notification) instead of a provider-specific English
      // string. Keep the diagnostic code in the server log.
      logger.warn('Microsoft 365 channel has no mailbox identity; reporting requires_reauth', {
        code: MISSING_MAILBOX_IDENTITY_CODE,
      })
      return { externalMessageId: '', status: 'failed', error: REQUIRES_REAUTH }
    }
    let native: ChannelNativeContent
    try {
      native = await convertOutboundForMs365({
        body: input.content.html ?? input.content.text ?? '',
        bodyFormat: input.content.bodyFormat ?? (input.content.html ? 'html' : 'text'),
        attachments: input.content.attachments,
        channelMetadata: input.metadata,
        fromAddress: userCredentials.email,
        fromName: userCredentials.displayName,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Outbound conversion failed'
      return { externalMessageId: '', status: 'failed', error: message }
    }

    const nativeMeta = native.metadata as unknown as Ms365EmailNativeMetadata
    const api = getGraphMailClient()
    const auth: GraphAuth = { accessToken: userCredentials.accessToken }

    let draftId: string
    let internetMessageId: string | undefined
    let conversationId: string | undefined
    try {
      const draft = await api.createDraftFromMime(auth, nativeMeta.rawMessage)
      draftId = draft.id
      internetMessageId = draft.internetMessageId
      conversationId = draft.conversationId
    } catch (error) {
      // Nothing was sent. A transient Graph failure (429/5xx/timeout) is
      // thrown as the structured error so the hub's classifier retries the
      // delivery with backoff instead of failing it permanently.
      if (isTransientGraphError(error)) throw error
      throw permanentSendError(error, 'Microsoft 365 draft creation failed')
    }

    try {
      await api.sendDraft(auth, draftId)
    } catch (error) {
      if (error instanceof GraphApiError && error.status === 401) {
        throw permanentSendError(error, 'Microsoft 365 send failed')
      }
      // `/send` is not retried (non-idempotent). The request may still have
      // gone through with its response lost (timeout, 5xx after commit), and
      // with immutable ids the draft keeps its id once sent — so ask Graph
      // before reporting a failure that would make the hub send a duplicate.
      const state = await api.getMessageState(auth, draftId).catch(() => undefined)
      const alreadySent = state !== undefined && state !== null && state.isDraft === false
      if (!alreadySent) {
        // `/send` only queues the mail (202), so a draft can still read as a
        // draft while Exchange processes a request whose response was lost. Only
        // throttling is a definite rejection; after a timeout or a 5xx the send
        // may be in flight whatever the draft says.
        const confirmedUnsent = state !== undefined && state !== null && state.isDraft === true
          && error instanceof GraphApiError && error.status === 429
        const transient = isTransientGraphError(error)
        if (state !== null && (confirmedUnsent || !transient)) {
          // The draft still exists and either the failure is permanent or the
          // hub is about to retry from scratch: remove the draft so the user's
          // Drafts folder does not accumulate orphans. Best-effort.
          try {
            await api.deleteMessage(auth, draftId)
          } catch (cleanupError) {
            logger.warn('failed to delete orphaned draft after send failure', { err: cleanupError })
          }
        }
        if (confirmedUnsent) {
          // Rejected and not sent: let the hub retry (structured error keeps
          // `transient`/`status` for its classifier).
          throw error
        }
        // Permanent failure, or ambiguous state (could not confirm whether the
        // send went out): fail without retry — a retry could duplicate. Thrown
        // with an explicit `transient: false`, never returned as a `failed`
        // result, whose error text the hub would classify by pattern.
        throw permanentSendError(error, 'Microsoft 365 send failed')
      }
      logger.warn('Microsoft Graph send response was lost but the draft was sent; reporting success', {
        graphMessageId: draftId,
      })
    }

    const externalMessageId = stripAngleBrackets(internetMessageId) ?? stripAngleBrackets(nativeMeta.messageId) ?? draftId
    return {
      externalMessageId,
      conversationId: input.conversationId,
      status: 'sent',
      metadata: {
        graphMessageId: draftId,
        graphConversationId: conversationId,
        internetMessageId: internetMessageId ?? nativeMeta.messageId,
      },
    }
  }

  async verifyWebhook(_input: VerifyWebhookInput): Promise<InboundMessage> {
    // Polling provider — no inbound webhook in phase 1 (Graph change
    // notifications are phase 2). Return an unhandled event so the generic
    // route acknowledges without enqueuing any tenant-scoped work.
    return { raw: {}, eventType: 'other', metadata: { reason: 'ms365-uses-polling-not-push' } }
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    // Graph exposes no per-message delivery-status API; mirror Gmail/IMAP.
    return { status: 'sent' }
  }

  async convertOutbound(input: ConvertOutboundInput): Promise<ChannelNativeContent> {
    // Shape the body here and defer the RFC2822 assembly — which needs
    // From/To — to `sendMessage`. Recipients may be absent at this point
    // (test-send passes them only on `sendMessage.metadata`), so no recipient
    // check happens here. The hub's delivery path, however, feeds this result's
    // `metadata` straight into `sendMessage.metadata`, so the channel metadata
    // (`to`/`cc`/`bcc`/`subject`/`references`/`omThreadToken`/...) MUST be
    // passed through — dropping it made every hub-routed send fail with
    // "requires at least one recipient".
    const html = input.bodyFormat === 'html' ? input.body : undefined
    const text = input.bodyFormat === 'html' ? htmlToText(input.body) : input.body
    const passthrough = { ...(input.channelMetadata ?? {}) }
    return {
      content: {
        text,
        html,
        bodyFormat: input.bodyFormat,
        attachments: input.attachments,
        raw: passthrough,
      },
      metadata: passthrough,
    }
  }

  async normalizeInbound(raw: InboundMessage): Promise<NormalizedInboundMessage> {
    const payload = raw.raw as {
      rawBase64?: unknown
      rawBody?: unknown
      graphMessageId?: unknown
      graphConversationId?: unknown
      internetMessageId?: unknown
      accountIdentifier?: unknown
    }
    const rawMessage = pickRawMimeBuffer(payload)
    return normalizeInboundMs365Message({
      rawMessage,
      graphMessageId: typeof payload.graphMessageId === 'string' ? payload.graphMessageId : 'unknown',
      graphConversationId: typeof payload.graphConversationId === 'string' ? payload.graphConversationId : undefined,
      internetMessageId: typeof payload.internetMessageId === 'string' ? payload.internetMessageId : undefined,
      accountIdentifier: typeof payload.accountIdentifier === 'string' ? payload.accountIdentifier : 'unknown@ms365',
    })
  }

  async buildOAuthAuthorizeUrl(input: BuildOAuthAuthorizeUrlInput): Promise<BuildOAuthAuthorizeUrlResult> {
    const client = parseClientCredentialsOrThrow(input.credentials)
    const scopes = parseScopes(client.scopes)
    const pkce = generatePkcePair()
    const url = getMicrosoftOAuthClient().buildAuthorizeUrl({
      clientId: client.clientId,
      tenantId: client.tenantId,
      redirectUri: input.redirectUri,
      state: input.state,
      scopes,
      codeChallenge: pkce.challenge,
      loginHint: input.loginHint,
    })
    // The verifier travels in the hub's encrypted state cookie and comes back
    // as `stateExtra` on the callback (spec § OAuth flow).
    return { authorizeUrl: url, extra: { codeVerifier: pkce.verifier, scopes, tenantId: client.tenantId } }
  }

  async exchangeOAuthCode(input: ExchangeOAuthCodeInput): Promise<ExchangeOAuthCodeResult> {
    const client = parseClientCredentialsOrThrow(input.credentials)
    const extra = (input.stateExtra ?? {}) as { codeVerifier?: unknown; scopes?: unknown; tenantId?: unknown }
    const codeVerifier = typeof extra.codeVerifier === 'string' ? extra.codeVerifier : ''
    if (!codeVerifier) {
      throw new Error('[internal] Microsoft 365 OAuth callback is missing the PKCE verifier from the initiate step')
    }
    const connectFloor: Ms365ChannelState = {
      receivedWatermark: new Date(Date.now() - BOOTSTRAP_OVERLAP_MS).toISOString(),
    }
    const scopes = Array.isArray(extra.scopes)
      ? extra.scopes.filter((value): value is string => typeof value === 'string')
      : parseScopes(client.scopes)
    const authorityTenant = typeof extra.tenantId === 'string' && extra.tenantId ? extra.tenantId : client.tenantId

    const oauth = getMicrosoftOAuthClient()
    const token = await oauth.exchangeCode({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      tenantId: authorityTenant,
      redirectUri: input.redirectUri,
      code: input.code,
      codeVerifier,
      scopes,
    })

    const claims = decodeIdTokenClaims(token.id_token)
    let email: string | undefined
    let displayName: string | undefined
    try {
      const profile = await oauth.fetchProfile(token.access_token)
      email = normalizeEmail(profile.mail) ?? normalizeEmail(profile.userPrincipalName)
      displayName = profile.displayName ?? undefined
    } catch (error) {
      // Non-fatal: fall back to the id_token claims for the mailbox identity.
      logger.warn('Microsoft Graph profile lookup failed; falling back to id_token claims', { err: error })
    }
    email = email ?? normalizeEmail(claims?.preferred_username) ?? normalizeEmail(claims?.email)
    if (!email) {
      // Without a mailbox address the channel could neither send (no From)
      // nor be matched on reconnect. Fail the exchange so the hub reports
      // the connection as failed instead of creating a dead channel.
      throw new Error(
        '[internal] Microsoft 365 OAuth exchange could not resolve the mailbox address (Graph /me failed and the id_token carries no preferred_username/email claim); check the User.Read, openid and email scopes',
      )
    }
    displayName = displayName ?? claims?.name ?? email

    const expiresAt = tokenResponseToExpiresAt(token)
    const credentials: Ms365UserCredentials = {
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: expiresAt?.toISOString(),
      scopes: token.scope ? token.scope.split(' ').filter(Boolean) : scopes,
      // The full scope list (with resource URIs) the consent was granted for;
      // refreshes MUST request the same list so a sovereign-cloud consent
      // (graph.microsoft.us) is never silently swapped for the public-cloud
      // defaults. Entra's `scope` echo uses short names, so keep this separately.
      requestedScopes: scopes,
      email,
      displayName,
      // Refreshes go to the user's home directory so they keep working even
      // when the admin later changes the configured alias.
      tenantId: claims?.tid ?? authorityTenant,
    }
    return {
      credentials: credentials as unknown as Record<string, unknown>,
      externalIdentifier: email,
      displayName: displayName ?? email,
      expiresAt,
      initialChannelState: connectFloor,
    }
  }

  async refreshCredentials(input: RefreshCredentialsInput): Promise<RefreshedCredentials> {
    const current = parseUserCredentialsOrThrow(input.credentials)
    if (!current.refreshToken) {
      throw new Error(REQUIRES_REAUTH)
    }
    const client = resolveMs365OAuthClient(input)
    // Prefer the scope list the consent was granted for (persisted at
    // exchange); fall back to the tenant config only for legacy rows.
    const refreshScopes =
      Array.isArray(current.requestedScopes) && current.requestedScopes.length > 0
        ? parseScopes(current.requestedScopes.join(' '))
        : parseScopes(client.scopes)
    let token
    try {
      token = await getMicrosoftOAuthClient().refreshToken({
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        tenantId: current.tenantId ?? client.tenantId,
        refreshToken: current.refreshToken,
        scopes: refreshScopes,
      })
    } catch (error) {
      // `invalid_grant` = refresh token revoked/expired (90-day inactivity,
      // password change, admin revocation). Surface the sentinel so the hub
      // flips the channel instead of retrying forever.
      // Log the Entra error code (never the tokens) so an unexpected reauth
      // flip can be diagnosed from the server log.
      logger.warn('Microsoft 365 token refresh failed', {
        channelId: input.channelId,
        reason: error instanceof Error ? error.message : String(error),
      })
      if (error instanceof Error && /invalid_grant|interaction_required|AADSTS7000|AADSTS50173/i.test(error.message)) {
        throw new Error(REQUIRES_REAUTH)
      }
      throw error
    }
    const expiresAt = tokenResponseToExpiresAt(token)
    const refreshed: Ms365UserCredentials = {
      ...current,
      accessToken: token.access_token,
      // Entra rotates the refresh token on every refresh — persist the new one.
      refreshToken: token.refresh_token ?? current.refreshToken,
      expiresAt: expiresAt?.toISOString(),
      scopes: token.scope ? token.scope.split(' ').filter(Boolean) : current.scopes,
    }
    return {
      credentials: refreshed as unknown as Record<string, unknown>,
      expiresAt,
    }
  }

  async fetchHistory(input: FetchHistoryInput): Promise<HistoryPage> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const state = ms365ChannelStateSchema.parse(input.channelState ?? {})
    const auth: GraphAuth = { accessToken: userCredentials.accessToken }
    const api = getGraphMailClient()
    const pageSize = resolveGraphPageSize(input.limit)
    const accountIdentifier = userCredentials.email ?? 'unknown@ms365'

    const link = state.nextLink ?? state.deltaLink
    if (!link) {
      return this.bootstrapDelta(api, auth, pageSize, state.receivedWatermark, accountIdentifier, state)
    }

    let page: GraphDeltaPage
    try {
      page = await api.continueDelta(auth, link, pageSize)
    } catch (error) {
      if (isResyncRequiredError(error)) {
        // Delta token expired — resume from the watermark so nothing received
        // while the token was dead is skipped (spec § Inbound sync model).
        logger.warn('Microsoft Graph delta token expired; re-syncing Inbox from watermark', {
          receivedWatermark: state.receivedWatermark,
        })
        return this.bootstrapDelta(api, auth, pageSize, state.receivedWatermark, accountIdentifier)
      }
      throw toHubError(error)
    }

    return this.ingestDeltaPage(api, auth, page, state, accountIdentifier)
  }

  async importHistory(input: ImportHistoryInput): Promise<ImportHistoryPage> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const auth: GraphAuth = { accessToken: userCredentials.accessToken }
    const api = getGraphMailClient()
    const accountIdentifier = userCredentials.email ?? 'unknown@ms365'
    const maxMessages = Math.max(1, input.maxMessages ?? 1000)
    const pageSize = resolveGraphPageSize()

    const cursor = decodeImportCursor(input.cursor)
    if (cursor.fetched >= maxMessages) {
      return { messages: [], hasMore: false }
    }

    const senderChunks = chunkSenders(input.contactEmails)
    if (cursor.chunkIndex >= senderChunks.length) {
      return { messages: [], hasMore: false }
    }

    const since = cursor.since ?? new Date(Date.now() - clampImportSinceDays(input.sinceDays) * 24 * 60 * 60 * 1000).toISOString()
    const until = cursor.until ?? new Date().toISOString()

    let page
    try {
      if (cursor.nextLink) {
        page = await api.continueList(auth, cursor.nextLink)
      } else {
        page = await api.listInboxMessages(auth, {
          filter: buildImportFilter(new Date(since), senderChunks[cursor.chunkIndex], new Date(until)),
          top: pageSize,
          orderBy: 'receivedDateTime desc',
          includeCount: cursor.chunkIndex === 0 && senderChunks.length === 1,
        })
      }
    } catch (error) {
      throw toHubError(error)
    }

    const remaining = maxMessages - cursor.fetched
    // `doneKeys` tracks progress by identity, so a message is neither re-fetched
    // nor counted against `maxMessages` a second time, whether a replayed page
    // shifted or mail moved into the Inbox pushed it onto a later page. The cap
    // bounds *imported* messages, not candidates: a vanished (404) stub must
    // not use up a slot.
    const doneKeySet = new Set(cursor.doneKeys)
    const candidates = page.value.filter((item) => isIngestCandidate(item, null) && !doneKeySet.has(importDoneKey(item.id)))
    const { messages, failedMessages, hardFailed, truncated, failure, consumedIds } = await this.fetchAndNormalize(api, auth, candidates, accountIdentifier, remaining)
    const withFailed = () => (failedMessages.length > 0 ? { failedMessages } : {})
    if (hardFailed && consumedIds.length === 0) {
      // No progress: the resume cursor would repeat this call's cursor, which
      // the hub reports as a stuck adapter. Surface the real cause instead.
      throw toHubError(failure)
    }
    const fetched = cursor.fetched + messages.length
    const doneKeys = [...cursor.doneKeys, ...consumedIds.map(importDoneKey)]

    if (hardFailed || truncated) {
      // Re-run the same page next time, skipping every stub already dealt
      // with (skipped 404/410 stubs included).
      return {
        messages,
        nextCursor: encodeCursor({
          nextLink: cursor.nextLink,
          chunkIndex: cursor.chunkIndex,
          fetched,
          since,
          until,
          doneKeys,
        } satisfies ImportCursor),
        hasMore: true,
        totalCandidates: page.count,
        ...withFailed(),
      }
    }

    const capped = fetched >= maxMessages
    if (page.nextLink && !capped) {
      return {
        messages,
        nextCursor: encodeCursor({ nextLink: page.nextLink, chunkIndex: cursor.chunkIndex, fetched, since, until, doneKeys } satisfies ImportCursor),
        hasMore: true,
        totalCandidates: page.count,
        ...withFailed(),
      }
    }
    const nextChunk = cursor.chunkIndex + 1
    if (nextChunk < senderChunks.length && !capped) {
      const nextCursor = encodeCursor({ chunkIndex: nextChunk, fetched, since, until, doneKeys } satisfies ImportCursor)
      // Senders without mail must not count as empty pages: the hub stops after
      // ten in a row, and a re-run would stop at the same chunks.
      if (messages.length === 0 && failedMessages.length === 0) return this.importHistory({ ...input, cursor: nextCursor })
      return {
        messages,
        nextCursor,
        hasMore: true,
        totalCandidates: page.count,
        ...withFailed(),
      }
    }
    return { messages, hasMore: false, totalCandidates: page.count, ...withFailed() }
  }

  async deleteMessage(input: DeleteChannelMessageInput): Promise<void> {
    const userCredentials = parseUserCredentialsOrThrow(input.credentials)
    const auth: GraphAuth = { accessToken: userCredentials.accessToken }
    const api = getGraphMailClient()
    // "Delete" is delivered as a move to Deleted Items so an accidental click is
    // recoverable from Outlook, mirroring Gmail's trash semantics.
    //
    // Inbound mail without a MIME `Message-ID` was stored under the fallback
    // `ms365:<graphId>@<account>` id (see `normalize-inbound.ts`); it carries
    // the Graph id directly, so no lookup is needed (and none would succeed).
    let graphId: string | null = parseFallbackGraphId(input.externalMessageId)
    if (!graphId) {
      try {
        graphId = await api.findMessageIdByInternetMessageId(auth, ensureBrackets(input.externalMessageId))
      } catch (error) {
        throw toHubError(error)
      }
    }
    if (!graphId) return
    try {
      await api.moveMessage(auth, graphId, DELETED_ITEMS_FOLDER)
    } catch (error) {
      if (error instanceof GraphApiError && error.status === 404) return
      throw toHubError(error)
    }
  }

  async resolveContact(input: ResolveContactInput): Promise<ContactHint | null> {
    return emailResolveContact(input)
  }

  private async bootstrapDelta(
    api: GraphMailClient,
    auth: GraphAuth,
    pageSize: number,
    previousWatermark: string | undefined,
    accountIdentifier: string,
    resume?: Ms365ChannelState,
  ): Promise<HistoryPage> {
    const previous = parseIsoDate(previousWatermark)
    const floor = previous ?? new Date(Date.now() - BOOTSTRAP_OVERLAP_MS)
    let page: GraphDeltaPage
    try {
      page = await api.startInboxDelta(auth, { pageSize })
    } catch (error) {
      throw toHubError(error)
    }
    const seededState: Ms365ChannelState = {
      deltaFloor: floor.toISOString(),
      receivedWatermark: floor.toISOString(),
      ...(resume?.pageConsumedIds?.length
        ? { pendingWatermark: resume.pendingWatermark, pageConsumedIds: resume.pageConsumedIds }
        : {}),
    }
    return this.ingestDeltaPage(api, auth, page, seededState, accountIdentifier)
  }

  /**
   * Normalize one delta page and compute the next persisted state. The link
   * only advances when every candidate on the page was fetched; a transient
   * `$value` failure keeps the incoming state so the next tick re-reads the
   * same page.
   */
  private async ingestDeltaPage(
    api: GraphMailClient,
    auth: GraphAuth,
    page: GraphDeltaPage,
    state: Ms365ChannelState,
    accountIdentifier: string,
  ): Promise<HistoryPage> {
    const floor = parseIsoDate(state.deltaFloor)
    const alreadyConsumed = new Set(state.pageConsumedIds ?? [])
    const candidates = page.value.filter((item) => isIngestCandidate(item, floor) && !alreadyConsumed.has(item.id))
    const { messages, failedMessages, hardFailed, truncated, consumedIds } = await this.fetchAndNormalize(api, auth, candidates, accountIdentifier)
    const withFailed = () => (failedMessages.length > 0 ? { failedMessages } : {})
    const now = new Date().toISOString()

    if (hardFailed) {
      const consumedSet = new Set(consumedIds)
      const consumedMax = maxReceivedDateTime(candidates.filter((item) => consumedSet.has(item.id)))
      const pinned: Ms365ChannelState = {
        ...state,
        ...(consumedIds.length > 0
          ? {
              pendingWatermark: laterIso(state.pendingWatermark, consumedMax),
              pageConsumedIds: [...alreadyConsumed, ...consumedIds],
            }
          : {}),
        lastSyncedAt: now,
      }
      return { messages, nextCursor: encodeCursor(pinned), hasMore: false, ...withFailed() }
    }

    if (truncated) {
      const consumedSet = new Set(consumedIds)
      const consumedMax = maxReceivedDateTime(candidates.filter((item) => consumedSet.has(item.id)))
      const resumable: Ms365ChannelState = {
        ...state,
        pendingWatermark: laterIso(state.pendingWatermark, consumedMax),
        pageConsumedIds: [...alreadyConsumed, ...consumedIds],
        lastSyncedAt: now,
      }
      return { messages, nextCursor: encodeCursor(resumable), hasMore: true, ...withFailed() }
    }

    const seenMax = maxReceivedDateTime(candidates)
    const pendingMax = laterIso(state.pendingWatermark, seenMax)

    if (page.deltaLink) {
      const nextState: Ms365ChannelState = {
        deltaLink: page.deltaLink,
        deltaFloor: state.deltaFloor,
        receivedWatermark: laterIso(state.receivedWatermark, pendingMax) ?? state.receivedWatermark,
        lastSyncedAt: now,
      }
      return { messages, nextCursor: encodeCursor(nextState), hasMore: false, ...withFailed() }
    }

    const nextState: Ms365ChannelState = {
      deltaLink: state.deltaLink,
      nextLink: page.nextLink,
      deltaFloor: state.deltaFloor,
      receivedWatermark: state.receivedWatermark,
      pendingWatermark: pendingMax,
      lastSyncedAt: now,
    }
    return { messages, nextCursor: encodeCursor(nextState), hasMore: Boolean(page.nextLink), ...withFailed() }
  }

  /**
   * Fetch + normalize each candidate. 404/410 on `$value` means the message
   * is gone — skip it; a message over the MIME size cap is skipped with a
   * warning. Any other failure stops the page without advancing past the
   * unprocessed messages (`hardFailed: true`); a 401 is re-thrown so the hub
   * flips the channel to `requires_reauth`.
   *
   * `consumedIds` are the stubs dealt with (fetched or skipped) before the
   * loop stopped — what a replayed page skips.
   *
   * Once the raw bytes fetched in this call reach `OM_CHANNEL_MS365_MAX_PAGE_BYTES`
   * the loop stops with `truncated: true`, so a page of large mail is spread
   * over several calls instead of being held in memory at once.
   */
  private async fetchAndNormalize(
    api: GraphMailClient,
    auth: GraphAuth,
    stubs: GraphMessageStub[],
    accountIdentifier: string,
    maxMessages: number = Number.POSITIVE_INFINITY,
  ): Promise<{
    messages: NormalizedInboundMessage[]
    failedMessages: FailedInboundMessage[]
    hardFailed: boolean
    truncated: boolean
    failure?: unknown
    consumedIds: string[]
  }> {
    const out: NormalizedInboundMessage[] = []
    const failedMessages: FailedInboundMessage[] = []
    const consumedIds: string[] = []
    const maxPageBytes = resolveGraphMaxPageBytes()
    const parseBudget = createPageParseBudget()
    let heldBytes = 0
    for (const stub of stubs) {
      if (out.length >= maxMessages) break
      if (heldBytes >= maxPageBytes || (consumedIds.length > 0 && parseBudget.exceeded())) {
        return { messages: out, failedMessages, hardFailed: false, truncated: true, consumedIds }
      }
      let rawMessage: Buffer
      try {
        rawMessage = await api.getMessageMime(auth, stub.id)
      } catch (error) {
        if (error instanceof GraphApiError && (error.status === 404 || error.status === 410)) {
          consumedIds.push(stub.id)
          continue
        }
        if (error instanceof GraphApiError && error.code === GRAPH_MESSAGE_TOO_LARGE_CODE) {
          logger.warn('Microsoft Graph message exceeds the MIME size cap; skipping', {
            graphMessageId: stub.id,
            detail: error.detail,
          })
          consumedIds.push(stub.id)
          continue
        }
        if (error instanceof GraphApiError && error.status === 401) throw toHubError(error)
        if (!isTransientGraphError(error)) {
          // A permanent failure (403 access denied, malformed request, …)
          // would never clear by re-reading the same page: pinning the cursor
          // here would block every later message while the channel still
          // reports connected. Surface it to the hub instead.
          throw toHubError(error)
        }
        logger.warn('Microsoft Graph message fetch failed transiently; pinning cursor for retry', {
          graphMessageId: stub.id,
          err: error,
        })
        return { messages: out, failedMessages, hardFailed: true, truncated: false, failure: error, consumedIds }
      }
      heldBytes += rawMessage.byteLength
      try {
        const normalized = await normalizeInboundMs365Message({
          rawMessage,
          graphMessageId: stub.id,
          graphConversationId: stub.conversationId,
          internetMessageId: stub.internetMessageId,
          accountIdentifier,
          fallbackDate: parseIsoDate(stub.receivedDateTime) ?? undefined,
        })
        out.push(normalized)
      } catch (error) {
        if (classifyOutboundError(error).transient) throw error
        const telemetry = createSanitizedParseTelemetryError(error)
        logger.warn('permanent Microsoft 365 inbound parse failure; skipping message for dead-letter', {
          graphMessageId: stub.id,
          reason: telemetry.reason,
        })
        try {
          getTelemetryRuntime()?.reportError(telemetry.error, {
            module: 'channel_ms365',
            code: 'channel_ms365.inbound_parse_failed',
            attributes: { graphMessageId: stub.id, reason: telemetry.reason },
          })
        } catch (telemetryError) {
          logger.warn('could not report a Microsoft 365 inbound parse failure to telemetry', { err: telemetryError })
        }
        failedMessages.push(buildFailedInboundMessage({
          externalMessageId: `ms365:${stub.id}@${accountIdentifier}`,
          externalUid: stub.id,
          error,
          rawMessage,
          channelMetadata: {
            uid: stub.id,
            graphMessageId: stub.id,
            graphConversationId: stub.conversationId,
            internetMessageId: stub.internetMessageId,
          },
        }))
      }
      consumedIds.push(stub.id)
    }
    return { messages: out, failedMessages, hardFailed: false, truncated: false, consumedIds }
  }
}

// ── helpers ──────────────────────────────────────────────────

function importDoneKey(graphMessageId: string): string {
  return createHash('sha256').update(graphMessageId).digest('base64url').slice(0, IMPORT_DONE_KEY_LENGTH)
}

function isIngestCandidate(item: GraphMessageStub, floor: Date | null): boolean {
  if (!item || typeof item.id !== 'string' || item.id.length === 0) return false
  if (item['@removed']) return false
  if (item.isDraft) return false
  if (!floor) return true
  const received = parseIsoDate(item.receivedDateTime)
  // Items without a timestamp cannot be classified; ingest them (dedup at hub)
  // rather than silently dropping mail.
  if (!received) return true
  return received.getTime() >= floor.getTime()
}

/**
 * Recover the Graph id from the `ms365:<graphId>@<account>` fallback id that
 * `normalize-inbound.ts` assigns to inbound mail without a MIME `Message-ID`.
 * Graph ids are base64url-ish and never contain `@`, so the split is unambiguous.
 */
export function parseFallbackGraphId(externalMessageId: string): string | null {
  const bare = stripAngleBrackets(externalMessageId) ?? externalMessageId
  if (!bare.startsWith('ms365:')) return null
  // The account part is itself an address, so split on the first `@`.
  const at = bare.indexOf('@', 'ms365:'.length)
  const graphId = at === -1 ? bare.slice('ms365:'.length) : bare.slice('ms365:'.length, at)
  return graphId.length > 0 ? graphId : null
}

function clampImportSinceDays(value: number): number {
  const raw = Number.isFinite(value) ? Math.trunc(value) : IMPORT_SINCE_DAYS_MIN
  return Math.max(IMPORT_SINCE_DAYS_MIN, Math.min(getImportHistoryMaxSinceDays(), raw))
}

function maxReceivedDateTime(items: GraphMessageStub[]): string | undefined {
  let max: Date | null = null
  for (const item of items) {
    const received = parseIsoDate(item.receivedDateTime)
    if (received && (!max || received.getTime() > max.getTime())) max = received
  }
  return max ? max.toISOString() : undefined
}

function laterIso(a: string | undefined, b: string | undefined): string | undefined {
  const dateA = parseIsoDate(a)
  const dateB = parseIsoDate(b)
  if (dateA && dateB) return dateA.getTime() >= dateB.getTime() ? dateA.toISOString() : dateB.toISOString()
  return dateA?.toISOString() ?? dateB?.toISOString()
}

function parseIsoDate(value: string | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date : null
}

function normalizeEmail(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  return trimmed.includes('@') ? trimmed : undefined
}

function stripAngleBrackets(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  const stripped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed
  return stripped.length > 0 ? stripped : undefined
}

function pickRawMimeBuffer(payload: { rawBase64?: unknown; rawBody?: unknown }): Buffer {
  if (Buffer.isBuffer(payload.rawBody)) return payload.rawBody
  if (typeof payload.rawBody === 'string') return Buffer.from(payload.rawBody, 'utf-8')
  if (typeof payload.rawBase64 === 'string') return Buffer.from(payload.rawBase64, 'base64')
  throw new Error('[internal] Microsoft 365 inbound payload is missing the raw MIME body')
}

function chunkSenders(contactEmails: string[] | undefined): Array<string[] | undefined> {
  const addresses = Array.from(
    new Set((contactEmails ?? []).map((value) => (typeof value === 'string' ? value.trim().toLowerCase() : '')).filter(Boolean)),
  )
  if (addresses.length === 0) return [undefined]
  const chunks: Array<string[] | undefined> = []
  for (let index = 0; index < addresses.length; index += IMPORT_SENDER_CHUNK_SIZE) {
    chunks.push(addresses.slice(index, index + IMPORT_SENDER_CHUNK_SIZE))
  }
  return chunks
}

/**
 * `receivedDateTime` must appear first in `$filter` when the request also
 * `$orderby`s it (Graph requirement). Sender addresses are OR'd into one group.
 */
export function buildImportFilter(since: Date, senders: string[] | undefined, until?: Date): string {
  const clauses = [`receivedDateTime ge ${since.toISOString()}`]
  if (until) clauses.push(`receivedDateTime le ${until.toISOString()}`)
  if (senders && senders.length > 0) {
    const senderClause = senders
      .map((address) => `from/emailAddress/address eq '${escapeODataString(address)}'`)
      .join(' or ')
    clauses.push(`(${senderClause})`)
  }
  return clauses.join(' and ')
}

function decodeImportCursor(value: string | undefined): ImportCursor {
  const decoded = decodeCursor(value)
  if (!decoded || typeof decoded !== 'object') return { chunkIndex: 0, fetched: 0, doneKeys: [] }
  const record = decoded as Record<string, unknown>
  const nonNegativeInt = (raw: unknown): number =>
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0
  return {
    nextLink: typeof record.nextLink === 'string' && record.nextLink.length > 0 ? record.nextLink : undefined,
    chunkIndex: nonNegativeInt(record.chunkIndex),
    fetched: nonNegativeInt(record.fetched),
    since: typeof record.since === 'string' && parseIsoDate(record.since) ? record.since : undefined,
    until: typeof record.until === 'string' && parseIsoDate(record.until) ? record.until : undefined,
    doneKeys: Array.isArray(record.doneKeys)
      ? record.doneKeys.filter((key): key is string => typeof key === 'string' && key.length > 0)
      : [],
  }
}

/**
 * A send failure the hub must not retry: permanent, or a send whose outcome
 * could not be confirmed (a retry could deliver the email twice). The explicit
 * `transient: false` wins over the hub classifier's message heuristics, which
 * would otherwise read "timed out" / "Too Many Requests" in a returned
 * `{ status: 'failed', error }` text as retryable.
 */
class Ms365SendFailure extends Error {
  readonly transient = false
  readonly status: number | undefined

  constructor(message: string, status: number | undefined) {
    super(message)
    this.name = 'Ms365SendFailure'
    this.status = status
  }
}

function permanentSendError(error: unknown, fallback: string): Ms365SendFailure {
  if (error instanceof GraphApiError && error.status === 401) {
    return new Ms365SendFailure(REQUIRES_REAUTH, 401)
  }
  if (error instanceof GraphApiError) {
    // Keep the Graph error code visible to operators (e.g. ErrorSendAsDenied,
    // ErrorMessageSizeExceeded) — it is the actionable part of the failure.
    const withCode = error.code && !error.message.includes(error.code) ? `${error.message} [${error.code}]` : error.message
    return new Ms365SendFailure(withCode, error.status)
  }
  const message = error instanceof Error ? error.message : fallback
  return new Ms365SendFailure(message, undefined)
}

/**
 * Translate a Graph failure into what the hub's classifier expects: a 401 (or
 * an `invalid_grant`-style body) becomes the `requires_reauth` sentinel, a
 * permanent mailbox-access error is marked non-transient with an actionable
 * message, everything else passes through with its `status` / `transient`.
 */
function toHubError(error: unknown): Error {
  if (!(error instanceof GraphApiError)) {
    return error instanceof Error ? error : new Error(String(error))
  }
  if (error.status === 401) {
    return new Error(REQUIRES_REAUTH)
  }
  if (error.status === 403 && error.code && PERMANENT_ACCESS_ERROR_CODES.has(error.code.toLowerCase())) {
    const permanent = new GraphApiError(
      `Microsoft 365 mailbox is not accessible (${error.code}): check that the mailbox is licensed for Exchange Online, that Graph access is enabled, and that the app has Mail.ReadWrite / Mail.Send consent.`,
      error.status,
      error.detail,
      { code: error.code },
    )
    return permanent
  }
  return error
}

function parseUserCredentialsOrThrow(value: unknown): Ms365UserCredentials {
  const parsed = ms365UserCredentialsSchema.safeParse(value)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    throw new Error(`Invalid Microsoft 365 credentials: ${first?.message ?? 'unknown validation error'}`)
  }
  return parsed.data
}

function parseClientCredentialsOrThrow(value: unknown): Ms365ClientCredentials {
  const parsed = ms365ClientCredentialsSchema.safeParse(value)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    throw new Error(`Invalid Microsoft 365 OAuth client credentials: ${first?.message ?? 'unknown validation error'}`)
  }
  return parsed.data
}

/**
 * Resolve the OAuth client config for a refresh from the hub-supplied
 * `RefreshCredentialsInput.oauthClient` (Spec A). The client-app id and secret
 * must come from this trusted slot only — never from the per-user credentials
 * blob (`credentials._client`), the legacy path #6266 removed from Gmail.
 */
function resolveMs365OAuthClient(input: RefreshCredentialsInput): Ms365ClientCredentials {
  const client = input.oauthClient
  if (!client) {
    throw new Error(
      '[internal] Microsoft 365 OAuth client config is required: pass it via RefreshCredentialsInput.oauthClient',
    )
  }
  if (!client.clientId) {
    throw new Error('[internal] Invalid Microsoft 365 OAuth client credentials: Application (client) ID required')
  }
  if (!client.clientSecret) {
    throw new Error('[internal] Invalid Microsoft 365 OAuth client credentials: client secret required')
  }
  return {
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    tenantId: MS365_DEFAULT_TENANT,
    ...(client.scopes !== undefined ? { scopes: client.scopes.join(' ') } : {}),
  }
}

let cachedAdapter: Ms365ChannelAdapter | null = null

export function getMs365ChannelAdapter(): ChannelAdapter {
  if (!cachedAdapter) cachedAdapter = new Ms365ChannelAdapter()
  return cachedAdapter
}
