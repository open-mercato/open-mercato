import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCommunicationChannelsEvent } from '../events'
import { refreshCredentialsIfNeeded } from '../lib/credential-refresh'
import { classifyOutboundError, isReauthError } from '../lib/error-classification'
import {
  buildBodyFooter,
  buildReferencesId,
  getOrCreateThreadToken,
} from '../lib/thread-token'
import { parseReferences, referencesFromMeta, stringOrUndefined, stripBrackets } from '../lib/email-mime'
import { validateOutboundRecipient } from '../lib/outbound-recipient'
import { resolveOutboundReplyExternalId, stripCallerReplyTargeting } from '../lib/outbound-reply-ref'
import {
  OutboundAttachmentDeliveryError,
  loadOutboundAttachments,
  omitOutboundAttachments,
  readStoredOutboundAttachments,
} from '../lib/outbound-attachments'
import { adoptProviderConversationRef, isOutboundConversationRef } from '../lib/outbound-conversation-ref'
import { resolveOutboundRouting } from '../lib/outbound-routing'
import type { ChannelAdapterRegistry } from '../lib/registry'
import { isUniqueViolation } from '../lib/pg-errors'
import { Message } from '../../messages/data/entities'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../../messages/lib/messageSourceEntityTypes'
import {
  CommunicationChannel,
  ExternalMessage,
  MessageChannelLink,
} from '../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const moduleLogger = createLogger('communication_channels').child({ component: 'deliver-outbound-message' })
const MAX_EMAIL_REPLY_REFERENCES = 40

/**
 * Sentinel — `Message.threadId` of an internal-only (no channel link) message
 * has no matching `ChannelThreadMapping`. In that case outbound delivery is a no-op.
 */
const NO_THREAD_MAPPING_RESULT = { status: 'no_channel_link' as const }

const deliverInputSchema = z.object({
  messageId: z.string().uuid(),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
  /**
   * If true, force a credential refresh before sending — used by retry attempts
   * after a 401 from the provider.
   */
  forceCredentialRefresh: z.boolean().optional(),
})

export type DeliverOutboundMessageInput = z.infer<typeof deliverInputSchema>

export type DeliverOutboundMessageResult =
  | { status: 'no_channel_link' }
  | { status: 'already_delivered'; messageId: string; channelLinkId: string }
  | {
      status: 'delivered'
      messageId: string
      channelLinkId: string
      externalMessageId: string
      providerKey: string
    }
  | {
      status: 'failed'
      messageId: string
      channelLinkId: string
      providerKey: string
      error: string
      transient: boolean
      /**
       * True when the failure was a 401 / invalid_grant — the channel was
       * flipped to `requires_reauth`. The worker uses this to attempt one
       * forced credential refresh before giving up.
       */
      requiresReauth: boolean
    }

export const COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID =
  'communication_channels.message.deliver_outbound'

function omitRawMessage(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {}
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== 'rawMessage'))
}

const DELIVERED_LINK_STATUSES = ['queued', 'sent', 'delivered', 'read']

type MarkDelivered = (link: MessageChannelLink, channel: CommunicationChannel, externalRowId: string) => void

function reportStoredCopyMiss(reason: string, attributes: Record<string, string>, err: unknown): void {
  moduleLogger.warn('outbound success could not be recorded on the stored provider copy', { reason, ...attributes, err })
  try {
    getTelemetryRuntime()?.reportError(err, {
      module: 'communication_channels',
      code: 'communication_channels.outbound_success_persist_conflict',
      attributes: { reason, ...attributes },
    })
  } catch (telemetryErr) {
    moduleLogger.warn('could not report an outbound success persist conflict to telemetry', { err: telemetryErr })
  }
}

type StoredCopyOutcome = { outcome: 'recorded'; externalRowId: string } | { outcome: 'already_delivered' }

