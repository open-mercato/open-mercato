import type {
  ChannelAdapter,
  ChannelNativeContent,
  ContactHint,
  ConvertOutboundInput,
  DeleteChannelMessageInput,
  EditChannelMessageInput,
  FetchHistoryInput,
  GetMessageStatusInput,
  HistoryPage,
  InboundMessage,
  InboundReactionEvent,
  MessageStatus,
  NormalizedInboundMessage,
  RemoveReactionInput,
  ResolveContactInput,
  SendMessageInput,
  SendMessageResult,
  SendReactionInput,
  ValidateCredentialsInput,
  ValidateCredentialsResult,
  VerifyWebhookInput,
} from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { discordCapabilities } from './capabilities'
import {
  DISCORD_CHANNEL_TYPE,
  DISCORD_PROVIDER_KEY,
  discordChannelExternalIdentifier,
} from './channel-identity'
import { parseDiscordCredentialsOrThrow, discordCredentialsSchema } from './credentials'
import {
  DiscordApiError,
  getDiscordRestClient,
  type DiscordMessageObject,
} from './discord-rest'
import { convertOutboundForDiscord } from './convert-outbound'
import {
  DISCORD_CONVERSATION_PREFIX,
  normalizeInboundDiscordMessage,
} from './normalize-inbound'
import {
  parseInteractionBody,
  verifyDiscordSignature,
} from './interactions-verify'

/**
 * Discord `ChannelAdapter` (SPEC 2026-06-19).
 *
 * Transport split:
 *   - Outbound: Discord REST API (`sendMessage`, edit/delete/reactions).
 *   - Inbound messages: a provider-owned **Gateway worker** pushes
 *     `MESSAGE_CREATE` events into the hub's ingest command — NOT this
 *     `verifyWebhook` hook (Discord does not POST normal messages to a webhook).
 *   - Slash commands / buttons: a signed **Interactions** endpoint
 *     (`api/interactions` → `/api/channel_discord/interactions`) with Ed25519 verification.
 *
 * `verifyWebhook` security contract (fail-closed): the shared
 * `api/post/webhook/[provider]` route treats a non-throwing return as "verified".
 * For a Discord interaction body we verify the Ed25519 signature and THROW on any
 * failure; for a non-interaction body (a normal message never arrives here) we
 * return `eventType: 'other'` so the generic route acks without tenant-scoped
 * work. Live PING→PONG handshakes are served by the dedicated interactions route,
 * which can answer synchronously (the generic route only 202-acks).
 */
class DiscordChannelAdapter implements ChannelAdapter {
  readonly providerKey = DISCORD_PROVIDER_KEY
  readonly channelType = DISCORD_CHANNEL_TYPE
  readonly capabilities = discordCapabilities

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const credentials = parseDiscordCredentialsOrThrow(input.credentials)

