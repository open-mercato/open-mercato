import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { emitCommunicationChannelsEvent } from '../events'
import { bumpChannelLifecycleGeneration } from '../lib/lifecycle-generation'
import { refreshCredentialsIfNeeded } from '../lib/credential-refresh'
import { classifyOutboundError, isCredentialsKeyUnavailableError, isReauthError } from '../lib/error-classification'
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
import {
  AcceptedOutboundPersistenceError,
  MAX_RECEIPT_PARTICIPANT_ERROR_LENGTH,
  acceptedOutboundDeliverySchema,
  reportAcceptedOutboundFailure,
  type AcceptedOutboundDelivery,
} from '../lib/accepted-outbound-delivery'
import type { ChannelAdapter, ChannelNativeContent, SendMessageInput, SendMessageResult } from '../lib/adapter'
import type { ChannelAdapterRegistry } from '../lib/registry'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { Message, MessageExternalParticipant, MessageObject } from '../../messages/data/entities'
import {
  DELIVERY_WINDOW_EXCEEDED_ERROR,
  planTransientRetry,
  recordExternalDeliverySummary,
  settleExternalParticipants,
  type ExternalParticipantSettlement,
} from '../../messages/lib/externalParticipants'
import { ensureMessagesEmailRetrySchedule } from '../../messages/lib/emailRetrySchedule'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../../messages/lib/messageSourceEntityTypes'
import {
  defaultOutboundDenialMessage,
  evaluateOutboundPolicies,
  hasOutboundPoliciesToEvaluate,
  normalizeOutboundRecipients,
  type OutboundPolicyContext,
} from '../../messages/lib/outboundPolicy'
import {
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  type ChannelThreadMapping,
} from '../data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveChannelCredentials } from '../lib/channel-credentials'
import { isChannelEmailDeliveryDisabled } from '../lib/email-delivery-policy'

const moduleLogger = createLogger('communication_channels').child({ component: 'deliver-outbound-message' })
const MAX_EMAIL_REPLY_REFERENCES = 40
export const DEFAULT_CHANNEL_SEND_TIMEOUT_MS = 60_000
export const MIN_CHANNEL_SEND_TIMEOUT_MS = 5_000
const OUTBOUND_SEND_CLAIM_TTL_MS = 5 * 60_000
const MAX_CHANNEL_SEND_TIMEOUT_MS = OUTBOUND_SEND_CLAIM_TTL_MS - 60_000
export const CHANNEL_SEND_TIMEOUT_CODE = 'send_timeout'

export class ChannelSendTimeoutError extends Error {
  readonly code = CHANNEL_SEND_TIMEOUT_CODE
  readonly transient = true
  readonly timeoutMs: number

  constructor(providerKey: string, timeoutMs: number) {
    super(`Outbound channel send via '${providerKey}' timed out after ${timeoutMs}ms (${CHANNEL_SEND_TIMEOUT_CODE})`)
    this.name = 'ChannelSendTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export function resolveChannelSendTimeoutMs(): number {
  const configured = process.env.OM_CHANNEL_SEND_TIMEOUT_MS?.trim() ?? ''
  const parsed = Number(configured)
  return /^\d+$/.test(configured) && parsed >= MIN_CHANNEL_SEND_TIMEOUT_MS && parsed <= MAX_CHANNEL_SEND_TIMEOUT_MS
    ? parsed
    : DEFAULT_CHANNEL_SEND_TIMEOUT_MS
}

async function sendAdapterMessageWithTimeout(
  adapter: Pick<ChannelAdapter, 'providerKey' | 'sendMessage'>,
  input: Omit<SendMessageInput, 'signal'>,
  timeoutMs: number,
): Promise<SendMessageResult> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  let timeoutErr: ChannelSendTimeoutError | null = null
  const sendPromise = Promise.resolve().then(() =>
    adapter.sendMessage({
      ...input,
      signal: controller.signal,
    }),
  )
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return
      const err = new ChannelSendTimeoutError(adapter.providerKey, timeoutMs)
      timeoutErr = err
      // Reject the race first so synchronous abort listeners in the adapter cannot
      // turn a timeout into a non-transient "Request aborted" failure.
      reject(err)
      controller.abort(err)
    }, timeoutMs)
  })
  try {
    const result = await Promise.race([sendPromise, timeoutPromise])
    if (timeoutErr) throw timeoutErr
    return result
  } finally {
    settled = true
    if (timer !== undefined) clearTimeout(timer)
  }
}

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
  /**
   * Delivers the "send separately" link of this participant. Omitted/null
   * delivers the message's joint link (one send to every participant).
   */
  externalParticipantId: z.string().uuid().nullable().optional(),
  /**
   * Retry delay the worker wants for a transient failure on this attempt (its
   * short in-process backoff). Omitted means the configured retry delay.
   */
  transientRetryDelayMs: z.number().int().nonnegative().optional(),
  acceptedDelivery: acceptedOutboundDeliverySchema.optional(),
})

export type DeliverOutboundMessageInput = z.infer<typeof deliverInputSchema>

export type DeliverOutboundMessageResult =
  | { status: 'no_channel_link' }
  | { status: 'already_delivered'; messageId: string; channelLinkId: string }
  /** Every participant of the link is settled, or another delivery holds them until a later attempt. */
  | { status: 'not_due'; messageId: string; channelLinkId: string }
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
      retryAt?: string
      /**
       * True when the failure was a 401 / invalid_grant — the channel was
       * flipped to `requires_reauth`. The worker uses this to attempt one
       * forced credential refresh before giving up.
       */
      requiresReauth: boolean
      /**
       * Present when the link has participants: their state owns the retry
       * schedule. `nextAttemptAt` (ISO) is set while any of them stays pending.
       */
      participantDelivery?: { nextAttemptAt: string | null }
    }

const PARTICIPANT_CLAIM_LOCK_MS = 15 * 60 * 1000

export const COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID =
  'communication_channels.message.deliver_outbound'

function omitTransportDetails(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {}
  const excluded = addressSet(metadata.accepted).size > 0
    ? ['rawMessage']
    : ['rawMessage', 'accepted', 'rejected', 'rejectedTransient']
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !excluded.includes(key)))
}

const DELIVERED_LINK_STATUSES = ['queued', 'sent', 'delivered', 'read']
const DELIVERY_CLAIM_TOKEN_KEY = 'deliveryClaimToken'
const DELIVERY_CLAIM_EXPIRES_AT_KEY = 'deliveryClaimExpiresAt'

