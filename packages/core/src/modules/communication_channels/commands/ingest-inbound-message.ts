import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus, CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ComposeTransactionGuard } from '@open-mercato/shared/modules/messages/compose-payload'
import { htmlToPlainText } from '@open-mercato/shared/lib/html/htmlToPlainText'
import { emitCommunicationChannelsEvent } from '../events'
import type { ContactHint } from '../lib/adapter'
import { resolveContact } from '../lib/contact-resolver'
import type { ChannelAdapterRegistry } from '../lib/registry'
import { matchThread, normalizeSubject, type ThreadMatch } from '../lib/thread-matcher'
import {
  buildOutboundConversationRef,
  isOutboundConversationRef,
  adoptProviderConversationRef,
} from '../lib/outbound-conversation-ref'
import {
  stripBrackets,
  truncateInboundEmailHtml,
} from '../lib/email-mime'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
} from '../data/entities'
import { normalizedInboundMessageSchema } from '../data/validators'
import { buildInboundIdempotencyKey } from '../lib/inbound-message-origin'
import { buildInboundExtraParticipants, sameInboundRecipients } from '../lib/inbound-participants'
import { classifyOutboundError } from '../lib/error-classification'
import { resolveCommunicationChannelsSystemUserId } from '../lib/system-user'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { InboundSourcesChangedError, assertInboundSourcesVersion } from '../lib/inbound-sources-fence'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('communication_channels').child({ component: 'ingest-inbound-message' })

const ingestInputSchema = z.object({
  channelId: z.string().uuid(),
  providerKey: z.string().min(1),
  channelType: z.string().min(1),
  scope: z.object({
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid().nullable(),
  }),
  message: normalizedInboundMessageSchema,
  /**
   * Setting version (`inbound_sources_updated_at` in ms, `null` when never
   * set) the calling run started from. When present, every write transaction
   * that precedes the message write checks it under a lock and the ingest
   * fails with `InboundSourcesChangedError` instead of writing (spec D7).
   */
  expectedInboundSourcesVersion: z.number().int().nullable().optional(),
})

export type IngestInboundMessageInput = z.infer<typeof ingestInputSchema>

/**
 * Outcome of `communication_channels.message.ingest_inbound`. `status` is the
 * discriminator; every other field is optional.
 *
 * `status: 'duplicate'` normally means this channel already holds the message
 * (a poll re-reading a page, a poll racing a push or a history import, a
 * webhook redelivery, or the user's own sent message coming back). A
 * `duplicate` adds no hub link and emits no event. On a final-flush
 * `duplicate` the platform message was already composed (idempotent on the
 * inbound key). A unique violation that no stored row explains, including a
 * thread mapping held by another organization, is also returned as
 * `duplicate` and reported as
 * `communication_channels.ingest_unexplained_unique_violation`.
 */
export type IngestInboundMessageResult = {
  status: 'created' | 'duplicate' | 'skipped'
  /**
   * Platform `messages` row id. On `duplicate` (since #11164): the message of
   * the stored hub link, or of the matched outbound link for a sent copy.
   * Absent on a `duplicate` when the stored rows belong to another
   * organization, when the stored message has no link, or when no stored row
   * explains the violation.
   */
  messageId?: string
  /**
   * Kept as before for compatibility, so its meaning depends on the branch:
   * the `ExternalConversation` row id on `created` and on a pre-check
   * `duplicate`; on a final-flush `duplicate`, the row id of this attempt's
   * conversation, which can differ from the stored message's; the provider
   * conversation id from the input on a sent-copy `duplicate`. On
   * `duplicate`, read `conversationId` for the stored message's row id.
   */
  externalConversationId?: string
  /**
   * Kept as before for compatibility, so its meaning depends on the branch:
   * the `ExternalMessage` row id on `created` and on a pre-check `duplicate`;
   * the provider message id from the input on a sent-copy `duplicate` and on
   * a final-flush `duplicate`.
   */
  externalMessageId?: string
  /** `MessageChannelLink` row id. On `duplicate` (since #11164): the stored link, or the matched outbound link for a sent copy; absent in the same cases as `messageId`. */
  channelLinkId?: string
  /** `ChannelThreadMapping` row id. Only on `created`; absent on `duplicate`. */
  threadMappingId?: string
  /** CRM person matched to the sender. Only on `created`; absent on `duplicate`. */
  contactPersonId?: string | null
  /**
   * Only on `duplicate` (since #11164): the `ExternalConversation` row id of
   * the stored message, with the same name and meaning as in the
   * `communication_channels.message.received` payload. Absent when no stored
   * row in this organization matched. On `created`, read
   * `externalConversationId`, which holds the same row id there.
   */
  conversationId?: string
  /**
   * Only on `duplicate`: the direction of the stored hub row. `'outbound'` for
   * the user's own sent copy, `'inbound'` for a re-delivered inbound message.
   * Absent when no stored row in this organization matched.
   */
  existingDirection?: 'inbound' | 'outbound'
}

const THREAD_MAPPING_CONVERSATION_UNIQUE = 'channel_thread_mappings_ext_conv_uq'
const EXTERNAL_CONVERSATION_UNIQUE = 'external_conversations_channel_external_uq'

export const COMMUNICATION_CHANNELS_INGEST_INBOUND_COMMAND_ID = 'communication_channels.message.ingest_inbound'
export const COMMUNICATION_CHANNELS_HISTORY_IMPORT_ORIGIN = 'communication_channels.import_history'

type InboundEmailContactLookup = (
  email: string,
  scope: IngestInboundMessageInput['scope'],
) => Promise<string | undefined>

/**
 * Idempotently ingest a normalized inbound channel message.
 *
 * Steps (per SPEC-045d §6):
 *   1. Dedup by `(channel_id, external_message_id)` — if a MessageChannelLink already
 *      exists for that pair, return `{ status: 'duplicate' }` without side effects.
 *   2. Find an existing thread and resolve the sender. Ordinary inbound email
 *      without either a thread or a scoped CRM person is consumed without writes.
 *   3. Upsert the provider conversation and compose the platform `Message`.
 *   4. Create `ExternalMessage` + `MessageChannelLink` and update the thread mapping.
 *   5. Emit `communication_channels.message.received` (and `.conversation.created` / `.contact.resolved` when applicable).
 *
 * The two-transaction model (compose-message-then-record-link) is acceptable for v1;
 * the link's unique-on-message-id constraint is the safety net against orphans. See
 * the pre-implementation analysis for a discussion of single-transaction alternatives.
 */