    let native: ChannelNativeContent
    try {
      native = await convertOutboundForDiscord({
        body: input.content.text ?? input.content.html ?? '',
        bodyFormat: input.content.bodyFormat ?? (input.content.html ? 'html' : 'text'),
        attachments: input.content.attachments,
        channelMetadata: input.metadata,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Outbound conversion failed'
      return { externalMessageId: '', status: 'failed', error: message }
    }

    const targetChannelId = resolveTargetChannelId(input, credentials.defaultChannelId)
    if (!targetChannelId) {
      // Operator-facing, not `[internal]`: since #4976 made the hub's test-send
      // recipient optional, this is the response an operator gets for the first
      // thing they are told to try — a smoke test on a connection whose
      // `Default channel ID` was left blank. It surfaces verbatim as
      // `providerError`, so it names the two ways out rather than the internals.
      return {
        externalMessageId: '',
        status: 'failed',
        error: 'No Discord channel to post to — set "Default channel ID" on the connection, or pass a channel id as the recipient.',
      }
    }

    const meta = (native.metadata ?? {}) as Record<string, unknown>
    const deliveryId = input.metadata?.deliveryId
    const nonce = typeof deliveryId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(deliveryId)
      ? Buffer.from(deliveryId.replaceAll('-', ''), 'hex').toString('base64url')
      : undefined
    try {
      const message = await getDiscordRestClient().createMessage(
        { botToken: credentials.botToken },
        {
          channelId: targetChannelId,
          ...(nonce ? { nonce } : {}),
          content: native.content.text ?? '',
          messageReferenceId: typeof meta.messageReferenceId === 'string' ? meta.messageReferenceId : undefined,
          allowedMentions: (meta.allowedMentions as Record<string, unknown> | undefined) ?? { parse: [] },
        },
      )
      if (!message?.id) throw new DiscordApiError('delivery_outcome_unknown', 599, 'delivery_outcome_unknown')
      return {
        externalMessageId: message.id,
        conversationId: `${DISCORD_CONVERSATION_PREFIX}${message.channel_id}`,
        status: 'sent',
        metadata: { discordChannelId: message.channel_id, discordMessageId: message.id },
      }
    } catch (error) {
      if (error instanceof DiscordApiError && error.status === 401) {
        // Protocol sentinel the hub keys on (error-classification.isReauthError).
        return { externalMessageId: '', status: 'failed', error: 'requires_reauth' }
      }
      if (!(error instanceof DiscordApiError) || error.status === 408 || error.status >= 500) {
        return {
          externalMessageId: '',
          status: 'failed',
          error: 'delivery_outcome_unknown',
          transient: false,
          metadata: { deliveryOutcome: 'unknown', nonce },
        }
      }
      return { externalMessageId: '', status: 'failed', error: error.message, transient: error.status === 429 }
    }
  }

  async verifyWebhook(input: VerifyWebhookInput): Promise<InboundMessage> {
    const rawBody = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf-8')
    const interaction = parseInteractionBody(rawBody)
    if (!interaction) {
      // Not an interaction payload — Discord messages arrive via the gateway
      // worker, so ack (202) without tenant-scoped work.
      return { raw: {}, eventType: 'other', metadata: { reason: 'discord-uses-gateway-for-messages' } }
    }

    const parsed = discordCredentialsSchema.safeParse(input.credentials)
    const publicKeyHex = parsed.success ? parsed.data.publicKey : ''
    const headers = normalizeHeaders(input.headers)
    const ok = verifyDiscordSignature({
      publicKeyHex,
      signatureHex: headers['x-signature-ed25519'],
      timestamp: headers['x-signature-timestamp'],
      rawBody,
    })
    if (!ok) {
      // FAIL-CLOSED: throwing makes the shared route reject (401) and pins nothing.
      throw new Error('[internal] Discord interaction signature verification failed')
    }
    // Verified interaction. The generic hub route cannot answer the synchronous
    // PING→PONG handshake, so real interactions are served by the dedicated
    // `api/interactions` → `/api/channel_discord/interactions` route; here we only prove the
    // signature and ack.
    return { raw: { discordInteraction: interaction }, eventType: 'other', metadata: { interactionType: interaction.type } }
  }

  async getStatus(_input: GetMessageStatusInput): Promise<MessageStatus> {
    // Discord exposes no per-message delivery-status API; best-effort placeholder.
    return { status: 'sent' }
  }

  async convertOutbound(input: ConvertOutboundInput): Promise<ChannelNativeContent> {
    return convertOutboundForDiscord(input)
  }

  async normalizeInbound(raw: InboundMessage): Promise<NormalizedInboundMessage> {
    const message = pickDiscordMessage(raw)
    return normalizeInboundDiscordMessage(message)
  }

  async normalizeInboundReaction(raw: InboundMessage): Promise<InboundReactionEvent> {
    const payload = (raw.raw?.discordReaction ?? raw.raw) as {
      message_id?: string
      channel_id?: string
      emoji?: { name?: string; id?: string | null }
      user_id?: string
      member?: { user?: { username?: string; global_name?: string | null } }
      action?: 'added' | 'removed'
    }
    const emojiName = payload.emoji?.name ?? ''
    const emoji = payload.emoji?.id ? `${emojiName}:${payload.emoji.id}` : emojiName
    return {
      externalMessageId: payload.message_id ?? '',
      externalConversationId: payload.channel_id
        ? `${DISCORD_CONVERSATION_PREFIX}${payload.channel_id}`
        : undefined,
      emoji,
      userIdentifier: payload.user_id ?? 'unknown',
      userDisplayName: payload.member?.user?.global_name ?? payload.member?.user?.username,
      action: payload.action === 'removed' ? 'removed' : 'added',
      raw: payload as Record<string, unknown>,
    }
  }

  async sendReaction(input: SendReactionInput): Promise<void> {
    const credentials = parseDiscordCredentialsOrThrow(input.credentials)
    const channelId = stripConversationPrefix(input.conversationId) ?? credentials.defaultChannelId
    if (!channelId) throw new Error('[internal] Discord sendReaction requires a channel id')
    await getDiscordRestClient().addReaction(
      { botToken: credentials.botToken },
      channelId,
      input.externalMessageId,
      input.emoji,
    )
  }

  async removeReaction(input: RemoveReactionInput): Promise<void> {
    const credentials = parseDiscordCredentialsOrThrow(input.credentials)
    const channelId = stripConversationPrefix(input.conversationId) ?? credentials.defaultChannelId
    if (!channelId) throw new Error('[internal] Discord removeReaction requires a channel id')
    await getDiscordRestClient().removeReaction(
      { botToken: credentials.botToken },
      channelId,
      input.externalMessageId,
      input.emoji,
    )
  }

  async editMessage(input: EditChannelMessageInput): Promise<void> {
    const credentials = parseDiscordCredentialsOrThrow(input.credentials)
    const channelId = stripConversationPrefix(input.conversationId) ?? credentials.defaultChannelId
    if (!channelId) throw new Error('[internal] Discord editMessage requires a channel id')
    const content = input.newContent.text ?? input.newContent.html ?? ''
    await getDiscordRestClient().editMessage(
      { botToken: credentials.botToken },
      channelId,
      input.externalMessageId,
      content,
    )
  }

  async deleteMessage(input: DeleteChannelMessageInput): Promise<void> {
    const credentials = parseDiscordCredentialsOrThrow(input.credentials)
    const channelId = stripConversationPrefix(input.conversationId) ?? credentials.defaultChannelId
    if (!channelId) throw new Error('[internal] Discord deleteMessage requires a channel id')
    await getDiscordRestClient().deleteMessage(
      { botToken: credentials.botToken },
      channelId,
      input.externalMessageId,
    )
  }

  async fetchHistory(input: FetchHistoryInput): Promise<HistoryPage> {
    const credentials = parseDiscordCredentialsOrThrow(input.credentials)
    const channelId = stripConversationPrefix(input.conversationId) ?? credentials.defaultChannelId
    if (!channelId) {
      return { messages: [], hasMore: false }
    }
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100)
    const raw = await getDiscordRestClient().listMessages(
      { botToken: credentials.botToken },
      channelId,
      { before: input.cursor, limit },
    )
    // Discord returns newest-first; keep that order but expose the oldest id as
    // the next `before` cursor for backward pagination.
    const messages = raw.map((message) => normalizeInboundDiscordMessage(message))
    const oldest = raw.length > 0 ? raw[raw.length - 1].id : undefined
    return {
      messages,
      nextCursor: raw.length >= limit ? oldest : undefined,
      hasMore: raw.length >= limit,
    }
  }