/**
 * After a successful provider send whose success flush hit a unique violation,
 * look for the `ExternalMessage` row the provider's own copy of this message
 * already occupies under `(channelId, externalMessageId)` and record the
 * delivery against it on a fresh fork (the failed flush poisoned the caller's
 * unit of work). Returns `null` when the violation cannot be attributed to this
 * message — the caller then rethrows the original error unchanged.
 *
 * A link that is already delivered means an overlapping delivery of the same
 * message committed and announced it first (`already_delivered`). Otherwise the
 * row qualifies when it already belongs to this message's own link, or is the
 * provider's copy (an inbound row, ingested while the send was in flight) that no
 * other delivery claimed. An empty provider id, an outbound row of another
 * message, or an inbound row another delivery already claimed means the adapter
 * reused an id, so recording the delivery on it would attach this message to another.
 */
async function recordDeliveryOnStoredProviderCopy(
  em: EntityManager,
  args: {
    channelId: string
    linkId: string
    messageId: string
    providerMessageId: string
    scope: { tenantId: string; organizationId: string | null }
    markDelivered: MarkDelivered
  },
  persistErr: unknown,
): Promise<StoredCopyOutcome | null> {
  const attributes = { messageId: args.messageId, channelId: args.channelId, channelLinkId: args.linkId }
  if (!args.providerMessageId.trim()) {
    reportStoredCopyMiss('empty_provider_message_id', attributes, persistErr)
    return null
  }
  try {
    const fresh = em.fork()
    // No organizationId filter: the unique key is per channel, and a tenant-wide
    // channel may store the provider copy with a different organization than the send.
    const storedCopy = await findOneWithDecryption(
      fresh,
      ExternalMessage,
      { channelId: args.channelId, externalMessageId: args.providerMessageId, tenantId: args.scope.tenantId },
      undefined,
      args.scope,
    )
    if (!storedCopy) {
      reportStoredCopyMiss('no_stored_copy', attributes, persistErr)
      return null
    }
    const freshLink = await findOneWithDecryption(
      fresh,
      MessageChannelLink,
      { id: args.linkId, tenantId: args.scope.tenantId, organizationId: args.scope.organizationId },
      undefined,
      args.scope,
    )
    const freshChannel = await findOneWithDecryption(
      fresh,
      CommunicationChannel,
      { id: args.channelId, tenantId: args.scope.tenantId, deletedAt: null },
      undefined,
      args.scope,
    )
    if (!freshLink || !freshChannel) {
      reportStoredCopyMiss('delivery_rows_missing', attributes, persistErr)
      return null
    }
    if (DELIVERED_LINK_STATUSES.includes(freshLink.deliveryStatus)) return { outcome: 'already_delivered' }
    if (freshLink.externalMessageId !== storedCopy.id) {
      const otherDelivery =
        storedCopy.direction === 'inbound'
          ? await findOneWithDecryption(
              fresh,
              MessageChannelLink,
              {
                externalMessageId: storedCopy.id,
                direction: 'outbound',
                id: { $ne: args.linkId },
                tenantId: args.scope.tenantId,
              },
              undefined,
              args.scope,
            )
          : null
      if (storedCopy.direction !== 'inbound' || otherDelivery) {
        reportStoredCopyMiss('stored_row_of_other_message', attributes, persistErr)
        return null
      }
    }
    args.markDelivered(freshLink, freshChannel, storedCopy.id)
    await fresh.flush()
    moduleLogger.info('provider copy of an outbound message was stored before its delivery, recorded the delivery on it', {
      ...attributes,
      externalMessageRowId: storedCopy.id,
    })
    return { outcome: 'recorded', externalRowId: storedCopy.id }
  } catch (recoveryErr) {
    reportStoredCopyMiss('stored_copy_write_failed', attributes, recoveryErr)
    return null
  }
}

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<Record<string, unknown> | null>
  save?: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<void>
}

type IntegrationLogLike = {
  log?: (entry: Record<string, unknown>) => Promise<void> | void
  warn?: (entry: Record<string, unknown>) => Promise<void> | void
  error?: (entry: Record<string, unknown>) => Promise<void> | void
}