function omitDeliveryClaim(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {}
  return Object.fromEntries(
    Object.entries(metadata).filter(
      ([key]) => key !== DELIVERY_CLAIM_TOKEN_KEY && key !== DELIVERY_CLAIM_EXPIRES_AT_KEY,
    ),
  )
}

async function executeScopedSql<T>(
  em: EntityManager,
  sql: string,
  params: unknown[],
): Promise<T[]> {
  // Always prefer `em.execute` so queries bind to the EntityManager's active
  // transaction context (e.g. `SELECT ... FOR UPDATE` inside `em.begin()`).
  return (await em.execute<T[]>(sql, params)) as T[]
}

async function claimOutboundDeliveryLink(
  em: EntityManager,
  args: {
    linkId: string
    scope: DeliverOutboundMessageInput['scope']
    claimToken: string
  },
): Promise<boolean> {
  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAtIso = new Date(now.getTime() + OUTBOUND_SEND_CLAIM_TTL_MS).toISOString()
  const claimed = await executeScopedSql<{ id: string }>(
    em,
    `UPDATE message_channel_links
        SET delivery_status = 'pending',
            channel_metadata = (CASE WHEN jsonb_typeof(channel_metadata) = 'object' THEN channel_metadata ELSE '{}'::jsonb END) || jsonb_build_object(
              'deliveryClaimToken', ?::text,
              'deliveryClaimExpiresAt', ?::text
            )
      WHERE id = ?::uuid
        AND tenant_id = ?::uuid
        AND ((?::uuid IS NULL AND organization_id IS NULL) OR organization_id = ?::uuid)
        AND delivery_status IN ('pending', 'failed')
        AND (delivery_status <> 'failed' OR channel_metadata->>'lastError' IS DISTINCT FROM 'delivery_outcome_unknown')
        AND (
          (CASE WHEN jsonb_typeof(channel_metadata) = 'object' THEN channel_metadata->>'deliveryClaimExpiresAt' END) IS NULL
          OR (CASE WHEN jsonb_typeof(channel_metadata) = 'object' THEN channel_metadata->>'deliveryClaimExpiresAt' END) <= ?::text
        )
      RETURNING id`,
    [
      args.claimToken,
      expiresAtIso,
      args.linkId,
      args.scope.tenantId,
      args.scope.organizationId,
      args.scope.organizationId,
      nowIso,
    ],
  )
  return Array.isArray(claimed) && claimed.length > 0
}

async function recordClaimedDeliveryFailure(
  em: EntityManager,
  args: {
    linkId: string
    scope: DeliverOutboundMessageInput['scope']
    claimToken: string | null
    metadata: Record<string, unknown>
    deliveryStatus?: 'pending' | 'failed'
  },
): Promise<boolean> {
  const nowIso = new Date().toISOString()
  const targetStatus = args.deliveryStatus ?? 'failed'
  const updated = await executeScopedSql<{ id: string }>(
    em,
    `UPDATE message_channel_links
        SET delivery_status = ?::text,
            channel_metadata = ?::jsonb
      WHERE id = ?::uuid
        AND tenant_id = ?::uuid
        AND ((?::uuid IS NULL AND organization_id IS NULL) OR organization_id = ?::uuid)
        AND delivery_status NOT IN ('queued', 'sent', 'delivered', 'read')
        AND (delivery_status <> 'failed' OR channel_metadata->>'lastError' IS DISTINCT FROM 'delivery_outcome_unknown')
        AND (
          (?::text IS NOT NULL AND channel_metadata->>'deliveryClaimToken' = ?::text)
          OR (
            ?::text IS NULL
            AND (
              channel_metadata->>'deliveryClaimExpiresAt' IS NULL
              OR channel_metadata->>'deliveryClaimExpiresAt' <= ?::text
            )
          )
        )
      RETURNING id`,
    [
      targetStatus,
      JSON.stringify(omitDeliveryClaim(args.metadata)),
      args.linkId,
      args.scope.tenantId,
      args.scope.organizationId,
      args.scope.organizationId,
      args.claimToken,
      args.claimToken,
      args.claimToken,
      nowIso,
    ],
  )
  return Array.isArray(updated) && updated.length > 0
}

function addressSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set()
  return new Set(
    value
      .map((entry) => (typeof entry === 'string' ? entry : (entry as { address?: unknown } | null)?.address))
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim().toLowerCase()),
  )
}

/**
 * Splits the link's participants by the provider's verdict. Adapters that report
 * per-address results (SMTP/IMAP `metadata.accepted`/`rejected`) decide per
 * participant; a whole-message acceptance (Gmail, test-seed) marks all of them sent.
 */