  async resolveContact(input: ResolveContactInput): Promise<ContactHint | null> {
    const userId = input.senderIdentifier
    if (!userId || userId === 'unknown') return null
    const displayName =
      input.senderDisplayName ||
      (typeof input.channelMetadata?.discordAuthorUsername === 'string'
        ? (input.channelMetadata.discordAuthorUsername as string)
        : undefined)
    return {
      displayName,
      externalProfileUrl: `https://discord.com/users/${encodeURIComponent(userId)}`,
    }
  }

  async validateCredentials(input: ValidateCredentialsInput): Promise<ValidateCredentialsResult> {
    const parsed = discordCredentialsSchema.safeParse(input.credentials)
    if (!parsed.success) {
      const errors: Record<string, string> = {}
      for (const issue of parsed.error.issues) {
        const path = issue.path[0]
        if (typeof path !== 'string') continue
        if (!errors[path]) errors[path] = issue.message
      }
      return { ok: false, errors }
    }
    const { t } = await resolveTranslations()
    try {
      const application = await getDiscordRestClient().getCurrentApplication?.({ botToken: parsed.data.botToken })
      if (!application || typeof application.id !== 'string' || typeof application.verify_key !== 'string'
        || !/^[0-9a-fA-F]{64}$/.test(application.verify_key)) {
        return { ok: false, errors: { botToken: t('channel_discord.credentials.errors.unavailable') } }
      }
      if (application.id !== parsed.data.applicationId) {
        return { ok: false, errors: { applicationId: t('channel_discord.credentials.errors.applicationMismatch') } }
      }
      if (application.verify_key.toLowerCase() !== parsed.data.publicKey.toLowerCase()) {
        return { ok: false, errors: { publicKey: t('channel_discord.credentials.errors.publicKeyMismatch') } }
      }
      return { ok: true, externalIdentifier: discordChannelExternalIdentifier(parsed.data.applicationId) }
    } catch (error) {
      const status = error instanceof DiscordApiError ? error.status : 0
      return {
        ok: false,
        errors: {
          botToken:
            status === 401
              ? t('channel_discord.credentials.errors.invalidToken')
              : t('channel_discord.credentials.errors.unavailable'),
        },
      }
    }
  }
}

function normalizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    out[key.toLowerCase()] = Array.isArray(value) ? (value[0] ?? '') : value
  }
  return out
}

function stripConversationPrefix(conversationId: string | undefined): string | undefined {
  if (!conversationId) return undefined
  return conversationId.startsWith(DISCORD_CONVERSATION_PREFIX)
    ? conversationId.slice(DISCORD_CONVERSATION_PREFIX.length)
    : conversationId
}

/**
 * Where an outbound message is actually posted, in priority order.
 *
 * `metadata.to` is in this list because of what QA found on #4391: the hub's
 * `test-send` route puts the operator's recipient in `metadata.to`, nothing
 * here read it, and every send therefore went to `defaultChannelId` while the
 * endpoint answered `200 sent`. Validating a recipient and then discarding it
 * is worse than rejecting it — an operator test-sending to one channel got a
 * success for a message that landed in another.
 *
 * `conversationId` deliberately outranks `metadata.to`: on a reply the thread
 * mapping is authoritative, and a stray `to` must never redirect a reply out of
 * its own conversation. `metadata.to` only decides when there is no
 * conversation to belong to, which is exactly the test-send case.
 *
 * With `capabilities.recipientFormat: 'provider-native'` the hub has already
 * applied its transport-safety checks to this value, but it stays untrusted
 * input: it reaches `/channels/{id}/messages` and a wrong-but-well-formed id
 * simply fails at Discord, which is the honest outcome.
 */
function resolveTargetChannelId(input: SendMessageInput, defaultChannelId: string | undefined): string | undefined {
  const fromMeta = input.metadata?.discordChannelId
  if (typeof fromMeta === 'string' && fromMeta.length > 0) return fromMeta
  const fromConversation = stripConversationPrefix(input.conversationId)
  if (fromConversation && fromConversation.length > 0) return fromConversation
  const fromRecipient = input.metadata?.to
  if (typeof fromRecipient === 'string' && fromRecipient.length > 0) return fromRecipient
  return defaultChannelId
}

function pickDiscordMessage(raw: InboundMessage): DiscordMessageObject {
  const candidate = (raw.raw?.discordMessage ?? raw.raw) as DiscordMessageObject | undefined
  if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string') {
    throw new Error('[internal] Discord normalizeInbound requires `raw.discordMessage` to be a Discord message object')
  }
  return candidate
}

let cachedAdapter: DiscordChannelAdapter | null = null

export function getDiscordChannelAdapter(): DiscordChannelAdapter {
  if (!cachedAdapter) cachedAdapter = new DiscordChannelAdapter()
  return cachedAdapter
}

export { DiscordChannelAdapter }