/**
 * Outbound delivery command. Called from the outbound worker.
 *
 * Steps (SPEC-045d §7):
 *   1. Re-fetch the Message by ID. Bail if internal-only (no ChannelThreadMapping).
 *   2. Resolve channel + adapter + credentials.
 *   3. Idempotently upsert a 'pending' MessageChannelLink (unique on `messageId`).
 *      Skip if a 'sent'/'delivered' link already exists.
 *   4. Refresh credentials when OAuth + near expiry (or when caller forces it).
 *   5. Call `adapter.convertOutbound(...)` → channel-native content.
 *   6. Call `adapter.sendMessage(...)`.
 *   7. On success: persist ExternalMessage + flip link to 'sent', emit `.message.sent`.
 *   8. On failure: flip link to 'failed' + classify error, log to integrationLog,
 *      emit `.delivery_failed`. The worker decides whether to retry based on
 *      `result.transient`.
 *
 * Idempotency: the unique constraint on `message_channel_links.message_id`
 * prevents the same Message being sent twice through the channel even if the
 * subscriber fires repeatedly. Combined with the link's lifecycle state
 * (pending → sent | failed), we get safe retries.
 */
const deliverOutboundMessageCommand: CommandHandler<
  DeliverOutboundMessageInput,
  DeliverOutboundMessageResult
