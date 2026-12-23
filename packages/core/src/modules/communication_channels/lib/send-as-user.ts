import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isMessageComposerUploadRecordId,
  type MailboxComposePayload,
  type MailboxComposeTransaction,
} from '@open-mercato/shared/modules/messages/compose-payload'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  MessageChannelLink,
} from '../data/entities'
import { ChannelMutationBlockedError, guardOutboundCreate } from './mutation-guards'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from './queue'
import type { OutboundDeliveryPayload } from '../workers/outbound-delivery'
import {
  htmlToText,
  MAX_OUTBOUND_EMAIL_HTML_BODY_CHARS,
  MAX_OUTBOUND_EMAIL_PLAIN_BODY_CHARS,
} from './email-mime'
import type { ChannelAdapterRegistry } from './registry'
import {
  OUTBOUND_ATTACHMENTS_MAX_COUNT,
  OUTBOUND_ATTACHMENTS_METADATA_KEY,
  omitOutboundAttachments,
  parseOutboundAttachmentRefs,
  resolveAttachmentService,
  validateOutboundAttachments,
  type OutboundAttachmentRef,
  type StoredOutboundAttachment,
} from './outbound-attachments'
import { buildOutboundConversationRef } from './outbound-conversation-ref'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '../../messages/lib/messageSourceEntityTypes'
import {
  OUTBOUND_POLICY_DENIED_CODE,
  defaultOutboundDenialMessage,
  evaluateOutboundPolicies,
  hasOutboundPoliciesToEvaluate,
  normalizeOutboundRecipients,
  type OutboundPolicyContext,
  type OutboundPolicyRecipientDecision,
} from '../../messages/lib/outboundPolicy'

const logger = createLogger('communication_channels')
const OUTBOUND_REQUIRED_POLICY_IDS_METADATA_KEY = 'outboundRequiredPolicyIds'
const OUTBOUND_POLICY_CONTEXT_METADATA_KEY = 'outboundPolicyContext'

export const MAX_SEND_AS_USER_PLAIN_BODY_CHARS = MAX_OUTBOUND_EMAIL_PLAIN_BODY_CHARS
export const MAX_SEND_AS_USER_HTML_BODY_CHARS = MAX_OUTBOUND_EMAIL_HTML_BODY_CHARS

function omitHubOwnedMetadataKeys(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const sanitized = omitOutboundAttachments(metadata)
  const {
    [OUTBOUND_REQUIRED_POLICY_IDS_METADATA_KEY]: _ignoredPolicyIds,
    [OUTBOUND_POLICY_CONTEXT_METADATA_KEY]: _ignoredPolicyContext,
    ...rest
  } = sanitized
  return rest
}

export type SendAsUserActor = {
  userId: string
  tenantId: string
  organizationId: string | null
  /** Forwarded as the messages compose command `ctx.auth`. */
  auth?: unknown
}

export type SendAsUserOptions = {
  /** Trusted in-process policy for sending through another user's channel. */
  authorizeNonOwner?: (
    channel: Readonly<Pick<CommunicationChannel, 'id' | 'providerKey' | 'channelType'> & { userId: string }>,
    actor: Readonly<SendAsUserActor>,
  ) => boolean | Promise<boolean>
  /** Deliver an already-saved draft through the mailbox inside the draft's transaction. */
  draft?: { em: EntityManager; messageId: string; threadId: string }
}