const ingestInboundMessageCommand: CommandHandler<IngestInboundMessageInput, IngestInboundMessageResult> = {
  id: COMMUNICATION_CHANNELS_INGEST_INBOUND_COMMAND_ID,
  buildLog({ result }) {
    return result.status === 'skipped' ? { skipLog: true } : null
  },
  async execute(rawInput, ctx) {
    const input = ingestInputSchema.parse(rawInput) as IngestInboundMessageInput

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const adapterRegistry = ctx.container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
    const dscope = {
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
    }
    const expectedInboundSourcesVersion = input.expectedInboundSourcesVersion
    const writeGuard =
      expectedInboundSourcesVersion === undefined
        ? null
        : (transaction: EntityManager) =>
            assertInboundSourcesVersion(
              transaction,
              { id: input.channelId, tenantId: input.scope.tenantId },
              expectedInboundSourcesVersion,
            )
    // Writes that precede the message write run the version check in their own
    // transaction; without an expected version they flush exactly as before.
    // Nothing pending means nothing to guard: a retry whose conversation is
    // already in place reaches compose, whose own check (or its idempotent
    // replay of a message accepted before a change) decides.
    const flushGuarded = async () => {
      if (!writeGuard) {
        await em.flush()
        return
      }
      const unitOfWork = em.getUnitOfWork()
      unitOfWork.computeChangeSets()
      const nothingPending =
        unitOfWork.getChangeSets().length === 0 &&
        unitOfWork.getCollectionUpdates().length === 0 &&
        unitOfWork.getExtraUpdates().size === 0
      if (nothingPending) return
      await em.begin()
      try {
        await writeGuard(em)
        await em.flush()
        await em.commit()
      } catch (error) {
        try {
          await em.rollback()
        } catch (rollbackError) {
          logger.warn('could not roll back a guarded ingest write', { err: rollbackError })
        }
        throw error
      }
    }

    // (1) Dedup: short-circuit if we've already processed this provider message.
    // The unique constraint is on `messageId`, not (channel, externalMessageId).
    // We must dedup by joining against ExternalMessage which IS uniquely indexed by
    // (channel_id, external_message_id). Hub-side dedup is the authoritative gate.
    const existingExternal = await findOneWithDecryption(
      em,
      ExternalMessage,
      {
        channelId: input.channelId,
        externalMessageId: input.message.externalMessageId,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      },
      undefined,
      dscope,
    )
    if (existingExternal) {
      return describeStoredDuplicate(em, input, existingExternal, {
        externalConversationId: existingExternal.conversationId,
        externalMessageId: existingExternal.id,
      })
    }

    const legacyId = extractStringFromMeta(input.message.channelMetadata, 'legacyExternalMessageId')
    if (legacyId) {
      const duplicate = await findLegacyInboundCopy(em, input, legacyId)
      if (duplicate) return duplicate
    }

    // (1b) Spec B § Sent-folder dedup.
    //
    // When an outbound message lands in the user's IMAP Sent folder (or
    // when Gmail's "send and archive" deposits it in All Mail), the next
    // poll will re-fetch it from INBOX as if it were inbound. Skip it
    // here using the RFC 5322 `Message-ID` header — we recorded it on the
    // outbound `MessageChannelLink.channelMetadata.messageId` at send time.
    //
    // We dedup ONLY on outbound links (direction='outbound') for the same
    // channel — that way an inbound copy of someone ELSE's email that
    // happens to share a Message-ID is still ingested normally.
    const incomingMeta = (input.message.channelMetadata as Record<string, unknown> | undefined) ?? {}
    const incomingMessageId = extractStringFromMeta(incomingMeta, 'messageId')
    const incomingProviderMessageId = extractStringFromMeta(incomingMeta, 'providerMessageId')
    if (incomingMessageId || incomingProviderMessageId) {
      // MikroORM v7 dropped the Knex builder in favour of Kysely/raw SQL.
      // Match on RFC 5322 Message-ID OR the provider-issued message id (so a
      // Gmail SENT copy is still recognized when the post-send Message-ID
      // read-back failed or timed out).
      const matchClauses: string[] = []
      const matchParams: Array<string | null> = []
      if (incomingMessageId) {
        matchClauses.push(`link.channel_metadata->>'messageId' = ?`)
        matchParams.push(incomingMessageId)
      }
      if (incomingProviderMessageId) {
        matchClauses.push(`link.channel_metadata->>'providerMessageId' = ?`)
        matchParams.push(incomingProviderMessageId)
      }
      try {
        const sentFolderHit = await em.getConnection().execute<
          Array<{ id: string; message_id: string; external_conversation_id: string }>
        >(
          `SELECT link.id, link.message_id, link.external_conversation_id FROM message_channel_links AS link
             INNER JOIN external_conversations AS conv
               ON conv.id = link.external_conversation_id
            WHERE link.tenant_id = ?
              AND ((?::uuid IS NULL AND link.organization_id IS NULL) OR link.organization_id = ?::uuid)
              AND conv.tenant_id = ?
              AND ((?::uuid IS NULL AND conv.organization_id IS NULL) OR conv.organization_id = ?::uuid)
              AND conv.channel_id = ?
              AND link.direction = 'outbound'
              AND (${matchClauses.join(' OR ')})
            LIMIT 1`,
          [
            input.scope.tenantId,
            input.scope.organizationId ?? null,
            input.scope.organizationId ?? null,
            input.scope.tenantId,
            input.scope.organizationId ?? null,
            input.scope.organizationId ?? null,
            input.channelId,
            ...matchParams,
          ],
        )
        if (Array.isArray(sentFolderHit) && sentFolderHit.length > 0) {
          const outboundLink = sentFolderHit[0]
          return {
            status: 'duplicate',
            externalConversationId: input.message.externalConversationId,
            externalMessageId: input.message.externalMessageId,
            ...(outboundLink.message_id ? { messageId: outboundLink.message_id } : {}),
            ...(outboundLink.id ? { channelLinkId: outboundLink.id } : {}),
            ...(outboundLink.external_conversation_id
              ? { conversationId: outboundLink.external_conversation_id }
              : {}),
            existingDirection: 'outbound',
          }
        }
      } catch (dedupErr) {
        // Sent-folder dedup is best-effort — a failure here must not abort
        // ingest (better a possible duplicate than a lost inbound message).
        logger.warn('sent-folder dedup query failed, continuing', { err: dedupErr })
      }
    }

    // Channel + adapter lookup (the channel must exist + be active).
    // Read-only on `communication_channels`: the only lock ingest takes on the
    // channel row is the shared one in `assertInboundSourcesVersion`, so it must
    // not update or exclusively lock the row (see lib/inbound-sources-fence.ts
    // and its guard test).
    const channel = await findOneWithDecryption(
      em,
      CommunicationChannel,
      {
        id: input.channelId,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
        deletedAt: null,
      },
      undefined,
      dscope,
    )
    if (!channel) {
      if (writeGuard) throw new InboundSourcesChangedError('missing')
      throw new Error(
        `[internal] Channel ${input.channelId} not found for tenant ${input.scope.tenantId} (or has been deleted)`,
      )
    }
    if (!channel.isActive) {
      // A run that started before the channel was paused or disconnected stops
      // like any other stale run (no dead-letter with the message content).
      if (writeGuard) throw new InboundSourcesChangedError('missing')
      throw new Error(`[internal] Channel ${input.channelId} is inactive; refusing to ingest`)
    }

    const adapter = adapterRegistry.get(input.providerKey)
    if (!adapter) {
      throw new Error(
        `[internal] No ChannelAdapter registered for providerKey '${input.providerKey}'. ` +
          'Check that the provider package is enabled in modules.ts.',
      )
    }

    if (!writeGuard && adapter.capabilities?.inboundSources === true) {
      logger.warn('ingest of a channel with selectable inbound sources without an expected setting version; the inbound sources check is skipped', {
        channelId: input.channelId,
        providerKey: input.providerKey,
      })
    }

    const requiresAdmission = channel.channelType === 'email' && ctx.syncOrigin !== COMMUNICATION_CHANNELS_HISTORY_IMPORT_ORIGIN
    const m = input.message
    let conversation: ExternalConversation | null
    let mapping: ChannelThreadMapping | null
    try {
      conversation = await findOneWithDecryption(
        em,
        ExternalConversation,
        { channelId: input.channelId, externalConversationId: m.externalConversationId, ...dscope },
        undefined,
        dscope,
      )
      mapping = conversation
        ? await findOneWithDecryption(
            em,
            ChannelThreadMapping,
            { channelId: input.channelId, externalConversationId: conversation.id, ...dscope },
            undefined,
            dscope,
          )
        : null
    } catch (error) {
      if (requiresAdmission) {
        throw Object.assign(new Error('[internal] Inbound email conversation lookup failed'), { transient: true })
      }
      throw error
    }

    // (3b) Spec B — layered thread match.
    //
    // Resolve the inbound message to an existing platform thread using
    // (in priority order):
    //   1. Crypto token in References / In-Reply-To header (high confidence)
    //   2. Crypto token in body hidden span or plain-text marker (high)
    //   3. JWZ on Message-Id ↔ stored `MessageChannelLink.channelMetadata.messageId` (medium)
    //   4. Subject + participants in last 30 days, same channel (low)
    //
    // The matcher returns `null` when nothing hits — in that case we fall
    // back to the existing `ChannelThreadMapping`-by-conversation-id lookup
    // (which also returns null on first-ever inbound, in which case the
    // compose command opens a new thread).
    //
    // The matcher is specified for email (SPEC B): its token/JWZ/subject
    // strategies only check that a resolved thread is mapped to the
    // *receiving channel*, never to the *sending provider conversation*. A
    // provider whose conversation identity is already authoritative on
    // inbound (Discord's `externalConversationId` is the Discord channel/
    // thread id — see `normalize-inbound.ts`) must not run it: a message
    // posted in one conversation that merely contains another conversation's
    // thread token (visible in an ordinary bot reply footer) would otherwise
    // graft that conversation onto the token's thread. Gate on the adapter's
    // `recipientFormat` — `'provider-native'` is exactly the contract flag
    // for "conversation identity comes from the provider, not an email
    // address" (see `ChannelCapabilities.recipientFormat` in `lib/adapter.ts`).
    const metaForMatcher = (m.channelMetadata ?? {}) as Record<string, unknown>
    let threadMatch: ThreadMatch | null = null
    if (adapter.capabilities.recipientFormat !== 'provider-native') {
      try {
        threadMatch = await matchThread(
          {
            channelId: input.channelId,
            tenantId: input.scope.tenantId,
            organizationId: input.scope.organizationId ?? null,
            messageId: extractStringFromMeta(metaForMatcher, 'messageId') ?? m.externalMessageId,
            inReplyTo:
              m.replyToExternalId ?? extractStringFromMeta(metaForMatcher, 'inReplyTo'),
            references: extractStringArrayFromMeta(metaForMatcher, 'references'),
            subject: m.subject ?? '',
            fromAddress:
              extractStringFromMeta(metaForMatcher, 'from') ?? m.senderIdentifier,
            toAddresses: extractStringArrayFromMeta(metaForMatcher, 'to'),
            ccAddresses: extractStringArrayFromMeta(metaForMatcher, 'cc'),
            bodyPlain: m.bodyFormat === 'html' ? null : m.body ?? null,
            bodyHtml: m.bodyFormat === 'html' ? m.body ?? null : null,
          },
          { em },
        )
      } catch (matcherErr) {
        if (requiresAdmission) {
          const error = new Error('[internal] Inbound email thread lookup failed')
          if (!mapping?.messageThreadId) throw Object.assign(error, { transient: true })
          reportTelemetryError(error, {
            module: 'communication_channels',
            code: 'communication_channels.inbound_thread_lookup_failed',
            attributes: { channelId: input.channelId },
          })
        } else {
          logger.warn('thread matcher failed, falling back to conversation mapping', { err: matcherErr })
        }
      }
    }

    const isHighConfidenceEmailTokenMatch =
      channel.channelType === 'email' &&
      adapter.capabilities.recipientFormat !== 'provider-native' &&
      threadMatch !== null &&
      (threadMatch.matchedBy === 'token-references' || threadMatch.matchedBy === 'token-body')

    // (3c) Adopt an `outbound:<thread>` placeholder when a poll/push lands
    // during the provider's post-send Message-ID read-back window: otherwise
    // this message (the SENT copy or an early reply) creates a second
    // conversation under the provider thread id and splits the exchange.
    if (isHighConfidenceEmailTokenMatch && !conversation && !isOutboundConversationRef(m.externalConversationId)) {
      const adopted = await adoptMatchingOutboundPlaceholder(em, {
        channelId: input.channelId,
        messageThreadId: threadMatch!.messageThreadId,
        providerConversationRef: m.externalConversationId,
        scope: dscope,
        guard: writeGuard ?? undefined,
      })
      if (adopted) {
        conversation = adopted.conversation
        mapping = adopted.mapping
      }
    }

    // (3d) Skip the SENT copy of an outbound email that is still in flight
    // (for example during Gmail's Message-ID read-back window, before the link
    // holds either the minted Message-ID or providerMessageId).
    if (isHighConfidenceEmailTokenMatch) {
      const inflightEcho = await findInFlightOutboundEcho(em, {
        input,
        channel,
        messageThreadId: threadMatch!.messageThreadId,
        scope: dscope,
      })
      if (inflightEcho) {
        return {
          status: 'duplicate',
          externalConversationId: m.externalConversationId,
          externalMessageId: m.externalMessageId,
          messageId: inflightEcho.message_id,
          channelLinkId: inflightEcho.id,
          conversationId: inflightEcho.external_conversation_id,
          existingDirection: 'outbound',
        }
      }
    }

    let contactHint: ContactHint | null = null
    if (requiresAdmission) {
      const hasThread = Boolean(threadMatch || mapping?.messageThreadId)
      const email = m.senderIdentifier.trim()
      const from = m.channelPayload.from
      const fromAddress = typeof from === 'object' && from !== null
        ? extractStringFromMeta(from as Record<string, unknown>, 'address')
        : from
      const hasSenderAddress = fromAddress === undefined || (typeof fromAddress === 'string' && fromAddress.trim().length > 0)
      let matchedPersonId: string | undefined
      if (dscope.organizationId && hasSenderAddress) {
        try {
          const lookup = ctx.container.resolve<InboundEmailContactLookup | undefined>(
            'inboundEmailContactLookup',
            { allowUnregistered: true },
          )
          matchedPersonId = await lookup?.(email, dscope)
        } catch {
          const error = new Error('[internal] Inbound email contact lookup failed')
          if (!hasThread) throw Object.assign(error, { transient: true })
          reportTelemetryError(error, {
            module: 'communication_channels',
            code: 'communication_channels.inbound_reply_contact_lookup_failed',
            attributes: { channelId: input.channelId },
          })
        }
      }
      if (!hasThread && !matchedPersonId) {
        return { status: 'skipped' }
      }
      contactHint = { email, displayName: m.senderDisplayName, matchedPersonId }
    } else {
      try {
        contactHint = await resolveContact(
          {
            adapter,
            senderIdentifier: m.senderIdentifier,
            senderDisplayName: m.senderDisplayName,
            channelMetadata: m.channelMetadata,
            credentials: {},
            scope: {
              tenantId: input.scope.tenantId,
              organizationId: input.scope.organizationId ?? input.scope.tenantId,
            },
          },
          { container: ctx.container },
        )
      } catch (contactErr) {
        logger.warn('contact resolution failed, continuing without a CRM match', { err: contactErr })
      }
    }

    const conversationCreated = !conversation
    if (!conversation) {
      conversation = em.create(ExternalConversation, {
        channelId: input.channelId,
        externalConversationId: m.externalConversationId,
        subject: m.subject ?? null,
        tenantId: dscope.tenantId,
        organizationId: dscope.organizationId,
        lastMessageAt: m.timestamp,
        assignedUserId: channel.userId ?? null,
      })
      em.persist(conversation)
    } else if (m.timestamp && (!conversation.lastMessageAt || m.timestamp > conversation.lastMessageAt)) {
      conversation.lastMessageAt = m.timestamp
    }
    const matchedPersonId = contactHint?.matchedPersonId ?? null
    if (matchedPersonId && conversation.contactPersonId !== matchedPersonId) {
      conversation.contactPersonId = matchedPersonId
    }
    try {
      await flushGuarded()
    } catch (error) {
      if (conversationCreated && getUniqueViolationConstraint(error) === EXTERNAL_CONVERSATION_UNIQUE) {
        throw transientIngestError('another job created this conversation first', error)
      }
      throw error
    }

    // (5) Compose the platform Message via the messages module command.
    //
    // Sanitize against the `messages` module's validators (max 50_000 char body
    // + non-empty subject) so real-world emails don't get rejected mid-ingest:
    //   - HTML emails routinely exceed 50k (Gmail signatures, marketing
    //     templates, RFC 5322 multipart). Truncate with a marker rather than
    //     drop the whole message — the full raw body is still in
    //     ExternalMessage.rawPayload if needed for forensic / forward use.
    //   - Some legitimate messages have no subject (notifications, bounce
    //     digests). Substitute a placeholder instead of failing ingest.
    //   - HTML bodies land in the platform body as plain text rather than being
    //     merely relabelled as `text`: `MarkdownContent` renders a `text` body
    //     verbatim, so unconverted markup shows up as literal doctype, <style>
    //     blocks and tags in the inbox preview and the detail body. The source
    //     markup is untouched in `channelPayload.html`, which `data/enrichers.ts`
    //     sanitizes into `_channelPayload.sanitizedHtml` for the channel-payload
    //     renderer widget mounted at `detail:messages:message:body:after`.
    //   - The plain-text alternative wins over conversion when the sender's
    //     client supplied one (`multipart/alternative`), because that part is
    //     what a human actually wrote; `html-to-text` output — inlined link
    //     URLs, flattened tables, synthesized list markers — is the fallback for
    //     HTML-only senders. `lib/email-mime.ts` preferred `bodyHtml` when
    //     picking `body`, but preserved the text part at `channelPayload.text`.
    const MAX_COMPOSE_BODY = 50_000
    // Bound the synchronous parse: inbound mail is untrusted and the 5MB body
    // ceiling from `lib/email-capabilities.ts` would otherwise block the ingest
    // worker on a single oversized document. `truncateInboundEmailHtml` counts
    // markup chars (512 KiB) while MAX_COMPOSE_BODY counts text characters, so
    // it can bite first — an ordinary marketing template or a long quoted
    // thread is easily over 512KB of markup and still well under 50k characters
    // of text. It therefore carries the same truncation marker, rather than
    // ending mid-sentence with nothing to tell the reader the rest exists.
    const TRUNCATE_MARKER =
      '\n\n[…message truncated by Open Mercato — full body preserved in ExternalMessage.rawPayload]'
    const sourceBody = m.body ?? ''
    const plainAlternative =
      typeof m.channelPayload?.text === 'string' ? m.channelPayload.text.trim() : ''
    const convertHtmlBody = () => {
      const bounded = truncateInboundEmailHtml(sourceBody)
      const converted = htmlToPlainText(bounded.html)
      return bounded.truncated || m.channelPayload?.htmlTruncated === true
        ? converted + TRUNCATE_MARKER
        : converted
    }
    const rawBody = m.bodyFormat === 'html'
      ? (plainAlternative || convertHtmlBody())
      : sourceBody
    const truncatedBody =
      rawBody.length > MAX_COMPOSE_BODY
        ? rawBody.slice(0, MAX_COMPOSE_BODY - TRUNCATE_MARKER.length) + TRUNCATE_MARKER
        : rawBody
    const safeSubject = (m.subject ?? '').trim() || '(no subject)'

    // #6106: a per-user channel is its owner's inbox, so the owner is the
    // default assignee. Without this fallback the first message of a thread
    // (no mapping yet) and every message on an unassigned mapping had no
    // recipient, and the participant-scoped inbox showed it to nobody. A
    // manual assignment stays authoritative; tenant-wide channels have no owner.
    const routedAssigneeId = mapping?.assignedUserId ?? channel.userId ?? null

    const payloadFrom = m.channelPayload?.from
    const inboundExtraParticipants = buildInboundExtraParticipants(m.channelPayload, [
      contactHint?.email,
      m.senderIdentifier,
      extractStringFromMeta(metaForMatcher, 'from'),
      payloadFrom && typeof payloadFrom === 'object' ? (payloadFrom as { address?: string }).address : null,
      channel.externalIdentifier,
    ])

    const composeInput = {
      type: `channel.${input.providerKey}`,
      visibility: 'public' as const,
      sourceEntityType: 'communication_channels.external_conversation',
      sourceEntityId: conversation.id,
      externalEmail: contactHint?.email ?? undefined,
      ...(inboundExtraParticipants.length > 0 ? { externalParticipants: inboundExtraParticipants } : {}),
      externalName: contactHint?.displayName ?? m.senderDisplayName,
      // #4975: tells the hub which identity contract applies to this sender.
      // Email-typed channels keep the mandatory `externalEmail`; providers whose
      // senders have no address (Discord, Slack, SMS…) are validated without it.
      // The messages validator fails closed on any type it does not recognize.
      sourceChannelType: input.channelType,
      // #6093: this message came in from the channel, so the recipient below
      // is internal routing (the conversation's assignee), not an external
      // addressee. Without the flag the hub's "no recipients on a public
      // message" rule rejected every message in an assigned conversation and
      // the worker dropped it as a permanent failure.
      inboundFromChannel: true,
      recipients: routedAssigneeId
        ? [{ userId: routedAssigneeId, type: 'to' as const }]
        : [],
      subject: safeSubject,
      body: truncatedBody,
      bodyFormat: (m.bodyFormat === 'html' ? 'text' : m.bodyFormat) as 'text' | 'markdown',
      priority: 'normal' as const,
      sendViaEmail: false,
      // Spec B: matcher-resolved thread id takes priority over the existing
      // conversation-based mapping. Falls through to `mapping?.messageThreadId`
      // when the matcher returned null (no token / JWZ / subject hit).
      parentMessageId: threadMatch?.messageThreadId ?? mapping?.messageThreadId,
      isDraft: false,
      // #6095: the platform message is dated when the provider received the
      // mail, not when this worker ran. Otherwise a history import lands every
      // message on the import minute and the inbox (sorted on `sent_at`) shows
      // a 90-day mailbox as one block in import order. Adapters without a
      // timestamp retain an explicitly unknown occurrence time.
      sentAt: m.timestamp,
      // Stable dedup key so a retried ingest (after a transient failure between
      // compose and the ExternalMessage anchor insert) reuses the message
      // composed by the first attempt instead of duplicating it. Mirrors the
      // (channel, externalMessageId) ExternalMessage anchor's natural key.
      idempotencyKey: m.externalMessageId
        ? buildInboundIdempotencyKey(input.channelId, m.externalMessageId)
        : undefined,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId,
      // Always attribute inbound messages to the tenant's non-human system user
      // (provisioning it server-side on first ingest) or the sentinel UUID —
      // never a human assignee (#13873).
      userId: await resolveCommunicationChannelsSystemUserId(
        em,
        input.scope.tenantId,
        null,
        { ensure: true },
      ),
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    // The message write itself runs the version check inside the compose
    // transaction. The hub records written after it complete a message that
    // was already accepted, so they carry no check of their own.
    const composeCtx: CommandRuntimeContext & ComposeTransactionGuard = {
      ...passthroughCommandCtx(ctx, input.scope),
      ...(writeGuard ? { composeTransactionGuard: writeGuard } : {}),
    }
    const composeResult = await commandBus.execute<typeof composeInput, { id: string; threadId: string | null }>(
      'messages.messages.compose',
      {
        input: composeInput,
        ctx: composeCtx,
      },
    )
    const message = composeResult.result
    if (!message?.id) {
      throw new Error('messages.messages.compose did not return a message id')
    }

    // (3 continued) Create or update ChannelThreadMapping now that we have a threadId.
    const mappingCreated = !mapping
    if (!mapping) {
      mapping = em.create(ChannelThreadMapping, {
        externalConversationId: conversation.id,
        messageThreadId: message.threadId ?? message.id,
        channelId: input.channelId,
        providerKey: input.providerKey,
        externalThreadRef: m.externalConversationId,
        assignedUserId: channel.userId ?? null,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      })
      em.persist(mapping)
    }

    // (6) Create ExternalMessage + MessageChannelLink (hub-side records).
    const hubRecordInput: HubRecordInput = {
      input,
      conversationId: conversation.id,
      messageId: message.id,
      threadMatch,
    }
    let { externalMessage, channelLink } = persistHubRecords(em, hubRecordInput)

    try {
      await em.flush()
    } catch (flushErr) {
      // Concurrency guard: the pre-check at (1) is not atomic with this insert.
      // A poll re-fetch racing a push notification (or two push deliveries) can
      // both pass the check and reach here; the `(channel_id,
      // external_message_id)` unique index rejects the loser with a 23505.
      if (!isUniqueViolation(flushErr)) throw flushErr
      // Postgres raises the violation only after the winning transaction has
      // committed, so its rows are visible here. This `em` still holds the
      // rejected entities, hence a fresh fork.
      const recoveryEm = (ctx.container.resolve('em') as EntityManager).fork()
      const legacyIds = {
        externalConversationId: conversation.id,
        externalMessageId: m.externalMessageId,
      }
      // The unique index has no organization column, so the re-read is keyed
      // by the index plus the tenant: an organization-scoped read could miss
      // the very row the index conflicts with.
      const storedExternal = await findOneWithDecryption(
        recoveryEm,
        ExternalMessage,
        {
          channelId: input.channelId,
          externalMessageId: m.externalMessageId,
          tenantId: input.scope.tenantId,
        },
        { fields: ['id', 'organizationId', 'conversationId', 'direction'] },
        dscope,
      )
      if (storedExternal) {
        // A real duplicate: the winning job already recorded the message and
        // its link. Returning (instead of throwing) keeps the job from being
        // dead-lettered and retried forever.
        if ((storedExternal.organizationId ?? null) !== (input.scope.organizationId ?? null)) {
          reportUnexplainedUniqueViolation(flushErr, input, getUniqueViolationConstraint(flushErr))
          return { status: 'duplicate', ...legacyIds }
        }
        return describeStoredDuplicate(recoveryEm, input, storedExternal, legacyIds)
      }
      const violatedConstraint = getUniqueViolationConstraint(flushErr)
      if (!mappingCreated || violatedConstraint !== THREAD_MAPPING_CONVERSATION_UNIQUE) {
        // Not explained by either race. Kept as `duplicate` so the poll page is
        // not pinned (transient ingest failures have no attempt cap there),
        // and reported so the violation is visible.
        reportUnexplainedUniqueViolation(flushErr, input, violatedConstraint)
        return { status: 'duplicate', ...legacyIds }
      }
      // Thread-mapping race (#11164): another message of this new conversation
      // stored its mapping between our mapping lookup and this flush. Retry
      // once against the winner's mapping. Compose is idempotent on the
      // inbound key, so `message` is the row to link. Known limit: it was
      // composed before the mapping existed, so it stays in the platform
      // thread it was composed into (its own, unless the thread matcher found
      // one); `messages` has no re-thread command. A reply from that split
      // thread finds no mapping for it and is refused by outbound routing.
      // A transient throw below also loses `conversation.created` when this
      // attempt created the conversation, as any failure after its flush does.
      // Read by the violated index's own key, so a mapping that clashes but
      // sits in another organization is seen and not retried forever.
      const winningMapping = await findOneWithDecryption(
        recoveryEm,
        ChannelThreadMapping,
        {
          externalConversationId: conversation.id,
          tenantId: input.scope.tenantId,
        },
        { fields: ['id', 'organizationId'] },
        dscope,
      )
      if (!winningMapping) {
        // The index rejected our mapping, yet the winner's row is gone (or not
        // visible yet). Nothing is stored for this message, so a `duplicate`
        // would let the worker drop it; the next attempt finds the current
        // mapping state and links the message.
        throw transientIngestError('the winning thread mapping was not found', flushErr)
      }
      if ((winningMapping.organizationId ?? null) !== (input.scope.organizationId ?? null)) {
        // A permanent clash: the mapping that holds this conversation belongs
        // to another organization, so a retry would fail the same way.
        reportUnexplainedUniqueViolation(flushErr, input, violatedConstraint)
        return { status: 'duplicate', ...legacyIds }
      }
      const retried = persistHubRecords(recoveryEm, hubRecordInput)
      try {
        await recoveryEm.flush()
      } catch (retryErr) {
        if (isUniqueViolation(retryErr) || classifyOutboundError(retryErr).transient) {
          throw transientIngestError('retry after the thread mapping race failed', retryErr)
        }
        throw retryErr
      }
      logger.info('linked an inbound message after losing the thread mapping race', {
        channelId: input.channelId,
        conversationId: conversation.id,
      })
      mapping = winningMapping
      externalMessage = retried.externalMessage
      channelLink = retried.channelLink
    }

    // (7) Emit events — order matters for downstream subscribers.
    if (conversationCreated) {
      await emitCommunicationChannelsEvent(
        'communication_channels.conversation.created',
        {
          conversationId: conversation.id,
          channelId: input.channelId,
          providerKey: input.providerKey,
          channelType: input.channelType,
          externalConversationId: m.externalConversationId,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { persistent: true, ...organizationEventScope(input.scope) },
      )
    }
    if (matchedPersonId) {
      await emitCommunicationChannelsEvent(
        'communication_channels.contact.resolved',
        {
          conversationId: conversation.id,
          contactPersonId: matchedPersonId,
          providerKey: input.providerKey,
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
        },
        { persistent: true, ...organizationEventScope(input.scope) },
      )
    }
    await emitCommunicationChannelsEvent(
      'communication_channels.message.received',
      {
        messageId: message.id,
        externalMessageId: externalMessage.id,
        channelLinkId: channelLink.id,
        conversationId: conversation.id,
        channelId: input.channelId,
        providerKey: input.providerKey,
        channelType: input.channelType,
        direction: 'inbound',
        // #6095: subscribers that date their own rows from this message (the
        // customers timeline) need the provider's receive time, not the moment
        // this worker ran. Carried here so no consumer has to read the
        // ExternalMessage row across the module boundary. ISO string because a
        // persistent event is serialized onto the queue; null when the adapter
        // supplied no provider-native timestamp.
        providerTimestamp:
          externalMessage.providerTimestamp instanceof Date
            ? externalMessage.providerTimestamp.toISOString()
            : null,
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId ?? null,
      },
      { persistent: true },
    )

    return {
      status: 'created',
      messageId: message.id,
      externalConversationId: conversation.id,
      externalMessageId: externalMessage.id,
      channelLinkId: channelLink.id,
      threadMappingId: mapping.id,
      contactPersonId: matchedPersonId,
    }
  },
}

type HubRecordInput = {
  input: IngestInboundMessageInput
  conversationId: string
  messageId: string
  threadMatch: ThreadMatch | null
}

function boundInboundChannelPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const html = payload.html
  if (typeof html !== 'string') return payload
  const bounded = truncateInboundEmailHtml(html)
  if (!bounded.truncated) return payload
  return {
    ...payload,
    html: bounded.html,
    htmlTruncated: true,
  }
}

/**
 * Create and persist the hub-side `ExternalMessage` + `MessageChannelLink`.
 *
 * The PrimaryKey for both uses `defaultRaw: 'gen_random_uuid()'` — a
 * Postgres-side default that doesn't populate the entity's `id` field until
 * after the INSERT returns. If we let MikroORM generate both, then
 * `em.create(MessageChannelLink, { externalMessageId: externalMessage.id })`
 * reads `undefined` for `externalMessage.id` (it hasn't been flushed yet) and
 * writes NULL to `message_channel_links.external_message_id`, breaking the FK
 * and causing downstream joins to silently return 0 rows. Pre-generating both
 * UUIDs client-side fixes the cross-row reference problem and keeps the
 * single-transaction flush semantics intact.
 */
function persistHubRecords(
  em: EntityManager,
  { input, conversationId, messageId, threadMatch }: HubRecordInput,
): { externalMessage: ExternalMessage; channelLink: MessageChannelLink } {
  const inbound = input.message
  const externalMessageRowId = randomUUID()
  const externalMessage = em.create(ExternalMessage, {
    id: externalMessageRowId,
    channelId: input.channelId,
    conversationId,
    externalMessageId: inbound.externalMessageId,
    direction: 'inbound',
    senderIdentifier: inbound.senderIdentifier,
    senderDisplayName: inbound.senderDisplayName ?? null,
    providerTimestamp: inbound.providerTimestamp ?? null,
    tenantId: input.scope.tenantId,
    organizationId: input.scope.organizationId ?? null,
  })
  em.persist(externalMessage)

  // Spec B: annotate the link with which thread-matcher strategy resolved
  // this message (or `'new-thread'` when matcher returned null and we
  // opened a fresh thread). Surfaced to observability + future UI ("this
  // thread match is low-confidence — confirm or move").
  const matcherAnnotatedMetadata: Record<string, unknown> = {
    ...((inbound.channelMetadata as Record<string, unknown> | undefined) ?? {}),
    threadMatchStrategy: threadMatch?.matchedBy ?? 'new-thread',
    threadMatchConfidence: threadMatch?.confidence ?? 'low',
  }

  const channelLink = em.create(MessageChannelLink, {
    id: randomUUID(),
    messageId,
    externalConversationId: conversationId,
    externalMessageId: externalMessageRowId,
    providerKey: input.providerKey,
    channelType: input.channelType,
    direction: 'inbound',
    deliveryStatus: 'received',
    channelPayload: boundInboundChannelPayload(inbound.channelPayload),
    channelContentType: inbound.channelContentType,
    channelMetadata: matcherAnnotatedMetadata,
    tenantId: input.scope.tenantId,
    organizationId: input.scope.organizationId ?? null,
  })
  em.persist(channelLink)
  return { externalMessage, channelLink }
}

async function findLegacyInboundCopy(
  em: EntityManager,
  input: IngestInboundMessageInput,
  legacyId: string,
): Promise<IngestInboundMessageResult | null> {
  const { scope, message } = input
  const stored = await findOneWithDecryption(
    em, ExternalMessage,
    { ...scope, channelId: input.channelId, externalMessageId: legacyId, direction: 'inbound' },
    undefined, scope,
  )
  if (
    !stored ||
    stored.senderIdentifier !== message.senderIdentifier ||
    stored.providerTimestamp?.getTime() !== message.providerTimestamp?.getTime()
  ) return null
  const link = await findOneWithDecryption(
    em, MessageChannelLink,
    { ...scope, externalMessageId: stored.id, direction: 'inbound', providerKey: input.providerKey },
    { fields: ['id', 'messageId', 'channelPayload'] }, scope,
  )
  const payload = link?.channelPayload
  if (!link || !payload || payload.messageId !== legacyId) return null
  const storedPayload = boundInboundChannelPayload(payload)
  const incomingPayload = boundInboundChannelPayload(message.channelPayload)
  if (['subject', 'text', 'html'].some((key) => (storedPayload[key] ?? null) !== (incomingPayload[key] ?? null))) return null
  if (!sameInboundRecipients(storedPayload, incomingPayload)) return null
  return {
    status: 'duplicate',
    externalMessageId: stored.id,
    externalConversationId: stored.conversationId,
    conversationId: stored.conversationId,
    existingDirection: stored.direction,
    messageId: link.messageId,
    channelLinkId: link.id,
  }
}

/**
 * Build the `duplicate` result for a stored `ExternalMessage` in the input's
 * organization: the ids of its hub link and conversation, plus the direction
 * of the stored row. Read-only.
 */
async function describeStoredDuplicate(
  em: EntityManager,
  input: IngestInboundMessageInput,
  stored: ExternalMessage,
  legacyIds: { externalConversationId: string; externalMessageId: string },
): Promise<IngestInboundMessageResult> {
  const organizationId = input.scope.organizationId ?? null
  const link = await findOneWithDecryption(
    em,
    MessageChannelLink,
    {
      externalMessageId: stored.id,
      direction: stored.direction,
      tenantId: input.scope.tenantId,
      organizationId,
    },
    { fields: ['id', 'messageId'] },
    { tenantId: input.scope.tenantId, organizationId },
  )
  return {
    status: 'duplicate',
    ...legacyIds,
    ...(link ? { messageId: link.messageId, channelLinkId: link.id } : {}),
    conversationId: stored.conversationId,
    existingDirection: stored.direction,
  }
}

/**
 * An ingest failure the caller should retry. `classifyOutboundError` honours
 * the explicit `transient` flag, so the poll worker re-reads the page on its
 * next tick, the queue retries push and webhook jobs, and a history import
 * fails its job.
 */
function transientIngestError(reason: string, cause: unknown): Error {
  return Object.assign(new Error(`[internal] Inbound ingest must be retried: ${reason}`), {
    transient: true,
    cause,
  })
}

function reportUnexplainedUniqueViolation(
  err: unknown,
  input: IngestInboundMessageInput,
  constraint: string | null,
): void {
  logger.warn('unexplained unique violation on the final ingest flush; treating it as a duplicate', {
    channelId: input.channelId,
    constraint,
  })
  try {
    getTelemetryRuntime()?.reportError(err, {
      module: 'communication_channels',
      code: 'communication_channels.ingest_unexplained_unique_violation',
      attributes: {
        tenantId: input.scope.tenantId,
        channelId: input.channelId,
        constraint: constraint ?? 'unknown',
      },
    })
  } catch {
    // Telemetry reporting must never change the ingest outcome.
  }
}


/**
 * Build a runtime context for the nested `messages.messages.compose` call.
 *
 * The compose command expects a `CommandRuntimeContext`. For inbound webhook
 * processing there is no platform user; we pass `auth: null` and use the tenant
 * scope from our input.
 */
function passthroughCommandCtx(
  parent: CommandRuntimeContext,
  scope: IngestInboundMessageInput['scope'],
): CommandRuntimeContext {
  return {
    container: parent.container,
    auth: null,
    tenantId: scope.tenantId,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId ?? null,
    organizationIds: scope.organizationId ? [scope.organizationId] : null,
  }
}

/**
 * Pull a string value from the provider's `channelMetadata` map. Returns
 * `null` (not `undefined`) when the key is absent or the value isn't a
 * string — keeps the matcher's input shape predictable.
 */
function extractStringFromMeta(
  meta: Record<string, unknown>,
  key: string,
): string | null {
  const value = meta[key]
  if (typeof value === 'string' && value.length > 0) return value
  return null
}

/**
 * Pull a string[] value from the provider's `channelMetadata` map.
 * Filters out non-string entries defensively. Returns an empty array
 * when the key is absent or the value isn't an array.
 */
function extractStringArrayFromMeta(
  meta: Record<string, unknown>,
  key: string,
): string[] {
  const value = meta[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

async function adoptMatchingOutboundPlaceholder(
  em: EntityManager,
  args: {
    channelId: string
    messageThreadId: string
    providerConversationRef: string
    scope: IngestInboundMessageInput['scope']
    guard?: (tx: EntityManager) => Promise<void>
  },
): Promise<{ conversation: ExternalConversation; mapping: ChannelThreadMapping } | null> {
  const placeholderRef = buildOutboundConversationRef(args.messageThreadId)
  const dscope = { tenantId: args.scope.tenantId, organizationId: args.scope.organizationId ?? null }
  const placeholderMapping = await findOneWithDecryption(
    em,
    ChannelThreadMapping,
    {
      channelId: args.channelId,
      messageThreadId: args.messageThreadId,
      externalThreadRef: placeholderRef,
      ...dscope,
    },
    undefined,
    dscope,
  )
  if (!placeholderMapping) return null
  try {
    await adoptProviderConversationRef(em, {
      mapping: placeholderMapping,
      channelId: args.channelId,
      providerConversationRef: args.providerConversationRef,
      scope: dscope,
      guard: args.guard,
    })
  } catch (error) {
    if (error instanceof InboundSourcesChangedError) throw error
    logger.warn('could not adopt outbound placeholder conversation during inbound ingest', {
      channelId: args.channelId,
      messageThreadId: args.messageThreadId,
      err: error,
    })
    try {
      reportTelemetryError(error, {
        module: 'communication_channels',
        code: 'communication_channels.inbound_placeholder_adoption_failed',
        attributes: { channelId: args.channelId, messageThreadId: args.messageThreadId },
      })
    } catch (telemetryErr) {
      logger.warn('could not report placeholder adoption failure to telemetry', { err: telemetryErr })
    }
    return null
  }
  const conversation = await findOneWithDecryption(
    em,
    ExternalConversation,
    { channelId: args.channelId, externalConversationId: args.providerConversationRef, ...dscope },
    undefined,
    dscope,
  )
  if (!conversation) return null
  const mapping = await findOneWithDecryption(
    em,
    ChannelThreadMapping,
    { channelId: args.channelId, externalConversationId: conversation.id, ...dscope },
    undefined,
    dscope,
  )
  if (!mapping) return null
  return { conversation, mapping }
}

type InFlightEchoRow = {
  id: string
  message_id: string
  external_conversation_id: string
  channel_metadata: Record<string, unknown> | null
}

function normalizeEmailAddress(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const angle = trimmed.match(/<([^>]+)>/)
  const addr = (angle ? angle[1] : trimmed).trim().toLowerCase()
  return addr.length > 0 ? addr : null
}

function normalizeEmailAddressList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out = new Set<string>()
  for (const entry of value) {
    if (typeof entry === 'string') {
      const normalized = normalizeEmailAddress(entry)
      if (normalized) out.add(normalized)
    } else if (entry && typeof entry === 'object' && typeof (entry as { address?: unknown }).address === 'string') {
      const normalized = normalizeEmailAddress((entry as { address: string }).address)
      if (normalized) out.add(normalized)
    }
  }
  return Array.from(out).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function normalizeEchoSubject(subject: string | null | undefined): string {
  return normalizeSubject(subject).replace(/\s+/g, ' ').trim()
}

async function findInFlightOutboundEcho(
  em: EntityManager,
  args: {
    input: IngestInboundMessageInput
    channel: CommunicationChannel
    messageThreadId: string
    scope: IngestInboundMessageInput['scope']
  },
): Promise<InFlightEchoRow | null> {
  const { input, channel, messageThreadId, scope } = args
  const meta = (input.message.channelMetadata ?? {}) as Record<string, unknown>
  if (meta.isSentCopy === false) return null
  const mailboxAddress = normalizeEmailAddress(channel.externalIdentifier)
  const senderAddress = normalizeEmailAddress(input.message.senderIdentifier)
  if (!mailboxAddress || !senderAddress || mailboxAddress !== senderAddress) return null
  const incomingTo = normalizeEmailAddressList(input.message.channelPayload?.to)
  if (incomingTo.length === 0) return null
  const incomingSubject = normalizeEchoSubject(input.message.subject ?? '')
  const incomingInReplyTo = stripBrackets(
    input.message.replyToExternalId ?? extractStringFromMeta(meta, 'inReplyTo'),
  ) ?? null
  try {
    const candidates = await em.getConnection().execute<InFlightEchoRow[]>(
      `SELECT link.id, link.message_id, link.external_conversation_id, link.channel_metadata
         FROM message_channel_links AS link
        INNER JOIN external_conversations AS conv
           ON conv.id = link.external_conversation_id
        INNER JOIN channel_thread_mappings AS map
           ON map.external_conversation_id = conv.id
        WHERE link.tenant_id = ?
          AND ((?::uuid IS NULL AND link.organization_id IS NULL) OR link.organization_id = ?::uuid)
          AND conv.tenant_id = ?
          AND ((?::uuid IS NULL AND conv.organization_id IS NULL) OR conv.organization_id = ?::uuid)
          AND map.tenant_id = ?
          AND ((?::uuid IS NULL AND map.organization_id IS NULL) OR map.organization_id = ?::uuid)
          AND conv.channel_id = ?
          AND map.message_thread_id = ?
          AND link.direction = 'outbound'
          AND link.delivery_status = 'pending'
          AND link.external_message_id IS NULL
        LIMIT 10`,
      [
        scope.tenantId,
        scope.organizationId ?? null,
        scope.organizationId ?? null,
        scope.tenantId,
        scope.organizationId ?? null,
        scope.organizationId ?? null,
        scope.tenantId,
        scope.organizationId ?? null,
        scope.organizationId ?? null,
        input.channelId,
        messageThreadId,
      ],
    )
    if (!Array.isArray(candidates) || candidates.length === 0) return null
    for (const candidate of candidates) {
      const linkMeta = (candidate.channel_metadata ?? {}) as Record<string, unknown>
      const linkTo = normalizeEmailAddressList(linkMeta.to)
      if (linkTo.length !== incomingTo.length || !linkTo.every((addr, idx) => addr === incomingTo[idx])) continue
      const linkSubject = normalizeEchoSubject(typeof linkMeta.subject === 'string' ? linkMeta.subject : '')
      if (linkSubject !== incomingSubject) continue
      const linkInReplyTo = stripBrackets(
        typeof linkMeta.inReplyTo === 'string' ? linkMeta.inReplyTo : undefined,
      ) ?? null
      if (linkInReplyTo !== null && linkInReplyTo !== incomingInReplyTo) continue
      return candidate
    }
    return null
  } catch (err) {
    logger.warn('in-flight outbound echo lookup failed, continuing', { err })
    try {
      reportTelemetryError(err, {
        module: 'communication_channels',
        code: 'communication_channels.inbound_echo_lookup_failed',
        attributes: { channelId: input.channelId, messageThreadId },
      })
    } catch (telemetryErr) {
      logger.warn('could not report in-flight echo lookup failure to telemetry', { err: telemetryErr })
    }
    return null
  }
}

registerCommand(ingestInboundMessageCommand)

export default ingestInboundMessageCommand