export function splitParticipantsByDeliveryResult<T extends { email: string }>(
  participants: T[],
  resultMetadata: Record<string, unknown> | undefined,
): { sent: T[]; rejected: T[] } {
  const rejectedAddresses = addressSet(resultMetadata?.rejected)
  const sent: T[] = []
  const rejected: T[] = []
  for (const participant of participants) {
    if (rejectedAddresses.has(participant.email.trim().toLowerCase())) rejected.push(participant)
    else sent.push(participant)
  }
  return { sent, rejected }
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
 *   3. Idempotently upsert a 'pending' MessageChannelLink — one joint link per
 *      message, or one per participant for a "send separately" delivery.
 *      Skip if a 'sent'/'delivered' link already exists.
 *   4. Refresh credentials when OAuth + near expiry (or when caller forces it).
 *   5. Call `adapter.convertOutbound(...)` → channel-native content.
 *   6. Call `adapter.sendMessage(...)`.
 *   7. On success: persist ExternalMessage + flip link to 'sent', emit `.message.sent`.
 *   8. On failure: flip link to 'failed' + classify error, log to integrationLog,
 *      emit `.delivery_failed`. The worker decides whether to retry based on
 *      `result.transient`.
 *
 * Idempotency: the partial unique indexes on `message_channel_links`
 * (`message_id` for the joint link, `(message_id, external_participant_id)` per participant)
 * guard concurrent link creation, so a repeated subscriber fire cannot open a
 * second link. Once a provider accepts a send, worker retries resume persistence
 * from the accepted delivery receipt — including the participant settlement —
 * instead of sending again.
 */
const deliverOutboundMessageCommand: CommandHandler<
  DeliverOutboundMessageInput,
  DeliverOutboundMessageResult
> = {
  id: COMMUNICATION_CHANNELS_DELIVER_OUTBOUND_COMMAND_ID,
  async execute(rawInput, ctx) {
    const input = deliverInputSchema.parse(rawInput) as DeliverOutboundMessageInput
    if (input.acceptedDelivery && (ctx.auth || !ctx.systemActor)) return NO_THREAD_MAPPING_RESULT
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

    const linkFilter = {
      messageId: message.id,
      externalParticipantId: input.externalParticipantId ?? null,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
    }
    let link = await findOneWithDecryption(em, MessageChannelLink, linkFilter, undefined, dscope)

    if (link && DELIVERED_LINK_STATUSES.includes(link.deliveryStatus)) {
      return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
    }

    if (link?.deliveryStatus === 'failed' && link.channelMetadata?.lastError === 'delivery_outcome_unknown' && !input.acceptedDelivery) {
      return { status: 'not_due', messageId: message.id, channelLinkId: link.id }
    }

    const routing = await resolveOutboundRouting(em, { message, link, scope: dscope })
    if (!routing) return NO_THREAD_MAPPING_RESULT
    const { mapping, channel } = routing
    const acceptedDelivery = input.acceptedDelivery
    if (acceptedDelivery) {
      if (
        acceptedDelivery.messageId !== message.id ||
        link?.id !== acceptedDelivery.channelLinkId ||
        channel.id !== acceptedDelivery.channelId
      ) {
        return NO_THREAD_MAPPING_RESULT
      }
      return persistAcceptedDelivery(em, { message, link, mapping, channel, scope: dscope, receipt: acceptedDelivery })
    }

    if (!channel.isActive) {
      throw new Error(`[internal] Channel ${mapping.channelId} is inactive; refusing to deliver outbound`)
    }

    const deliveryDisabled = isChannelEmailDeliveryDisabled(channel)
    const adapter = deliveryDisabled
      ? undefined
      : (ctx.container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry).get(channel.providerKey)
    if (!adapter && !deliveryDisabled) {
      throw new Error(
        `[internal] No ChannelAdapter registered for providerKey '${channel.providerKey}'. ` +
          'Check that the provider package is enabled in modules.ts.',
      )
    }

    if (!link) {
      link = em.create(MessageChannelLink, {
        messageId: message.id,
        externalParticipantId: input.externalParticipantId ?? null,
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
        // reach here. The partial unique index on `(message_id)` for a joint
        // link, or `(message_id, external_participant_id)` for a separate one, rejects the
        // loser with a 23505. Defer to the winning job — re-read its link on a
        // fresh fork and report `already_delivered` — instead of re-invoking the
        // adapter (double send) or letting the raw error dead-letter the job.
        if (isUniqueViolation(flushErr)) {
          const winner = await findOneWithDecryption(em.fork(), MessageChannelLink, linkFilter, undefined, dscope)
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

    // Participants are the source of truth for addressing: one for a separate
    // link, all still-pending ones for a joint link. The claim pushes their
    // `next_attempt_at` past a lock window so a retry-tick duplicate cannot send
    // twice. Legacy messages without status-bearing participant rows keep the
    // recipients stored on the link.
    const participantScope = {
      messageId: message.id,
      tenantId: input.scope.tenantId,
      organizationId: input.scope.organizationId ?? null,
    }
    const linkParticipantFilter = {
      ...participantScope,
      ...(link.externalParticipantId ? { id: link.externalParticipantId } : {}),
    }
    const claimNow = new Date()
    const claimUntil = new Date(claimNow.getTime() + PARTICIPANT_CLAIM_LOCK_MS)
    const claimedCount = await em.nativeUpdate(
      MessageExternalParticipant,
      {
        ...linkParticipantFilter,
        deliveryStatus: 'pending',
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: claimNow } }],
      },
      { nextAttemptAt: claimUntil },
    )
    const claimedUntil = claimedCount > 0 ? claimUntil : null
    if (!claimedUntil && (await em.count(MessageExternalParticipant, { ...linkParticipantFilter, deliveryStatus: { $ne: null } })) > 0) {
      return { status: 'not_due', messageId: message.id, channelLinkId: link.id }
    }
    const participants = await findWithDecryption(
      em,
      MessageExternalParticipant,
      claimedUntil ? { ...linkParticipantFilter, deliveryStatus: 'pending', nextAttemptAt: claimedUntil } : linkParticipantFilter,
      { orderBy: { createdAt: 'asc' } },
      dscope,
    )
    const participantAddresses = (role: MessageExternalParticipant['role']) =>
      participants.filter((participant) => participant.role === role).map((participant) => participant.email)
    const participantRouting = participants.length > 0
      ? { to: participantAddresses('to'), cc: participantAddresses('cc'), bcc: participantAddresses('bcc') }
      : null

    if (!adapter || (adapter.channelScope === 'tenant' && channel.userId)) {
      const { lastErrorMetadata: _lastErrorMetadata, ...previousMetadata } = omitDeliveryClaim(link.channelMetadata ?? undefined)
      const error = !adapter ? 'email_delivery_disabled' : 'provider_is_tenant_scoped'
      const deliveryFailureId = participants.length ? randomUUID() : undefined
      const disabledMetadata = {
        ...previousMetadata,
        deliveryFailureId,
        lastError: error,
        lastErrorAt: new Date().toISOString(),
        transient: false,
        requiresReauth: false,
      }
      const recorded = await recordClaimedDeliveryFailure(em, {
        linkId: link.id,
        scope: dscope,
        claimToken: null,
        metadata: disabledMetadata,
      })
      if (!recorded) return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
      link.deliveryStatus = 'failed'
      link.channelMetadata = disabledMetadata
      const settlement = participants.length > 0
        ? { failed: participants.map((participant) => ({ id: participant.id, error })) }
        : null
      if (settlement) {
        await settleExternalParticipants(em, participantScope, settlement, { claimedUntil })
        await recordExternalDeliverySummary(em, participantScope, { error })
      }
      const failure = {
        messageId: message.id,
        channelLinkId: link.id,
        providerKey: channel.providerKey,
        error,
        transient: false,
      }
      await emitCommunicationChannelsEvent(
        'communication_channels.message.delivery_failed',
        {
          ...failure,
          conversationId: mapping.externalConversationId,
          channelId: channel.id,
          channelType: channel.channelType,
          status: null,
          retryScheduled: false,
          deliveryFailureId,
          ...dscope,
        },
        { persistent: true },
      )
      return {
        status: 'failed',
        ...failure,
        requiresReauth: false,
        ...(settlement ? { participantDelivery: { nextAttemptAt: null } } : {}),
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
          (await resolveChannelCredentials(credentialsService, channel, credentialsScope)) ?? {}
      } catch (error) {
        if (isEncryptionUnavailableError(error) || isCredentialsKeyUnavailableError(error)) {
          throw error
        }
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
        credentialsRef: channel.credentialsRef,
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

    let failedSendResult: SendMessageResult | undefined
    let activeClaimToken: string | null = null
    // (5) + (6) Convert + send.
    let converted: ChannelNativeContent
    let sendResult: SendMessageResult
    let participantOutcome: { sent: MessageExternalParticipant[]; rejected: MessageExternalParticipant[] }
    try {
      const outboundPayload = (link.channelPayload as Record<string, unknown> | null) ?? {}
      const outboundHtml = typeof outboundPayload.html === 'string' ? outboundPayload.html : null
      const outboundText = typeof outboundPayload.text === 'string' ? outboundPayload.text : null
      let outboundBody = outboundHtml ?? outboundText ?? message.body ?? ''
      const outboundBodyFormat = outboundHtml
        ? 'html'
        : ((message.bodyFormat as 'text' | 'markdown' | 'html') ?? 'text')

      const { lastErrorMetadata: _lastErrorMetadata, ...storedMetadata } = omitDeliveryClaim(link.channelMetadata ?? undefined)
      let baseMetadata = storedMetadata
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
      // Recheck attachment access as the employee who composed the message.
      const storedAttachments = readStoredOutboundAttachments(baseMetadata)
      if (storedAttachments.length && !channel.userId) {
        throw new OutboundAttachmentDeliveryError('attachment_unavailable')
      }
      const attachments = storedAttachments.length
        ? await loadOutboundAttachments({
            container: ctx.container,
            scope: {
              userId: message.senderUserId,
              tenantId: input.scope.tenantId,
              organizationId: input.scope.organizationId ?? null,
            },
            stored: storedAttachments,
            capabilities: adapter.capabilities,
          })
        : undefined
      // Authoritative delivery-time outbound policy check (fresh DB state,
      // immediately before converting/sending to the external provider).
      const storedRequiredPolicyIds = Array.isArray(baseMetadata.outboundRequiredPolicyIds)
        ? baseMetadata.outboundRequiredPolicyIds.filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          )
        : []
      if (hasOutboundPoliciesToEvaluate(storedRequiredPolicyIds)) {
        const readEmailList = (value: unknown): string[] =>
          Array.isArray(value)
            ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            : typeof value === 'string' && value.trim().length > 0
              ? [value]
              : []
        const toList = readEmailList(baseMetadata.to)
        const ccList = readEmailList(baseMetadata.cc)
        const bccList = readEmailList(baseMetadata.bcc)
        const effectiveTo =
          toList.length > 0
            ? toList
            : channel.channelType === 'email' && typeof message.externalEmail === 'string' && message.externalEmail.trim().length > 0
              ? [message.externalEmail]
              : []

        const storedPolicyContext =
          baseMetadata.outboundPolicyContext && typeof baseMetadata.outboundPolicyContext === 'object'
            ? (baseMetadata.outboundPolicyContext as Partial<OutboundPolicyContext>)
            : null
        const personIdSet = new Set<string>()
        const addPersonId = (candidate: unknown) => {
          if (typeof candidate === 'string' && candidate.trim().length > 0) {
            personIdSet.add(candidate.trim())
          }
        }
        addPersonId(baseMetadata.crmPersonId)
        addPersonId(storedPolicyContext?.personId)
        if (Array.isArray(storedPolicyContext?.personIds)) {
          for (const pid of storedPolicyContext.personIds) addPersonId(pid)
        }

        const conversation = await findOneWithDecryption(
          em,
          ExternalConversation,
          {
            id: mapping.externalConversationId,
            tenantId: input.scope.tenantId,
            organizationId: input.scope.organizationId ?? null,
          },
          undefined,
          dscope,
        )
        addPersonId(conversation?.contactPersonId)

        const messageObjects = await em.find(MessageObject, { messageId: message.id })
        const requiredObjects = storedRequiredPolicyIds.length && Array.isArray(storedPolicyContext?.objects)
          ? storedPolicyContext.objects
          : []
        const stopOnReplySince = storedPolicyContext?.stopOnReplySince
        const policyDecision = await evaluateOutboundPolicies({
          tenantId: input.scope.tenantId,
          organizationId: input.scope.organizationId ?? null,
          messageId: message.id,
          ...(stopOnReplySince !== undefined ? { senderUserId: message.senderUserId } : {}),
          channel: channel.channelType,
          recipients: normalizeOutboundRecipients(participantRouting ?? { to: effectiveTo, cc: ccList, bcc: bccList }),
          requiredPolicyIds: storedRequiredPolicyIds,
          policyContext: {
            version: 1,
            channel: channel.channelType,
            ...(requiredObjects.length || stopOnReplySince !== undefined ? { personId: storedPolicyContext?.personId } : {}),
            ...(stopOnReplySince !== undefined ? { stopOnReplySince } : {}),
            personIds: Array.from(personIdSet),
            objects: [
              ...requiredObjects,
              ...messageObjects.map((obj) => ({
                entityModule: obj.entityModule,
                entityType: obj.entityType,
                entityId: obj.entityId,
              })),
            ],
          },
          container: ctx.container,
        })
        if (!policyDecision.allowed) {
          const reasonCode =
            policyDecision.reasonCode === 'ALLOWED' ? 'POLICY_UNAVAILABLE' : policyDecision.reasonCode
          const denialMessage = policyDecision.errorMessage ?? defaultOutboundDenialMessage(reasonCode)
          const { lastErrorMetadata: _ignoredErrorMeta, ...previousMetadata } = omitDeliveryClaim(link.channelMetadata ?? undefined)
          const deniedMetadata = {
            ...previousMetadata,
            deliveryFailureId: participants.length ? randomUUID() : undefined,
            lastError: denialMessage,
            lastErrorAt: new Date().toISOString(),
            transient: false,
            requiresReauth: false,
            policyDenied: true,
            policyReasonCode: reasonCode,
            policyDecisionRefs: policyDecision.decisionRefs,
          }
          const denialRecorded = await recordClaimedDeliveryFailure(em, {
            linkId: link.id,
            scope: dscope,
            claimToken: activeClaimToken,
            metadata: deniedMetadata,
          })
          if (!denialRecorded) {
            return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
          }
          link.deliveryStatus = 'failed'
          link.channelMetadata = deniedMetadata
          if (participants.length) {
            await settleExternalParticipants(em, participantScope, {
              failed: participants.map(({ id }) => ({ id, error: denialMessage })),
            }, { claimedUntil })
            await recordExternalDeliverySummary(em, participantScope, { error: denialMessage })
          }

          try {
            await integrationLog?.warn?.({
              integrationId: `channel_${channel.providerKey}`,
              tenantId: input.scope.tenantId,
              organizationId: input.scope.organizationId ?? null,
              channelId: channel.id,
              messageId: message.id,
              transient: false,
              reasonCode,
              message: denialMessage,
            })
          } catch {
            // best-effort logging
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
              transient: false,
              retryScheduled: false,
              deliveryFailureId: deniedMetadata.deliveryFailureId,
              error: denialMessage,
              status: 409,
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
            error: denialMessage,
            transient: false,
            requiresReauth: false,
          }
        }
      }

      converted = await adapter.convertOutbound({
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
          ...(participantRouting ?? {}),
          references: mergedReferences,
          ...(threadToken ? { omThreadToken: threadToken } : {}),
          ...(replyToExternalId ? { replyToExternalId } : {}),
        },
      })

      // Atomically claim the pending/failed link before invoking the provider so
      // concurrent redeliveries of the same job cannot both send the email or
      // overwrite the winning delivery's message identifiers.
      const claimToken = randomUUID()
      const claimed = await claimOutboundDeliveryLink(em, {
        linkId: link.id,
        scope: dscope,
        claimToken,
      })
      if (!claimed) {
        return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
      }
      activeClaimToken = claimToken

      // NOTE — at-least-once delivery (accepted v1 semantics). This provider
      // send is a non-transactional external side effect. The terminal-status
      // short-circuit above and the per-link partial unique indexes
      // prevent duplicate link records and re-sends after a *completed*
      // delivery, but if the process crashes in the narrow window between this
      // call returning and recording the accepted outcome, the link stays `pending`
      // and a worker retry re-invokes the adapter — the recipient may receive a
      // duplicate. This is deliberate: email providers (Gmail/SMTP) expose no
      // idempotent-send key nor a reliable "did message X send?" query, so
      // re-sending is preferred over risking a dropped message.
      sendResult = await sendAdapterMessageWithTimeout(
        adapter,
        {
          conversationId: mapping.externalThreadRef,
          content: converted.content,
          credentials,
          scope: {
            tenantId: input.scope.tenantId,
            organizationId: channel.organizationId ?? input.scope.tenantId,
          },
          metadata: isProviderNativeChannel ? { ...converted.metadata, deliveryId: link.id } : converted.metadata,
        },
        resolveChannelSendTimeoutMs(),
      )

      const resultMetadata = sendResult.metadata as Record<string, unknown> | undefined
      participantOutcome = splitParticipantsByDeliveryResult(participants, resultMetadata)
      // A partial rejection (SMTP/IMAP report the accepted/rejected split) is a
      // send: the accepted participants got the mail, only the rejected ones fail.
      const partiallyAccepted =
        sendResult.status === 'failed' && addressSet(resultMetadata?.accepted).size > 0 && participantOutcome.sent.length > 0
      if (sendResult.status === 'failed' && !partiallyAccepted) {
        failedSendResult = sendResult
        throw Object.assign(new Error(sendResult.error ?? `Adapter '${adapter.providerKey}' reported send failure`), {
          ...(sendResult.transient !== undefined ? { transient: sendResult.transient } : {}),
          ...(sendResult.retryAt ? { retryAt: sendResult.retryAt } : {}),
        })
      }
    } catch (sendErr) {
      // (8) Failure path — classify, persist, emit, return.
      const classification = classifyOutboundError(sendErr)
      const requiresReauth = isReauthError(classification)
      const providerRetryAt = (sendErr as { retryAt?: unknown } | null)?.retryAt
      const retryAt = providerRetryAt instanceof Date && Number.isFinite(providerRetryAt.getTime()) ? providerRetryAt : undefined
      let settlement: ExternalParticipantSettlement | null = null
      if (participants.length > 0) {
        const rejected = addressSet(failedSendResult?.metadata?.rejected)
        const temporary = failedSendResult?.metadata?.rejectedTransient
        if (Array.isArray(temporary) && participants.every((participant) => rejected.has(participant.email.trim().toLowerCase()))) {
          settlement = planRejectedParticipants(participants, {
            error: classification.message,
            transientAddresses: addressSet(temporary),
            messageSentAt: message.sentAt ?? null,
            retryAt,
            delayMs: input.transientRetryDelayMs,
          })
        } else {
          settlement = planParticipantFailure(participants.map((participant) => participant.id), {
            error: classification.message,
            transient: classification.transient,
            requiresReauth,
            forcedRefresh: Boolean(input.forceCredentialRefresh),
            messageSentAt: message.sentAt ?? null,
            retryAt,
            delayMs: input.transientRetryDelayMs,
          })
        }
      }
      const retries = settlement?.retry ?? []
      const retryScheduled = settlement
        ? retries.length > 0
        : (requiresReauth && !input.forceCredentialRefresh) || (classification.transient && input.transientRetryDelayMs != null)
      const nextDeliveryStatus: 'pending' | 'failed' = retries.length > 0 ? 'pending' : 'failed'
      const { lastErrorMetadata: _lastErrorMetadata, ...previousMetadata } = omitDeliveryClaim(link.channelMetadata ?? undefined)
      const externalMessageId = stringOrUndefined(failedSendResult?.externalMessageId)
      const messageId = stripBrackets(stringOrUndefined(failedSendResult?.metadata?.messageId) ?? externalMessageId)
      const nextFailureMetadata = {
        ...previousMetadata,
        ...(settlement && !retryScheduled ? { deliveryFailureId: randomUUID() } : {}),
        ...(failedSendResult?.metadata ? { lastErrorMetadata: omitTransportDetails(failedSendResult.metadata) } : {}),
        ...(externalMessageId ? { externalMessageId } : {}),
        ...(messageId ? { messageId } : {}),
        lastError: classification.message,
        lastErrorAt: new Date().toISOString(),
        transient: classification.transient,
        requiresReauth,
      }
      const failureRecorded = await recordClaimedDeliveryFailure(em, {
        linkId: link.id,
        scope: dscope,
        claimToken: activeClaimToken,
        metadata: nextFailureMetadata,
        deliveryStatus: nextDeliveryStatus,
      })
      if (!failureRecorded) {
        return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
      }
      // A 401 / invalid_grant means the stored credentials are dead and no
      // retry will help — flip the channel to `requires_reauth` (mirrors the
      // inbound poll path) so the operator gets a reconnect signal instead of
      // silently-failing sends. A later successful send self-heals back to
      // `connected` (see the success path above). Flush before updating the
      // in-memory link so this flush cannot overwrite a racing retry's claim.
      if (requiresReauth) {
        bumpChannelLifecycleGeneration(channel, { status: 'requires_reauth' })
        await em.flush()
      }
      link.deliveryStatus = nextDeliveryStatus
      link.channelMetadata = nextFailureMetadata

      if (settlement) {
        await settleExternalParticipants(em, participantScope, settlement, { claimedUntil })
        if (retries.length === 0) {
          await recordExternalDeliverySummary(em, participantScope, { error: classification.message })
        } else {
          await ensureMessagesEmailRetrySchedule(ctx.container, {
            tenantId: input.scope.tenantId,
            organizationId: input.scope.organizationId ?? null,
          })
        }
      }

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
          retryScheduled,
          deliveryFailureId: retryScheduled ? undefined : nextFailureMetadata.deliveryFailureId,
          partial: Boolean(link.externalMessageId),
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
        ...(!settlement && retryAt ? { retryAt: retryAt.toISOString() } : {}),
        ...(settlement
          ? {
              participantDelivery: {
                nextAttemptAt: retries.length > 0
                  ? new Date(Math.min(...retries.map((entry) => entry.nextAttemptAt.getTime()))).toISOString()
                  : null,
              },
            }
          : {}),
      }
    }

    const providerMessageId = stringOrUndefined(sendResult.metadata?.providerMessageId)
    const rejectionSettlement = planRejectedParticipants(participantOutcome.rejected, {
      error: (sendResult.error ?? 'Rejected by the mail server').slice(0, MAX_RECEIPT_PARTICIPANT_ERROR_LENGTH),
      transientAddresses: addressSet((sendResult.metadata as Record<string, unknown> | undefined)?.rejectedTransient),
      messageSentAt: message.sentAt ?? null,
      retryAt: sendResult.retryAt,
      delayMs: input.transientRetryDelayMs,
    })
    const receipt: AcceptedOutboundDelivery = {
      messageId: message.id,
      channelLinkId: link.id,
      channelId: channel.id,
      // A partially accepted send (status `failed`) reaches this point as a send. While a
      // temporarily refused recipient awaits its retry the link stays pending, so the
      // retry tick can deliver to that recipient alone through this link.
      status: rejectionSettlement.retry?.length
        ? 'pending'
        : sendResult.status === 'queued' ? 'queued' : 'sent',
      externalMessageId: sendResult.externalMessageId,
      ...(providerMessageId ? { providerMessageId } : {}),
      providerConversationId: stringOrUndefined(sendResult.conversationId),
      // Gmail reports the Message-ID it actually sent. Other transports may
      // supply it during conversion or use it as the external ID.
      messageIdHeader: stripBrackets(
        stringOrUndefined(sendResult.metadata?.messageId) ??
          stringOrUndefined(converted.metadata?.messageId) ??
          sendResult.externalMessageId,
      ),
      providerTimestamp: new Date().toISOString(),
      ...(participantRouting
        ? {
            participants: {
              claimedUntil: claimedUntil ? claimedUntil.toISOString() : null,
              to: participantRouting.to,
              cc: participantRouting.cc,
              sent: participantOutcome.sent.map((participant) => participant.id),
              failed: rejectionSettlement.failed ?? [],
              retry: (rejectionSettlement.retry ?? []).map((entry) => ({
                ...entry,
                nextAttemptAt: entry.nextAttemptAt.toISOString(),
              })),
            },
          }
        : {}),
    }
    return persistAcceptedDelivery(em, {
      message, link, mapping, channel, scope: dscope, receipt, convertedMetadata: converted.metadata,
    })
  },
}

/**
 * Participant outcome of a failed link delivery. A reauth failure is retried once
 * right away (the worker forces a credential refresh) and fails every participant
 * once that refresh did not help; a transient failure waits for the provider's
 * retry time or the delay, inside the delivery window; anything else fails.
 */
export function planParticipantFailure(
  participantIds: string[],
  failure: {
    error: string
    transient: boolean
    requiresReauth: boolean
    forcedRefresh: boolean
    messageSentAt: Date | null
    retryAt?: Date
    delayMs?: number
  },
  now: Date = new Date(),
): ExternalParticipantSettlement {
  const failAll = (error: string): ExternalParticipantSettlement => ({ failed: participantIds.map((id) => ({ id, error })) })
  if (failure.requiresReauth) {
    return failure.forcedRefresh
      ? failAll(failure.error)
      : { retry: participantIds.map((id) => ({ id, error: failure.error, nextAttemptAt: now })) }
  }
  if (!failure.transient) return failAll(failure.error)
  const plan = planTransientRetry({ messageSentAt: failure.messageSentAt, retryAt: failure.retryAt, delayMs: failure.delayMs, now })
  if ('expired' in plan) return failAll(DELIVERY_WINDOW_EXCEEDED_ERROR)
  return { retry: participantIds.map((id) => ({ id, error: failure.error, nextAttemptAt: plan.nextAttemptAt })) }
}

/**
 * Outcome of recipients a send did not reach. A recipient the
 * relay refused temporarily (SMTP 4xx, reported in `metadata.rejectedTransient`) is
 * retried inside the delivery window; every other rejection is final.
 */
export function planRejectedParticipants(
  rejected: Array<{ id: string; email: string }>,
  context: { error: string; transientAddresses: Set<string>; messageSentAt: Date | null; retryAt?: Date; delayMs?: number },
  now: Date = new Date(),
): Pick<ExternalParticipantSettlement, 'failed' | 'retry'> {
  const isTransient = (participant: { email: string }) => context.transientAddresses.has(participant.email.trim().toLowerCase())
  const permanent = rejected.filter((participant) => !isTransient(participant))
  const transient = rejected.filter(isTransient)
  const transientPlan = transient.length > 0
    ? planParticipantFailure(
      transient.map((participant) => participant.id),
      {
        error: context.error,
        transient: true,
        requiresReauth: false,
        forcedRefresh: false,
        messageSentAt: context.messageSentAt,
        retryAt: context.retryAt,
        delayMs: context.delayMs,
      },
      now,
    )
    : {}
  return {
    failed: [...permanent.map((participant) => ({ id: participant.id, error: context.error })), ...(transientPlan.failed ?? [])],
    ...(transientPlan.retry?.length ? { retry: transientPlan.retry } : {}),
  }
}

type AcceptedDeliveryContext = {
  message: Message
  link: MessageChannelLink
  mapping: ChannelThreadMapping
  channel: CommunicationChannel
  scope: DeliverOutboundMessageInput['scope']
  receipt: AcceptedOutboundDelivery
  convertedMetadata?: Record<string, unknown>
}

function applyAcceptedDelivery(
  link: MessageChannelLink,
  channel: CommunicationChannel,
  receipt: AcceptedOutboundDelivery,
  externalRowId: string,
  convertedMetadata: Record<string, unknown> | undefined,
): void {
  // A successful send proves the credentials are valid — clear any prior
  // `requires_reauth` / `error` state so a recovered channel doesn't keep
  // showing a stale reconnect banner (e.g. after a forced-refresh retry).
  if (channel.status === 'requires_reauth' || channel.status === 'error') {
    bumpChannelLifecycleGeneration(channel, { status: 'connected' })
  }
  const { providerConversationId, providerMessageId, participants } = receipt
  const previousDelivery = link.externalMessageId ? link.channelMetadata : null
  link.deliveryStatus = receipt.status
  link.externalMessageId = externalRowId
  // The actual per-link to/cc stay on the link as a snapshot for the CRM
  // enricher (`toAddresses`/`ccAddresses`); bcc is never written back.
  const deliveredMetadata: Record<string, unknown> = {
    ...omitDeliveryClaim(link.channelMetadata ?? undefined),
    ...omitTransportDetails(convertedMetadata),
    ...(participants ? { to: previousDelivery?.to ?? participants.to, cc: previousDelivery?.cc ?? participants.cc } : {}),
    ...(participants?.failed.length ? { deliveryFailureId: externalRowId } : {}),
  }
  delete deliveredMetadata.lastErrorMetadata
  if (participants) delete deliveredMetadata.bcc
  link.channelMetadata = {
    ...deliveredMetadata,
    externalMessageId: receipt.externalMessageId,
    messageId: receipt.messageIdHeader,
    ...(providerMessageId ? { providerMessageId } : {}),
    ...(providerConversationId ? { providerConversationId } : {}),
  }
}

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

const EXTERNAL_MESSAGE_PROVIDER_ID_UNIQUE = 'external_messages_channel_external_uq'

type StoredCopyOutcome =
  | { outcome: 'recorded'; externalRowId: string }
  | { outcome: 'already_delivered' }
  | { outcome: 'not_attributed' }
  | { outcome: 'write_failed'; transient: boolean }

/**
 * After an accepted send whose success flush hit a unique violation, look for the
 * `ExternalMessage` row the provider's own copy of this message already occupies
 * under `(channelId, externalMessageId)` and record the delivery against it, in a
 * transaction on a fresh fork (the failed flush poisoned the caller's unit of work).
 * Returns `not_attributed` when the violation cannot be attributed to this message
 * (including a violation of another unique constraint), and `write_failed` with the
 * recovery's own transience when the recovery fails.
 *
 * The stored row and the link are locked before they are read, so overlapping
 * recoveries of the same provider copy run one after another: a later one sees the
 * link already delivered (`already_delivered`, no second `sent` event) or the row
 * already claimed by another outbound link. The row qualifies when it already
 * belongs to this link, or is the provider's inbound copy that no other outbound
 * link claimed. An empty provider id, an outbound row of another message, or an
 * inbound row another delivery claimed means the adapter reused an id, so
 * recording the delivery on it would attach this message to another one.
 */
async function recordDeliveryOnStoredProviderCopy(
  em: EntityManager,
  { link, channel, scope, receipt, convertedMetadata }: AcceptedDeliveryContext,
  persistErr: unknown,
): Promise<StoredCopyOutcome> {
  const attributes = { messageId: receipt.messageId, channelId: channel.id, channelLinkId: link.id }
  const notAttributed = { outcome: 'not_attributed' } as const
  const violatedConstraint = getUniqueViolationConstraint(persistErr)
  if (violatedConstraint && violatedConstraint !== EXTERNAL_MESSAGE_PROVIDER_ID_UNIQUE) {
    reportStoredCopyMiss('other_unique_constraint', { ...attributes, constraint: violatedConstraint }, persistErr)
    return notAttributed
  }
  if (!receipt.externalMessageId.trim()) {
    reportStoredCopyMiss('empty_provider_message_id', attributes, persistErr)
    return notAttributed
  }
  const lock = { lockMode: LockMode.PESSIMISTIC_WRITE } as const
  try {
    const outcome = await em.fork().transactional(async (tx): Promise<StoredCopyOutcome> => {
      // No organizationId filter: the unique key is per channel, so this finds
      // whichever row the violated index holds, whatever organization it carries.
      const storedCopy = await findOneWithDecryption(
        tx,
        ExternalMessage,
        { channelId: channel.id, externalMessageId: receipt.externalMessageId, tenantId: scope.tenantId },
        lock,
        scope,
      )
      if (!storedCopy) {
        reportStoredCopyMiss('no_stored_copy', attributes, persistErr)
        return notAttributed
      }
      const lockedLink = await findOneWithDecryption(
        tx,
        MessageChannelLink,
        { id: link.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
        lock,
        scope,
      )
      const freshChannel = await findOneWithDecryption(
        tx,
        CommunicationChannel,
        { id: channel.id, tenantId: scope.tenantId, deletedAt: null },
        undefined,
        scope,
      )
      if (!lockedLink || !freshChannel) {
        reportStoredCopyMiss('delivery_rows_missing', attributes, persistErr)
        return notAttributed
      }
      if (DELIVERED_LINK_STATUSES.includes(lockedLink.deliveryStatus)) return { outcome: 'already_delivered' }
      if (lockedLink.externalMessageId !== storedCopy.id) {
        const otherDelivery =
          storedCopy.direction === 'inbound'
            ? await findOneWithDecryption(
                tx,
                MessageChannelLink,
                {
                  externalMessageId: storedCopy.id,
                  direction: 'outbound',
                  id: { $ne: link.id },
                  tenantId: scope.tenantId,
                },
                undefined,
                scope,
              )
            : null
        if (storedCopy.direction !== 'inbound' || otherDelivery) {
          reportStoredCopyMiss('stored_row_of_other_message', attributes, persistErr)
          return notAttributed
        }
      }
      if (receipt.participants) {
        const participantScope = { messageId: receipt.messageId, tenantId: scope.tenantId, organizationId: scope.organizationId }
        await settleExternalParticipants(
          tx,
          participantScope,
          {
            sent: receipt.participants.sent,
            failed: receipt.participants.failed,
            retry: receipt.participants.retry.map((entry) => ({ ...entry, nextAttemptAt: new Date(entry.nextAttemptAt) })),
          },
          { claimedUntil: receipt.participants.claimedUntil ? new Date(receipt.participants.claimedUntil) : null },
        )
        await recordExternalDeliverySummary(tx, participantScope, { sentAt: new Date(receipt.providerTimestamp) })
      }
      applyAcceptedDelivery(lockedLink, freshChannel, receipt, storedCopy.id, convertedMetadata)
      await tx.flush()
      return { outcome: 'recorded', externalRowId: storedCopy.id }
    })
    if (outcome.outcome === 'recorded') {
      moduleLogger.info('provider copy of an outbound message was stored before its delivery, recorded the delivery on it', {
        ...attributes,
        externalMessageRowId: outcome.externalRowId,
      })
    }
    return outcome
  } catch (recoveryErr) {
    reportStoredCopyMiss('stored_copy_write_failed', attributes, recoveryErr)
    return { outcome: 'write_failed', transient: classifyOutboundError(recoveryErr).transient }
  }
}

async function persistAcceptedDelivery(
  em: EntityManager,
  context: AcceptedDeliveryContext,
): Promise<DeliverOutboundMessageResult> {
  const { message, link, mapping, channel, scope, receipt, convertedMetadata } = context
  // Pre-generate the ExternalMessage PK client-side. The PK uses
  // `defaultRaw: 'gen_random_uuid()'`, so a DB-generated ID is undefined
  // until after the INSERT returns — writing `link.externalMessageId =
  // deliveredExternalRowId` before the flush would silently persist NULL on the
  // link's FK. Mirrors the inbound ingest path (ingest-inbound-message.ts).
  let deliveredExternalRowId: string = randomUUID()
  const { providerConversationId, participants } = receipt
  try {
    await em.begin()
    const lockedLinks = await executeScopedSql<{ delivery_status: string }>(
      em,
      `SELECT delivery_status
         FROM message_channel_links
        WHERE id = ?::uuid
          AND tenant_id = ?::uuid
          AND ((?::uuid IS NULL AND organization_id IS NULL) OR organization_id = ?::uuid)
        FOR UPDATE`,
      [link.id, scope.tenantId, scope.organizationId, scope.organizationId],
    )
    const lockedStatus = Array.isArray(lockedLinks) ? lockedLinks[0]?.delivery_status : undefined
    if (lockedStatus && DELIVERED_LINK_STATUSES.includes(lockedStatus)) {
      await em.rollback()
      return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
    }
    if (participants) {
      const participantScope = { messageId: message.id, tenantId: scope.tenantId, organizationId: scope.organizationId }
      await settleExternalParticipants(
        em,
        participantScope,
        {
          sent: participants.sent,
          failed: participants.failed,
          retry: participants.retry.map((entry) => ({ ...entry, nextAttemptAt: new Date(entry.nextAttemptAt) })),
        },
        { claimedUntil: participants.claimedUntil ? new Date(participants.claimedUntil) : null },
      )
      await recordExternalDeliverySummary(em, participantScope, { sentAt: new Date(receipt.providerTimestamp) })
    }
    const externalMessage = em.create(ExternalMessage, {
      id: deliveredExternalRowId,
      channelId: channel.id,
      conversationId: mapping.externalConversationId,
      externalMessageId: receipt.externalMessageId,
      direction: 'outbound',
      senderIdentifier: null,
      senderDisplayName: null,
      providerTimestamp: new Date(receipt.providerTimestamp),
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    em.persist(externalMessage)
    applyAcceptedDelivery(link, channel, receipt, deliveredExternalRowId, convertedMetadata)
    await em.flush()
    await em.commit()
  } catch (error) {
    try {
      await em.rollback()
    } catch (rollbackErr) {
      reportTelemetryError(rollbackErr, {
        module: 'communication_channels',
        code: 'communication_channels.accepted_delivery_rollback_failed',
      })
      moduleLogger.warn('could not roll back accepted delivery persistence transaction', {
        messageId: message.id,
        channelLinkId: link.id,
        err: rollbackErr,
      })
    }
    // A unique violation on `external_messages_channel_external_uq` means the
    // provider's own copy of this message was stored first (an adapter whose
    // inbound feed returns the messages it sent, ingested before this flush).
    // Record the delivery against that stored row; retrying the insert cannot succeed.
    const storedCopy: StoredCopyOutcome = isUniqueViolation(error)
      ? await recordDeliveryOnStoredProviderCopy(em, context, error)
      : { outcome: 'not_attributed' }
    if (storedCopy.outcome === 'already_delivered') {
      return { status: 'already_delivered', messageId: message.id, channelLinkId: link.id }
    }
    if (storedCopy.outcome !== 'recorded') {
      const {
        providerMessageId: providerMessageIdSchema,
        providerConversationId: conversationIdSchema,
        messageIdHeader: messageIdHeaderSchema,
      } = acceptedOutboundDeliverySchema.shape
      const validated = acceptedOutboundDeliverySchema.safeParse({
        ...receipt,
        providerMessageId: providerMessageIdSchema.safeParse(receipt.providerMessageId).data,
        providerConversationId: conversationIdSchema.safeParse(receipt.providerConversationId).data,
        messageIdHeader: messageIdHeaderSchema.safeParse(receipt.messageIdHeader).data,
      })
      throw new AcceptedOutboundPersistenceError(
        validated.success ? validated.data : undefined,
        storedCopy.outcome === 'write_failed' ? storedCopy.transient : classifyOutboundError(error).transient,
      )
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
      providerConversationRef: providerConversationId,
      scope,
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

  try {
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
        retryScheduled: receipt.status === 'pending',
        deliveryFailureId: participants?.failed.length ? deliveredExternalRowId : link.channelMetadata?.deliveryFailureId,
        // #6095: same contract as the inbound path — the send time travels on
        // the event so consumers (the customers timeline) date their rows
        // from it instead of reading the ExternalMessage row across the
        // module boundary. ISO string because this event is persistent.
        providerTimestamp: receipt.providerTimestamp,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
      { persistent: true },
    )
  } catch {
    reportAcceptedOutboundFailure('sent_event', { messageId: message.id, channelLinkId: link.id })
  }

  return {
    status: 'delivered',
    messageId: message.id,
    channelLinkId: link.id,
    externalMessageId: deliveredExternalRowId,
    providerKey: channel.providerKey,
  }
}

registerCommand(deliverOutboundMessageCommand)

export default deliverOutboundMessageCommand