export type SendAsUserInput = {
  userChannelId: string
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  body: { plain?: string; html?: string; bodyFormat?: 'text' | 'markdown' }
  inReplyTo?: string
  references?: string[]
  /**
   * Open Mercato `messages.message` id of the message being replied to. When
   * set, the composed message joins that message's thread (the messages module
   * derives `threadId` from the parent), so a CRM reply continues the existing
   * conversation instead of starting a new thread. Optional — omitted for new
   * threads.
   *
   * Not authorized here: the facade serves more than one surface, and each owns
   * what "may reply to" means. The caller MUST have established that the actor
   * can read this message under its own read rule before passing it.
   */
  parentMessageId?: string
  /**
   * Free-form metadata persisted on the resulting MessageChannelLink. Used by
   * downstream subscribers (e.g. the customers module's link-channel-message
   * subscriber) to anchor the sent message back to a CRM Person or honor a
   * caller-specified visibility flag. The hub does not interpret these keys,
   * except that it owns `outboundAttachments` and drops a caller-supplied value.
   */
  channelMetadata?: Record<string, unknown>
  /**
   * Files from the attachments module to send with the message. Each ref names
   * the record that owns the file; like `parentMessageId`, the caller MUST have
   * established that the actor can read that record. The hub checks the rest:
   * the adapter ships files (`fileSharing`), the file is readable in the
   * actor's tenant and organization and owned by `owner`, its type and size fit
   * the adapter. Only the refs are stored; the bytes are read at delivery.
   */
  attachments?: OutboundAttachmentRef[]
  composerPayload?: MailboxComposePayload
  /** Trusted outbound policy IDs required to approve delivery (hub-owned in channelMetadata). */
  requiredPolicyIds?: string[]
  /** Trusted outbound policy context persisted with the channel link for delivery-time re-checks. */
  policyContext?: OutboundPolicyContext
}

export type SendAsUserResult =
  | {
      ok: true
      messageId: string
      threadId: string
      channelId: string
      providerKey: string
      deliveryEnqueueStatus?: 'unconfirmed'
    }
  | {
      ok: false
      status: number
      error: string
      fieldErrors?: Record<string, string>
      code?: string
      reasonCode?: string
      recipients?: OutboundPolicyRecipientDecision[]
      headers?: Record<string, string>
    }

/**
 * In-process send-as-user facade.
 *
 * Validates ownership or explicit in-process authorization, composes the Message via the
 * messages module command, persists the outbound MessageChannelLink + thread
 * mapping, and enqueues delivery. Returns a discriminated result instead of an
 * HTTP Response so it can be invoked both by the `/send-as-user` route and by
 * other modules via DI (`container.resolve('communicationChannelsSendAsUser')`)
 * — no HTTP self-call required.
 */