> = {
  id: COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID,
  async execute(rawInput, ctx) {
    const input = deliverInputSchema.parse(rawInput) as DeliverOutboundMessageInput
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const dscope = {
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
    }

    // (1) Re-fetch Message by ID — never trust the event payload shape.
    const message = await findOneWithDecryption(
      em,
      Message,
      {
        id: input.messageId,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
        deletedAt: null,
      },
      undefined,
      dscope,
    )
    if (!message) {
      // Message was deleted before we got to deliver. Treat as no-op.
      return NO_THREAD_MAPPING_RESULT
    }
    if (!message.threadId) {
      // Message has no thread → no channel routing.
      return NO_THREAD_MAPPING_RESULT
    }

    let link = await findOneWithDecryption(
      em,
      MessageChannelLink,
      {
        messageId: message.id,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      },
      undefined,
      dscope,
    )

    if (link && DELIVERED_LINK_STATUSES.includes(link.deliveryStatus)) {
      return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
    }

    const routing = await resolveOutboundRouting(em, { message, link, scope: dscope })
    if (!routing) return NO_THREAD_MAPPING_RESULT
    const { mapping, channel } = routing

    if (!channel.isActive) {
      throw new Error(`[internal] Channel ${mapping.channelId} is inactive; refusing to deliver outbound`)
    }

    const adapterRegistry = ctx.container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
    const adapter = adapterRegistry.get(channel.providerKey)
    if (!adapter) {
      throw new Error(
        `[internal] No ChannelAdapter registered for providerKey '${channel.providerKey}'. ` +
          'Check that the provider package is enabled in modules.ts.',
      )
    }

    if (!link) {
      link = em.create(MessageChannelLink, {
        messageId: message.id,
        externalConversationId: mapping.externalConversationId,
        providerKey: channel.providerKey,
        channelType: channel.channelType,
        direction: 'outbound',
        deliveryStatus: 'pending',
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      })
      em.persist(link)
      try {
        await em.flush()
      } catch (flushErr) {
        // Concurrency guard: the link lookup above is not atomic with this
        // insert, so two deliveries of the same message (a replayed
        // `messages.message.sent`, or an overlapping worker retry) can both
        // reach here. The `message_channel_links_message_uq` index rejects the
        // loser with a 23505. Defer to the winning job — re-read its link on a
        // fresh fork and report `already_delivered` — instead of re-invoking the
        // adapter (double send) or letting the raw error dead-letter the job.
        if (isUniqueViolation(flushErr)) {
          const winner = await findOneWithDecryption(
            em.fork(),
            MessageChannelLink,
            {
              messageId: message.id,
              tenantId: input.scope.tenantId,
              organizationId: input.scope.organizationId ?? null,
            },
            undefined,
            dscope,
          )
          if (winner) {
            return {
              status: 'already_delivered',
              messageId: message.id,
              channelLinkId: winner.id,
            }
          }
        }
        throw flushErr
      }
    }

    // (2 cont.) Decrypted credentials via the integrations module (if available).
    let credentialsService: CredentialsServiceLike | null = null
    try {
      credentialsService = ctx.container.resolve(
        'integrationCredentialsService',
      ) as CredentialsServiceLike
    } catch {
      credentialsService = null
    }
    // Per-user credentials scope: pass `channel.userId` so the credentials
    // service returns this user's row, not whoever connected last. See
    // review R2-C1 / N1 (2026-05-26).
    //
    // Key the org on the CHANNEL's own org, not the message's org. Tenant-wide
    // channels store `organization_id = NULL` and their credentials live at
    // `organization_id = tenantId` (see connect-credential-channel.ts), so
    // `channel.organizationId ?? tenantId` matches the write key for both
    // org-scoped and tenant-wide channels. Keying on the message org would
    // resolve `{}` the moment a tenant-wide provider delivers from a message
    // that carries a non-null org.
    const credentialsScope = {
      tenantId: input.scope.tenantId,
      organizationId: channel.organizationId ?? input.scope.tenantId,
      userId: channel.userId ?? null,
    }
    let credentials: Record<string, unknown> = {}
    if (channel.credentialsRef && credentialsService) {
      try {
        credentials =
          (await credentialsService.resolve(`channel_${channel.providerKey}`, credentialsScope)) ?? {}
      } catch {
        credentials = {}
      }
    }

    // (4) Credential refresh if OAuth + near expiry, or forced by retry.
    let integrationLog: IntegrationLogLike | null = null
    try {
      integrationLog = ctx.container.resolve('integrationLogService') as IntegrationLogLike
    } catch {
      integrationLog = null
    }
    const refreshResult = await refreshCredentialsIfNeeded(
      {
        adapter,
        channelId: channel.id,
        credentials,
        scope: credentialsScope,
        force: Boolean(input.forceCredentialRefresh),
      },
      {
        credentialsService,
        logger: (...args) => moduleLogger.warn('credential refresh diagnostic', { details: args }),
      },
    )
    credentials = refreshResult.credentials

    // (4b) Spec B — get-or-create the per-thread crypto token and inject it
    // into the outbound payload BEFORE the adapter converts it. The token
    // travels as both a `References` header (via channelMetadata.references)
    // and a hidden body marker so inbound replies can be threaded back to
    // this conversation even when the recipient's MUA strips RFC 5322
    // headers. Idempotent on retry — same token reused per thread.
    let threadToken: string | null = null
    try {
      const { token } = await getOrCreateThreadToken(em, {
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
        messageThreadId: mapping.messageThreadId,
      })
      threadToken = token
    } catch (tokenErr) {
      // Token creation should never block a send — if it fails, the message
      // still goes out, just without our thread-token attachment point.
      // Threading falls back to the JWZ strategy via Message-Id headers.
      moduleLogger.warn('thread token unavailable, proceeding without it', { err: tokenErr })
    }

    // (4c) Chat-provider reply threading — resolve the provider-native id of the
    // message this one answers so a threading adapter can attach it (Discord's
    // `message_reference`). Email adapters ignore this and keep threading on the
    // `inReplyTo` / `references` headers built above. Best-effort like the thread
    // token: an unresolvable parent sends an unthreaded reply rather than failing
    // a delivery.
    let replyToExternalId: string | null = null
    try {
      replyToExternalId = await resolveOutboundReplyExternalId(em, {
        parentMessageId: message.parentMessageId ?? null,
        externalConversationId: mapping.externalConversationId,
        capabilities: adapter.capabilities,
        scope: {
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
      })
    } catch (replyRefErr) {
      moduleLogger.warn('outbound reply reference unavailable, sending unthreaded', {
        err: replyRefErr,
      })
    }
    if (!replyToExternalId && message.parentMessageId && adapter.capabilities?.threading === true) {
      // The provider threads and the caller asked for a reply, yet nothing
      // resolved — the parent never reached this channel, or it belongs to
      // another conversation. Delivery is unaffected, but say so: an unthreaded
      // reply is otherwise indistinguishable from a non-reply, which is exactly
      // the silent-unreachability shape #5541 was filed about.
      moduleLogger.debug('reply parent has no external id on this channel, sending unthreaded', {
        messageId: message.id,
        parentMessageId: message.parentMessageId,
        conversationId: mapping.externalConversationId,
      })
    }

    // (5) + (6) Convert + send.
    try {
      const outboundPayload = (link.channelPayload as Record<string, unknown> | null) ?? {}
      const outboundHtml = typeof outboundPayload.html === 'string' ? outboundPayload.html : null
      const outboundText = typeof outboundPayload.text === 'string' ? outboundPayload.text : null
      let outboundBody = outboundHtml ?? outboundText ?? message.body ?? ''
      const outboundBodyFormat = outboundHtml
        ? 'html'
        : ((message.bodyFormat as 'text' | 'markdown' | 'html') ?? 'text')

      let baseMetadata = link.channelMetadata ?? {}
      const replyRecipient = message.externalEmail
      if (
        baseMetadata.to == null &&
        channel.channelType === 'email' &&
        message.sourceEntityType === SEND_AS_USER_SOURCE_ENTITY_TYPE &&
        message.sourceEntityId === channel.id &&
        message.parentMessageId &&
        replyRecipient && validateOutboundRecipient(replyRecipient, null).ok
      ) {
        const parentLink = await findOneWithDecryption(
          em,
          MessageChannelLink,
          {
            messageId: message.parentMessageId,
            externalConversationId: mapping.externalConversationId,
            providerKey: channel.providerKey,
            channelType: 'email',
            direction: 'outbound',
            ...dscope,
          },
          undefined,
          dscope,
        )
        if (parentLink) {
          const parentMetadata = parentLink.channelMetadata ?? {}
          const { deliveryStatus } = parentLink
          const parentInFlight = !parentLink.externalMessageId && (deliveryStatus === 'pending' || deliveryStatus === 'queued')
          const parentProviderConversationId = stringOrUndefined(parentMetadata.providerConversationId)
          const awaitingThreadRef = isOutboundConversationRef(mapping.externalThreadRef) &&
            parentProviderConversationId && !isOutboundConversationRef(parentProviderConversationId)
          if (parentInFlight || awaitingThreadRef) {
            throw Object.assign(new Error('[internal] Waiting for the parent email to finish sending'), { transient: true })
          }
          if (deliveryStatus === 'failed' && !parentLink.externalMessageId) {
            throw Object.assign(new Error('[internal] Parent email delivery failed'), { transient: parentMetadata.transient === true })
          }
          const inReplyTo = stripBrackets(stringOrUndefined(parentMetadata.messageId))
          const references = new Set(parseReferences(referencesFromMeta(parentMetadata.references)))
          if (inReplyTo) {
            references.delete(inReplyTo)
            references.add(inReplyTo)
          }
          baseMetadata = {
            ...baseMetadata,
            to: [replyRecipient],
            subject: message.subject,
            inReplyTo,
            references: [...references].slice(-MAX_EMAIL_REPLY_REFERENCES),
          }
        }
      }
      let mergedReferences = referencesFromMeta(baseMetadata.references) ?? []
      // The footer + References-id are the email-threading fallback for a
      // recipient whose client strips RFC 5322 headers — meaningless for a
      // provider-native conversation, where the hub already threads on the
      // provider's own conversation id. Emitting it anyway would hand a
      // real Discord/Slack/etc. user a visible, copyable thread marker they
      // could paste into an unrelated conversation to graft it onto this
      // one (the token/JWZ matcher is likewise gated off inbound for these
      // providers in `ingest-inbound-message.ts`).
      const isProviderNativeChannel = adapter.capabilities.recipientFormat === 'provider-native'
      if (!isProviderNativeChannel && threadToken && !outboundBody.includes(`[OM:${threadToken}]`)) {
        // Append the body footer for the corresponding format. The hidden
        // HTML span is `display:none`; the plain-text trailer is a small
        // bracketed marker on its own line. Both survive most reply clients.
        const footer = buildBodyFooter(threadToken)
        if (outboundBodyFormat === 'html') {
          const closingBody = outboundBody.lastIndexOf('</body>')
          outboundBody =
            closingBody >= 0
              ? `${outboundBody.slice(0, closingBody)}${footer.html}${outboundBody.slice(closingBody)}`
              : `${outboundBody}${footer.html}`
        } else {
          outboundBody = `${outboundBody}${footer.plain}`
        }
        const refId = buildReferencesId(threadToken)
        if (!mergedReferences.includes(refId)) {
          mergedReferences = [...mergedReferences, refId]
        }
      }
      // Attachment bytes are read here, on every attempt, for the channel owner
      // the send-as-user facade authorized; a file that is gone or no longer
      // fits fails the delivery permanently rather than sending without it.
      const storedAttachments = readStoredOutboundAttachments(baseMetadata)
      if (storedAttachments.length && !channel.userId) {
        throw new OutboundAttachmentDeliveryError('attachment_unavailable')
      }
      const attachments = storedAttachments.length
        ? await loadOutboundAttachments({
            container: ctx.container,
            scope: {
              userId: channel.userId as string,
              tenantId: input.scope.tenantId,
              organizationId: input.scope.organizationId ?? null,
            },
            stored: storedAttachments,
            capabilities: adapter.capabilities,
          })
        : undefined
      const converted = await adapter.convertOutbound({
        body: outboundBody,
        bodyFormat: outboundBodyFormat,
        ...(attachments ? { attachments } : {}),
        channelMetadata: {
          thread_id: mapping.externalThreadRef,
          // Reply targeting is hub-resolved only. `send-as-user` merges
          // caller-supplied metadata onto the link, so every reply-targeting key
          // is stripped off the stored metadata here rather than merely
          // out-ranked below: merge order settles the contest only when the hub
          // resolved a parent, and the uncontested case — no `parentMessageId`,
          // or a parent that does not resolve — is exactly the one a caller
          // controls.
          ...stripCallerReplyTargeting(omitOutboundAttachments(baseMetadata)),
          references: mergedReferences,
          ...(threadToken ? { omThreadToken: threadToken } : {}),
          ...(replyToExternalId ? { replyToExternalId } : {}),
        },
      })

      // NOTE — at-least-once delivery (accepted v1 semantics). This provider
      // send is a non-transactional external side effect. The terminal-status
      // short-circuit above and the `message_channel_links_message_uq` index
      // prevent duplicate link records and re-sends after a *completed*
      // delivery, but if the process crashes in the narrow window between this
      // call returning and the success flush below, the link stays `pending`
      // and a worker retry re-invokes the adapter — the recipient may receive a
      // duplicate. This is deliberate: email providers (Gmail/SMTP) expose no
      // idempotent-send key nor a reliable "did message X send?" query, so
      // re-sending is preferred over risking a dropped message.
      const sendResult = await adapter.sendMessage({
        conversationId: mapping.externalThreadRef,
        content: converted.content,
        credentials,
        scope: {
          tenantId: input.scope.tenantId,
          organizationId: channel.organizationId ?? input.scope.tenantId,
        },
        metadata: converted.metadata,
      })

      if (sendResult.status === 'failed') {
        throw new Error(sendResult.error ?? `Adapter '${adapter.providerKey}' reported send failure`)
      }

      // (7) Persist success records.
      //
      // Pre-generate the ExternalMessage PK client-side. The PK uses
      // `defaultRaw: 'gen_random_uuid()'`, so `externalMessage.id` is undefined
      // until after the INSERT returns — writing `link.externalMessageId =
      // externalMessage.id` before the flush would silently persist NULL on the
      // link's FK. Mirrors the inbound ingest path (ingest-inbound-message.ts).
      const externalMessageRowId = randomUUID()
      const providerTimestamp = new Date()
      const externalMessage = em.create(ExternalMessage, {
        id: externalMessageRowId,
        channelId: channel.id,
        conversationId: mapping.externalConversationId,
        externalMessageId: sendResult.externalMessageId,
        direction: 'outbound',
        senderIdentifier: null,
        senderDisplayName: null,
        providerTimestamp,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      })
      em.persist(externalMessage)

      const providerConversationId = stringOrUndefined(sendResult.conversationId)
      const deliveredStatus = sendResult.status === 'sent' ? 'sent' : 'queued'
      const deliveredMetadata: Record<string, unknown> = {
        ...omitRawMessage(converted.metadata),
        externalMessageId: sendResult.externalMessageId,
        // Always persist the RFC2822 Message-ID so inbound reply matching (JWZ
        // strategy in lib/thread-matcher) and sent-folder dedup can resolve this
        // outbound message. Adapters that build the message themselves (Gmail)
        // return it in `converted.metadata.messageId`; IMAP/SMTP lets
        // the transport mint it, surfacing it only as `sendResult.externalMessageId`
        // (the RFC2822 id the recipient replies to) — fall back to that.
        // Store it bracket-stripped to match the inbound convention
        // (`normalizeMimeInbound` strips), so the JWZ matcher and sent-folder dedup —
        // which compare against stripped ids — resolve it. The MIME composer
        // re-applies brackets when this id is later used to build reply headers.
        // A provider that rewrites the header on send (Gmail mints its own
        // Message-ID) reports the id it actually sent in `sendResult.metadata.messageId`;
        // that one wins, because it is the id the provider's copy and every reply carry.
        messageId: stripBrackets(
          stringOrUndefined((sendResult.metadata as Record<string, unknown> | undefined)?.messageId) ??
            stringOrUndefined((converted.metadata as Record<string, unknown> | undefined)?.messageId) ??
            sendResult.externalMessageId,
        ),
        // The provider conversation this message was actually sent under. The
        // shared conversation can be re-keyed to a different provider ref by a
        // concurrent first send (see `adoptProviderConversationRef`), so the
        // message keeps its own association here instead of relying on the
        // conversation's ref.
        ...(providerConversationId ? { providerConversationId } : {}),
      }
      const markDelivered: MarkDelivered = (targetLink, targetChannel, externalRowId) => {
        // A successful send proves the credentials are valid — clear any prior
        // `requires_reauth` / `error` state so a recovered channel doesn't keep
        // showing a stale reconnect banner (e.g. after a forced-refresh retry).
        if (targetChannel.status === 'requires_reauth' || targetChannel.status === 'error') {
          targetChannel.status = 'connected'
        }
        targetLink.deliveryStatus = deliveredStatus
        targetLink.externalMessageId = externalRowId
        targetLink.channelMetadata = {
          ...((targetLink.channelMetadata as Record<string, unknown> | undefined) ?? {}),
          ...deliveredMetadata,
        }
      }
      markDelivered(link, channel, externalMessageRowId)

      let deliveredExternalRowId: string = externalMessageRowId
      try {
        await em.flush()
      } catch (persistErr) {
        // The provider already accepted the message, so a rethrow here sends it
        // again on the worker's retry. A unique violation on
        // `external_messages_channel_external_uq` means the provider's own copy
        // of this message was stored first (an adapter whose inbound feed
        // returns the messages it sent, ingested before this flush). Record the
        // delivery against that stored row instead of re-sending.
        const storedCopy = isUniqueViolation(persistErr)
          ? await recordDeliveryOnStoredProviderCopy(em, {
              channelId: channel.id,
              linkId: link.id,
              messageId: message.id,
              providerMessageId: sendResult.externalMessageId,
              scope: dscope,
              markDelivered,
            }, persistErr)
          : null
        if (!storedCopy) throw persistErr
        if (storedCopy.outcome === 'already_delivered') {
          return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
        }
        deliveredExternalRowId = storedCopy.externalRowId
      }

      // A first send through `sendAsUser` sits in an `outbound:<thread>` placeholder
      // conversation. Adopt the provider's own conversation id so the provider's copy
      // of this message and the replies to it land in this conversation instead of
      // opening a second one. Best-effort and after the success flush: the message is
      // already sent, so a failure here must never turn into a retry (double send).
      try {
        const adoption = await adoptProviderConversationRef(em, {
          mapping,
          channelId: channel.id,
          providerConversationRef: sendResult.conversationId,
          scope: dscope,
        })
        if (adoption === 'conflict') {
          moduleLogger.info('provider conversation id already belongs to another conversation, keeping the outbound placeholder', {
            messageId: message.id,
            channelId: channel.id,
            conversationId: mapping.externalConversationId,
            providerConversationId,
          })
        }
      } catch (adoptErr) {
        moduleLogger.warn('could not adopt the provider conversation id, keeping the outbound placeholder', {
          messageId: message.id,
          conversationId: mapping.externalConversationId,
          err: adoptErr,
        })
        try {
          getTelemetryRuntime()?.reportError(adoptErr, {
            module: 'communication_channels',
            code: 'communication_channels.provider_conversation_adoption_failed',
            attributes: { messageId: message.id, channelId: channel.id },
          })
        } catch (telemetryErr) {
          moduleLogger.warn('could not report a conversation adoption failure to telemetry', { err: telemetryErr })
        }
      }

      await emitCommunicationChannelsEvent(
        'communication_channels.message.sent',
        {
          messageId: message.id,
          externalMessageId: deliveredExternalRowId,
          channelLinkId: link.id,
          conversationId: mapping.externalConversationId,
          channelId: channel.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          direction: 'outbound',
          // #6095: same contract as the inbound path — the send time travels on
          // the event so consumers (the customers timeline) date their rows
          // from it instead of reading the ExternalMessage row across the
          // module boundary. ISO string because this event is persistent.
          providerTimestamp: providerTimestamp.toISOString(),
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { persistent: true },
      )

      return {
        status: 'delivered',
        messageId: message.id,
        channelLinkId: link.id,
        externalMessageId: deliveredExternalRowId,
        providerKey: channel.providerKey,
      }
    } catch (sendErr) {
      // (8) Failure path — classify, persist, emit, return.
      const classification = classifyOutboundError(sendErr)
      const requiresReauth = isReauthError(classification)
      link.deliveryStatus = 'failed'
      link.channelMetadata = {
        ...((link.channelMetadata as Record<string, unknown> | undefined) ?? {}),
        lastError: classification.message,
        lastErrorAt: new Date().toISOString(),
        transient: classification.transient,
        requiresReauth,
      }
      // A 401 / invalid_grant means the stored credentials are dead and no
      // retry will help — flip the channel to `requires_reauth` (mirrors the
      // inbound poll path) so the operator gets a reconnect signal instead of
      // silently-failing sends. A later successful send self-heals back to
      // `connected` (see the success path above).
      if (requiresReauth) {
        channel.status = 'requires_reauth'
      }
      await em.flush()

      try {
        await integrationLog?.error?.({
          integrationId: `channel_${channel.providerKey}`,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
          channelId: channel.id,
          messageId: message.id,
          status: classification.status ?? null,
          transient: classification.transient,
          message: classification.message,
        })
      } catch {
        // best-effort logging
      }

      if (requiresReauth) {
        await emitCommunicationChannelsEvent(
          'communication_channels.channel.requires_reauth',
          {
            channelId: channel.id,
            providerKey: channel.providerKey,
            channelType: channel.channelType,
            reason: classification.message,
            tenantId: input.scope.tenantId,
            organizationId: input.scope.organizationId ?? null,
          },
          { persistent: true },
        )
      }

      await emitCommunicationChannelsEvent(
        'communication_channels.message.delivery_failed',
        {
          messageId: message.id,
          channelLinkId: link.id,
          conversationId: mapping.externalConversationId,
          channelId: channel.id,
          providerKey: channel.providerKey,
          channelType: channel.channelType,
          transient: classification.transient,
          error: classification.message,
          status: classification.status ?? null,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { persistent: true },
      )

      return {
        status: 'failed',
        messageId: message.id,
        channelLinkId: link.id,
        providerKey: channel.providerKey,
        error: classification.message,
        transient: classification.transient,
        requiresReauth,
      }
    }
  },
}

registerCommand(deliverOutboundMessageCommand)

export default deliverOutboundMessageCommand