export async function sendAsUser(
  container: AppContainer,
  actor: SendAsUserActor,
  input: SendAsUserInput,
  options?: SendAsUserOptions,
): Promise<SendAsUserResult> {
  if (!input.body.plain && !input.body.html) {
    const { t } = await resolveTranslations()
    return {
      ok: false,
      status: 422,
      error: t('communication_channels.errors.sendBodyRequired', 'Either body.plain or body.html is required'),
    }
  }
  if (typeof input.body.plain === 'string' && input.body.plain.length > MAX_SEND_AS_USER_PLAIN_BODY_CHARS) {
    const { t } = await resolveTranslations()
    const error = t(
      'communication_channels.errors.sendBodyTooLong',
      'Message body exceeds the maximum length of {max} characters.',
      { max: MAX_SEND_AS_USER_PLAIN_BODY_CHARS },
    )
    return { ok: false, status: 422, error, fieldErrors: { body: error } }
  }
  if (typeof input.body.html === 'string' && input.body.html.length > MAX_SEND_AS_USER_HTML_BODY_CHARS) {
    const { t } = await resolveTranslations()
    const error = t(
      'communication_channels.errors.sendBodyTooLong',
      'Message body exceeds the maximum length of {max} characters.',
      { max: MAX_SEND_AS_USER_HTML_BODY_CHARS },
    )
    return { ok: false, status: 422, error, fieldErrors: { body: error } }
  }
  // Re-validate here (not only in the HTTP route's zod schema) because this
  // facade is also reachable via DI; `input.to[0]` below would otherwise become
  // `undefined` for an empty recipient list.
  if (!Array.isArray(input.to) || input.to.length === 0) {
    const { t } = await resolveTranslations()
    return {
      ok: false,
      status: 422,
      error: t('communication_channels.errors.sendRecipientRequired', 'At least one recipient is required'),
    }
  }

  const draft = options?.draft
  const em = draft?.em ?? (container.resolve('em') as EntityManager).fork()
  if (draft && !getTransactionLifetime(em)) {
    throw new Error('[internal] Mailbox draft delivery requires the draft transaction')
  }
  const { tenantId } = actor
  const organizationId = actor.organizationId
  const dscope = { tenantId, organizationId }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    { id: input.userChannelId, tenantId, organizationId, deletedAt: null, ...(draft ? { channelType: 'email' } : {}) },
    undefined,
    dscope,
  )
  if (!channel) {
    const { t } = await resolveTranslations()
    return {
      ok: false,
      status: 404,
      error: t('communication_channels.detail.notFound', 'Channel not found'),
    }
  }
  const { id, userId, providerKey, channelType } = channel
  if (
    !userId ||
    (userId !== actor.userId &&
      (await options?.authorizeNonOwner?.({ id, userId, providerKey, channelType }, actor)) !== true)
  ) {
    const { t } = await resolveTranslations()
    return {
      ok: false,
      status: 403,
      error: t('communication_channels.errors.sendOwnChannel', 'You can only send through channels you own'),
    }
  }

  // Hub mutation guard: map known non-deliverable states (`requires_reauth`,
  // `disconnected`) to a 422 with field-level errors; other transitional states
  // fall through to the 409 below.
  try {
    await guardOutboundCreate(em, { channelId: channel.id, scope: dscope })
  } catch (err) {
    if (err instanceof ChannelMutationBlockedError) {
      return { ok: false, status: 422, error: err.message, fieldErrors: err.errors }
    }
    throw err
  }
  if (!channel.isActive || channel.status !== 'connected') {
    const { t } = await resolveTranslations()
    if (!channel.isActive) {
      return {
        ok: false,
        status: 409,
        error: t('communication_channels.errors.pollNowDisabled', 'Channel is disabled'),
      }
    }
    const statusKeys: Record<string, string> = {
      connected: 'communication_channels.status.connected',
      disconnected: 'communication_channels.status.disconnected',
      error: 'communication_channels.status.error',
      requires_reauth: 'communication_channels.status.requiresReauth',
    }
    const statusKey = statusKeys[channel.status]
    const statusLabel = statusKey ? t(statusKey, channel.status) : channel.status
    return {
      ok: false,
      status: 409,
      error: t(
        'communication_channels.errors.sendNotConnected',
        "Channel is in status '{status}' (not connected)",
        { status: statusLabel },
      ),
    }
  }

  // Re-parsed for the same reason as `to`: DI callers skip the route's schema.
  const uploads = input.composerPayload?.uploads
  let requestedAttachments = input.attachments
  if (uploads) {
    const { recordId } = uploads
    if (requestedAttachments?.length || !isMessageComposerUploadRecordId(recordId)) {
      return unavailableComposerAttachment()
    }
    const owner = { entityId: 'attachments:library', recordId }
    const ids = uploads.attachmentIds?.length
      ? uploads.attachmentIds
      : await listComposerAttachmentIds(container, owner, actor)
    if (!ids.length) return unavailableComposerAttachment()
    requestedAttachments = ids.map((attachmentId) => ({ kind: 'attachment', attachmentId, owner }))
  }

  const attachmentRefs = requestedAttachments === undefined ? [] : parseOutboundAttachmentRefs(requestedAttachments)
  if (!attachmentRefs) {
    const { t } = await resolveTranslations()
    return {
      ok: false,
      status: 422,
      error: t('communication_channels.errors.attachments.invalidReference', 'Select valid files to attach.'),
    }
  }

  let storedAttachments: StoredOutboundAttachment[] = []
  if (attachmentRefs.length) {
    const adapterRegistry = container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
    const adapter = adapterRegistry.get(channel.providerKey)
    if (!adapter) {
      const { t } = await resolveTranslations()
      return {
        ok: false,
        status: 409,
        error: t('communication_channels.errors.sendAdapterUnavailable', 'The provider for this channel is unavailable.'),
      }
    }
    const validation = await validateOutboundAttachments({
      container,
      scope: { userId: actor.userId, tenantId, organizationId },
      refs: attachmentRefs,
      capabilities: adapter.capabilities,
    })
    if (!validation.ok) {
      return { ok: false, status: validation.status, error: validation.error, code: validation.code }
    }
    storedAttachments = validation.stored
  }

  if (channel.channelType !== 'email') {
    const { t } = await resolveTranslations()
    const error = t(
      'communication_channels.errors.emailChannelRequired',
      'Select an email channel to send this message.',
    )
    return { ok: false, status: 422, error, fieldErrors: { userChannelId: error } }
  }

  const requiredPolicyIds = Array.isArray(input.requiredPolicyIds)
    ? Array.from(new Set(input.requiredPolicyIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
    : []
  const metadataPersonId =
    typeof input.channelMetadata?.crmPersonId === 'string' && input.channelMetadata.crmPersonId.trim().length > 0
      ? input.channelMetadata.crmPersonId.trim()
      : null
  const mergedPolicyContext: OutboundPolicyContext = {
    version: 1,
    channel: channel.channelType,
    ...(input.policyContext ?? {}),
    personId: input.policyContext?.personId ?? metadataPersonId,
    ...(input.composerPayload?.objects?.length
      ? {
          objects: input.composerPayload.objects.map((obj) => ({
            entityModule: obj.entityModule,
            entityType: obj.entityType,
            entityId: obj.entityId,
          })),
        }
      : {}),
  }

  if (hasOutboundPoliciesToEvaluate(requiredPolicyIds)) {
    const policyDecision = await evaluateOutboundPolicies({
      tenantId,
      organizationId,
      messageId: draft?.messageId ?? null,
      channel: channel.channelType,
      recipients: normalizeOutboundRecipients({ to: input.to, cc: input.cc, bcc: input.bcc }),
      requiredPolicyIds,
      policyContext: mergedPolicyContext,
      container,
    })
    if (!policyDecision.allowed) {
      const reasonCode = policyDecision.reasonCode === 'ALLOWED' ? 'POLICY_UNAVAILABLE' : policyDecision.reasonCode
      return {
        ok: false,
        status: 409,
        error: policyDecision.errorMessage ?? defaultOutboundDenialMessage(reasonCode),
        code: OUTBOUND_POLICY_DENIED_CODE,
        reasonCode,
        recipients: policyDecision.deniedRecipients ?? [],
      }
    }
  }

  // Create the Message via the messages module compose command. The outbound
  // subscriber picks it up via `messages.message.sent` and routes through the
  // adapter chain.
  const messageBody = input.body.plain ?? htmlToText(input.body.html ?? '')
  if (messageBody.length > MAX_SEND_AS_USER_PLAIN_BODY_CHARS) {
    const { t } = await resolveTranslations()
    const error = t(
      'communication_channels.errors.sendBodyTooLong',
      'Message body exceeds the maximum length of {max} characters.',
      { max: MAX_SEND_AS_USER_PLAIN_BODY_CHARS },
    )
    return { ok: false, status: 422, error, fieldErrors: { body: error } }
  }
  const composeInput = {
    type: `channel.${channel.providerKey}`,
    visibility: 'public' as const,
    sourceEntityType: SEND_AS_USER_SOURCE_ENTITY_TYPE,
    sourceEntityId: channel.id,
    externalEmail: input.to[0],
    externalEmailRecipients: [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])],
    recipients: [],
    subject: input.subject,
    body: messageBody,
    bodyFormat: input.body.bodyFormat === 'markdown' ? ('markdown' as const) : ('text' as const),
    priority: 'normal' as const,
    sendViaEmail: false,
    parentMessageId: input.parentMessageId,
    ...(input.composerPayload?.objects?.length
      ? {
          objects: input.composerPayload.objects,
          mailboxComposeMessageType: input.composerPayload.messageType ?? 'default',
        }
      : {}),
    ...(uploads
      ? {
          mailboxComposeUpload: {
            recordId: uploads.recordId,
            attachmentIds: storedAttachments.map((attachment) => attachment.attachmentId),
          },
        }
      : {}),
    isDraft: false,
    tenantId,
    organizationId,
    userId: actor.userId,
  }
  type ComposedMessage = { messageId: string; threadId: string }
  const compose = async (): Promise<ComposedMessage> => {
    const commandBus = container.resolve('commandBus') as CommandBus
    const context: CommandRuntimeContext & MailboxComposeTransaction = {
      container,
      auth: actor.auth as never,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: organizationId ? [organizationId] : null,
      ...(input.composerPayload
        ? {
            persistMailboxDelivery: async (transaction, message) => {
              channelLinkId = await persistOutboundLink(transaction, message)
            },
          }
        : {}),
    }
    const execution = await commandBus.execute<typeof composeInput, { id: string; threadId: string | null }>(
      'messages.messages.compose',
      {
        input: composeInput,
        ctx: context,
      },
    )
    return { messageId: execution.result.id, threadId: execution.result.threadId ?? execution.result.id }
  }

  // Persist the conversation, thread mapping, and channel link as one unit. The
  // conversation's id is DB-generated (`gen_random_uuid()`), so it must be
  // flushed before the mapping/link can reference it — hence the eager flushes
  // rather than `withAtomicFlush` (single trailing flush). `em.transactional`
  // wraps the whole sequence so a mid-way failure rolls back all three writes
  // instead of leaving an orphaned conversation row.
  let channelLinkId: string | undefined
  const persistOutboundLink = async (
    em: EntityManager,
    { messageId, threadId: messageThreadId }: ComposedMessage,
  ) => {
    const externalThreadRef = buildOutboundConversationRef(messageThreadId)
    const outgoingAttachments = uploads
      ? storedAttachments.map((attachment) => ({
          ...attachment,
          owner: { entityId: 'messages:message', recordId: messageId },
        }))
      : storedAttachments
    // A reply belongs to the conversation its parent lives in on this channel.
    // One logical thread can map to several provider conversations on the same
    // channel, so the thread alone cannot pick the right one.
    let conversation = input.parentMessageId
      ? await findParentConversation(em, {
          parentMessageId: input.parentMessageId,
          messageThreadId,
          channelId: channel.id,
          scope: dscope,
        })
      : null
    if (!conversation) {
      conversation = await findOneWithDecryption(
        em,
        ExternalConversation,
        {
          channelId: channel.id,
          externalConversationId: externalThreadRef,
          tenantId,
          organizationId,
        },
        undefined,
        dscope,
      )
    }
    if (!conversation) {
      // The thread may already be mapped on this channel under the provider's own
      // conversation id: an inbound thread, or an earlier send whose `outbound:`
      // placeholder was re-keyed by the delivery command. Reuse that conversation
      // so a follow-up send stays in it instead of opening a parallel one. When
      // the thread spans several conversations here, the oldest one wins.
      const threadMapping = await findOneWithDecryption(
        em,
        ChannelThreadMapping,
        {
          messageThreadId,
          channelId: channel.id,
          tenantId,
          organizationId,
        },
        { orderBy: { createdAt: 'asc' } },
        dscope,
      )
      if (threadMapping) {
        conversation = await findOneWithDecryption(
          em,
          ExternalConversation,
          {
            id: threadMapping.externalConversationId,
            channelId: channel.id,
            tenantId,
            organizationId,
          },
          undefined,
          dscope,
        )
      }
    }
    if (!conversation) {
      conversation = em.create(ExternalConversation, {
        channelId: channel.id,
        externalConversationId: externalThreadRef,
        subject: input.subject,
        assignedUserId: actor.userId,
        tenantId,
        organizationId,
        lastMessageAt: new Date(),
      })
      em.persist(conversation)
      await em.flush()
    } else {
      conversation.subject = conversation.subject ?? input.subject
      conversation.assignedUserId = conversation.assignedUserId ?? actor.userId
      conversation.lastMessageAt = new Date()
      // Flush the scalar updates BEFORE the ChannelThreadMapping lookup below: a
      // find/findOne on the same EntityManager between a scalar mutation and flush
      // can silently drop the pending UPDATE (core AGENTS.md → Entity Update Safety).
      await em.flush()
    }

    const existingMapping = await findOneWithDecryption(
      em,
      ChannelThreadMapping,
      {
        externalConversationId: conversation.id,
        tenantId,
        organizationId,
      },
      undefined,
      dscope,
    )
    if (!existingMapping) {
      const mapping = em.create(ChannelThreadMapping, {
        externalConversationId: conversation.id,
        messageThreadId,
        channelId: channel.id,
        providerKey: channel.providerKey,
        externalThreadRef,
        assignedUserId: actor.userId,
        tenantId,
        organizationId,
      })
      em.persist(mapping)
    }

    const channelLink = em.create(MessageChannelLink, {
      messageId,
      externalConversationId: conversation.id,
      providerKey: channel.providerKey,
      channelType: channel.channelType,
      direction: 'outbound',
      deliveryStatus: 'pending',
      channelPayload: {
        text: input.body.plain ?? messageBody,
        ...(input.body.html ? { html: input.body.html } : {}),
      },
      channelContentType: input.body.html ? 'text/html' : 'text/plain',
      channelMetadata: {
        // Caller-supplied pass-through metadata merged FIRST so the validated
        // routing fields below always win — a caller cannot override the
        // recipients/subject/threading headers via `channelMetadata`. The
        // attachment refs and outbound policy keys are hub-owned: caller-supplied
        // values are dropped so no ref can skip the checks above.
        ...omitHubOwnedMetadataKeys(input.channelMetadata),
        to: input.to,
        cc: input.cc ?? [],
        bcc: input.bcc ?? [],
        subject: input.subject,
        inReplyTo: input.inReplyTo ?? null,
        references: input.references ?? [],
        ...(requiredPolicyIds.length ? { [OUTBOUND_REQUIRED_POLICY_IDS_METADATA_KEY]: requiredPolicyIds } : {}),
        ...(requiredPolicyIds.length || mergedPolicyContext.personId || mergedPolicyContext.objects?.length
          ? { [OUTBOUND_POLICY_CONTEXT_METADATA_KEY]: mergedPolicyContext }
          : {}),
        ...(outgoingAttachments.length ? { [OUTBOUND_ATTACHMENTS_METADATA_KEY]: outgoingAttachments } : {}),
      },
      tenantId,
      organizationId,
    })
    em.persist(channelLink)
    await em.flush()
    return channelLink.id
  }

  if (draft) {
    const draftLinkId = await persistOutboundLink(em, draft)
    const deliveryJob: OutboundDeliveryPayload = { messageId: draft.messageId, scope: dscope, attempt: 1, draftLinkId }
    try {
      await getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.draftOutbound).enqueue(deliveryJob)
    } catch (error) {
      logger.error('Could not queue mailbox draft delivery', { err: error, messageId: draft.messageId })
      getTelemetryRuntime()?.reportError(error, {
        module: 'communication_channels',
        code: 'communication_channels.draft_delivery_enqueue_failed',
      })
      return { ok: false, status: 503, error: '[internal] Mailbox draft delivery queue unavailable' }
    }
    return {
      ok: true,
      messageId: draft.messageId,
      threadId: draft.threadId,
      channelId: channel.id,
      providerKey: channel.providerKey,
    }
  }

  let composed: ComposedMessage
  try {
    composed = await compose()
  } catch (err) {
    if (isCrudHttpError(err)) {
      return {
        ok: false,
        status: err.status,
        error: typeof err.body.error === 'string' ? err.body.error : err.message,
        ...('headers' in err && err.headers instanceof Headers
          ? { headers: Object.fromEntries(err.headers.entries()) }
          : {}),
      }
    }
    logger.error('communication_channels send-as-user compose failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'communication_channels', code: 'communication_channels.compose_failed' })
    return { ok: false, status: 500, error: '[internal] compose failed' }
  }
  if (!input.composerPayload) await em.transactional(() => persistOutboundLink(em, composed))

  const saved = { ok: true as const, ...composed, channelId: channel.id, providerKey: channel.providerKey }
  const deliveryJob: OutboundDeliveryPayload = { messageId: composed.messageId, scope: dscope, attempt: 1 }
  try {
    const queue = getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.outbound)
    await queue.enqueue(deliveryJob as unknown as Record<string, unknown>)
  } catch (err) {
    if (!input.composerPayload) throw err
    const attributes = {
      tenantId,
      organizationId: organizationId ?? undefined,
      channelId: channel.id,
      channelLinkId,
      messageId: composed.messageId,
    }
    logger.error('Mailbox delivery queue submission unconfirmed', { err, ...attributes })
    getTelemetryRuntime()?.reportError(err, {
      module: 'communication_channels',
      code: 'communication_channels.delivery_enqueue_unconfirmed',
      attributes,
    })
    return { ...saved, deliveryEnqueueStatus: 'unconfirmed' }
  }
  return saved
}

async function unavailableComposerAttachment(): Promise<SendAsUserResult> {
  const { t } = await resolveTranslations()
  return {
    ok: false,
    status: 422,
    code: 'attachment_not_found',
    error: t('communication_channels.errors.attachments.notFound', 'One of the attached files is not available.'),
  }
}

async function listComposerAttachmentIds(
  container: AppContainer,
  expectedOwner: { entityId: string; recordId: string },
  actor: SendAsUserActor,
): Promise<string[]> {
  const service = resolveAttachmentService(container)
  try {
    return await service?.listScopedOwnerAttachmentIds?.({
      auth: {
        sub: actor.userId,
        userId: actor.userId,
        tenantId: actor.tenantId,
        orgId: actor.organizationId,
      },
      expectedOwner,
      limit: OUTBOUND_ATTACHMENTS_MAX_COUNT + 1,
    }) ?? []
  } catch (error) {
    if (isCrudHttpError(error) && [401, 403, 404].includes(error.status)) return []
    throw error
  }
}

/**
 * The parent's conversation on this channel, but only when it is mapped to the
 * reply's own thread there: delivery resolves the mapping by thread and
 * conversation, so any other conversation would leave the reply undeliverable.
 */
async function findParentConversation(
  em: EntityManager,
  params: {
    parentMessageId: string
    messageThreadId: string
    channelId: string
    scope: { tenantId: string; organizationId: string | null }
  },
): Promise<ExternalConversation | null> {
  const { tenantId, organizationId } = params.scope
  const parentLink = await findOneWithDecryption(
    em,
    MessageChannelLink,
    { messageId: params.parentMessageId, tenantId, organizationId },
    undefined,
    params.scope,
  )
  if (!parentLink) return null
  const parentMapping = await findOneWithDecryption(
    em,
    ChannelThreadMapping,
    {
      externalConversationId: parentLink.externalConversationId,
      messageThreadId: params.messageThreadId,
      channelId: params.channelId,
      tenantId,
      organizationId,
    },
    undefined,
    params.scope,
  )
  if (!parentMapping) return null
  return findOneWithDecryption(
    em,
    ExternalConversation,
    { id: parentMapping.externalConversationId, channelId: params.channelId, tenantId, organizationId },
    undefined,
    params.scope,
  )
}

/** DI service type for cross-module callers (resolve `communicationChannelsSendAsUser`). */
export type SendAsUserService = typeof sendAsUser
