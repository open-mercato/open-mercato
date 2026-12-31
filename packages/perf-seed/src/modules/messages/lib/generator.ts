import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import {
  createRng,
  createSeedNamespace,
  hashSeed,
  parseAnchorDate,
  seedRecordId,
} from '@open-mercato/shared/lib/perfSeed'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import {
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
  SEND_AS_USER_SOURCE_ENTITY_TYPE,
} from '@open-mercato/core/modules/messages/lib/messageSourceEntityTypes'
import {
  BODY_SNIPPETS,
  CHANNEL_MODE_CYCLE,
  EXTERNAL_DELIVERY_ERRORS,
  EXTERNAL_DOMAINS,
  EXTERNAL_FIRST_NAMES,
  EXTERNAL_LAST_NAMES,
  MESSAGE_TYPE_CYCLE,
  OBJECT_ENTITY_SPECS,
  PRIORITY_CYCLE,
  REPLY_SNIPPETS,
  ROOT_STATUS_CYCLE,
  SUBJECT_KEYWORDS,
  SUBJECT_TOPICS,
  THREAD_BUCKET_CYCLE,
  UNIQUE_SUBJECT_PREFIX,
  type PerfProfile,
} from './profile'
import {
  MESSAGE_SEED_SUITE,
  MESSAGE_SEED_TABLES,
  type EmailDeliveryRoute,
  type ExternalParticipantDeliveryStatus,
  type ExternalParticipantRole,
  type GeneratedBatch,
  type GeneratorContext,
  type MessageBodyFormat,
  type MessageChannelMode,
  type MessageSeedTable,
  type PerfTier,
  type RecipientStatus,
  type RecipientType,
  type SqlRow,
  type ThreadBucket,
  type ThreadBundle,
  type ThreadPlan,
} from './types'

const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const RECIPIENT_STATUSES: readonly RecipientStatus[] = ['unread', 'read', 'archived', 'deleted']
const RECIPIENT_TYPES: readonly RecipientType[] = ['to', 'cc', 'bcc']
const EXTERNAL_DELIVERY_STATUSES: readonly ExternalParticipantDeliveryStatus[] = [
  'sent',
  'sent',
  'pending',
  'failed',
]

export function resolveThreadCount(profile: PerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(1, Math.round(profile.tierThreads[tier] * scale))
}

export function heavyOwnerCount(profile: PerfProfile, ownerCount: number): number {
  if (ownerCount <= 0) return 0
  return Math.max(1, Math.min(ownerCount, Math.round(ownerCount * profile.heavyOwnerRatio)))
}

export function namespaceFor(
  input: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>,
): string {
  return createSeedNamespace({
    suite: MESSAGE_SEED_SUITE,
    profile: input.profile.id,
    seed: input.seed,
    scope: input.scope,
  })
}

export function rootMessageIdForThread(
  input: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>,
  threadIndex: number,
): string {
  return seedRecordId(namespaceFor(input), 'message', threadIndex, 0)
}

export function emailWindowIdForThread(
  input: Pick<GeneratorContext, 'profile' | 'seed' | 'scope'>,
  threadIndex: number,
): string {
  return seedRecordId(namespaceFor(input), 'ext-email-window', threadIndex)
}

function emptyBatchRows(): Record<MessageSeedTable, SqlRow[]> {
  return {
    messages: [],
    message_recipients: [],
    message_channel_inbox_states: [],
    message_objects: [],
    message_access_tokens: [],
    message_confirmations: [],
    message_external_participants: [],
    message_external_recipient_days: [],
    message_external_email_windows: [],
  }
}

function pickSender(ctx: GeneratorContext, rng: ReturnType<typeof createRng>): string {
  const owners = ctx.refs.owners
  if (owners.length === 1) return owners[0]!
  const heavyCount = heavyOwnerCount(ctx.profile, owners.length)
  if (rng.chance(ctx.profile.heavyOwnerTrafficShare)) {
    return owners[rng.zipf(heavyCount, 1.15)]!
  }
  return owners[rng.int(0, owners.length - 1)]!
}

function pickDistinctRecipients(
  owners: readonly string[],
  senderUserId: string,
  count: number,
  rng: ReturnType<typeof createRng>,
): string[] {
  if (owners.length === 0) return []
  const candidates = owners.length > 1
    ? owners.filter((owner) => owner !== senderUserId)
    : [...owners]
  const pool = candidates.length > 0 ? candidates : [...owners]
  const target = Math.min(pool.length, Math.max(1, count))
  const indices = rng.distinctIndices(pool.length, target, () => rng.zipf(pool.length, 1.1))
  return indices.map((index) => pool[index]!)
}

function floorToUtcMinute(timestampMs: number): Date {
  return new Date(Math.floor(timestampMs / MS_PER_MINUTE) * MS_PER_MINUTE)
}

export function planThread(ctx: GeneratorContext, threadIndex: number): ThreadPlan {
  const namespace = namespaceFor(ctx)
  const rng = createRng(`${ctx.seed}|thread-plan|${ctx.profile.id}|${ctx.tier}|${threadIndex}`)
  const rootStatus = ROOT_STATUS_CYCLE[threadIndex % ROOT_STATUS_CYCLE.length]!
  const messageType = MESSAGE_TYPE_CYCLE[threadIndex % MESSAGE_TYPE_CYCLE.length]!
  const priority = PRIORITY_CYCLE[threadIndex % PRIORITY_CYCLE.length]!
  const rawChannelMode = CHANNEL_MODE_CYCLE[threadIndex % CHANNEL_MODE_CYCLE.length]!
  const channelMode: MessageChannelMode =
    messageType === 'messages.confirmation'
      ? (rawChannelMode === 'internal_with_email' ? 'internal_with_email' : 'internal')
      : rawChannelMode
  const visibility: 'public' | 'internal' =
    channelMode === 'public_outbound' || channelMode === 'public_inbound_channel'
      ? 'public'
      : 'internal'
  const bucket: ThreadBucket =
    rootStatus === 'sent'
      ? THREAD_BUCKET_CYCLE[threadIndex % THREAD_BUCKET_CYCLE.length]!
      : 'single'
  const range = ctx.profile.bucketRanges[bucket]
  const messageCount = bucket === 'single' ? 1 : rng.int(range.min, range.max)
  const rootMessageId = seedRecordId(namespace, 'message', threadIndex, 0)
  const threadId = rootStatus === 'sent' ? rootMessageId : null
  const senderUserId = pickSender(ctx, rng)
  const subjectTopic = SUBJECT_TOPICS[threadIndex % SUBJECT_TOPICS.length]!
  const subjectKeyword = SUBJECT_KEYWORDS[threadIndex % SUBJECT_KEYWORDS.length]!
  const uniqueToken =
    threadIndex % ctx.profile.uniqueTokenStride === 0
      ? `${UNIQUE_SUBJECT_PREFIX}${String(threadIndex).padStart(6, '0')}`
      : null
  const hasObjects =
    messageType === 'messages.defaultWithObjects'
    || (messageType === 'default' && threadIndex % 4 === 1)
  const hasActionData =
    messageType === 'messages.confirmation'
    || (messageType === 'default' && rootStatus === 'sent' && threadIndex % 6 === 0)
  const isConfirmed =
    messageType === 'messages.confirmation'
    && rootStatus === 'sent'
    && Math.floor(threadIndex / 5) % 2 === 0
  const hasAccessTokens =
    rootStatus === 'sent'
    && (channelMode === 'internal_with_email' || (channelMode === 'internal' && threadIndex % 5 === 0))
  const hasChannelInboxState = rootStatus === 'sent' && channelMode === 'public_inbound_channel'
  const hasExternalParticipants =
    channelMode === 'public_outbound' || channelMode === 'public_inbound_channel'

  let externalEmail: string | null = null
  let externalEmailPrefix: string | null = null
  let externalName: string | null = null
  if (hasExternalParticipants) {
    const firstName = EXTERNAL_FIRST_NAMES[threadIndex % EXTERNAL_FIRST_NAMES.length]!
    const lastName = EXTERNAL_LAST_NAMES[Math.floor(threadIndex / 2) % EXTERNAL_LAST_NAMES.length]!
    const domain = EXTERNAL_DOMAINS[threadIndex % EXTERNAL_DOMAINS.length]!
    externalName = `${firstName} ${lastName}`
    externalEmailPrefix = `${firstName.toLowerCase()}.${lastName.toLowerCase()}`
    externalEmail = `${externalEmailPrefix}+${rootMessageId.slice(0, 8)}@${domain}`
  }

  const isRecent = rootStatus === 'sent' && threadIndex % 5 === 0
  const isHot = rootStatus === 'sent' && (bucket === 'medium' || bucket === 'long')
  const emitsEmailWindow = threadIndex < ctx.profile.emailWindowLimit

  return {
    threadIndex,
    rootMessageId,
    threadId,
    messageType,
    rootStatus,
    priority,
    channelMode,
    visibility,
    bucket,
    messageCount,
    senderUserId,
    subjectTopic,
    subjectKeyword,
    uniqueToken,
    hasObjects,
    hasActionData,
    isConfirmed,
    hasAccessTokens,
    hasChannelInboxState,
    hasExternalParticipants,
    externalEmail,
    externalEmailPrefix,
    externalName,
    emitsEmailWindow,
    isRecent,
    isHot,
  }
}

export function buildThreadBundle(ctx: GeneratorContext, threadIndex: number): ThreadBundle {
  const plan = planThread(ctx, threadIndex)
  const namespace = namespaceFor(ctx)
  const rng = createRng(`${ctx.seed}|thread-rows|${ctx.profile.id}|${ctx.tier}|${threadIndex}`)
  const rows = emptyBatchRows()
  const anchorMs = ctx.anchor.getTime()
  const hashToken = ctx.hashToken ?? hashAuthToken

  const minAgeMs = plan.isRecent ? MS_PER_HOUR : ctx.profile.recentWindowDays * MS_PER_DAY
  const maxAgeMs = plan.isRecent
    ? ctx.profile.recentWindowDays * MS_PER_DAY
    : ctx.profile.historyWindowDays * MS_PER_DAY
  const rootAgeMs = Math.floor(rng.between(minAgeMs, Math.max(minAgeMs + MS_PER_HOUR, maxAgeMs)))
  const rootBaseMs = anchorMs - rootAgeMs

  const rootSubject = `${plan.subjectTopic} — ${plan.subjectKeyword} #${threadIndex + 1}${
    plan.uniqueToken ? ` [${plan.uniqueToken}]` : ''
  }`

  const threadRecipientCount =
    plan.channelMode === 'public_outbound'
      ? 0
      : plan.channelMode === 'public_inbound_channel'
        ? 1
        : rng.int(1, Math.min(3, ctx.refs.owners.length))
  const threadRecipients =
    threadRecipientCount > 0
      ? pickDistinctRecipients(ctx.refs.owners, plan.senderUserId, threadRecipientCount, rng)
      : []

  const participants = Array.from(new Set([plan.senderUserId, ...threadRecipients]))
  const maxReplySpanMs = Math.max(0, plan.messageCount - 1) * 4 * MS_PER_HOUR
  const effectiveRootBaseMs = Math.min(rootBaseMs, anchorMs - MS_PER_MINUTE - maxReplySpanMs)
  let elapsedMs = 0

  for (let ordinal = 0; ordinal < plan.messageCount; ordinal += 1) {
    const isRoot = ordinal === 0
    const messageId = isRoot
      ? plan.rootMessageId
      : seedRecordId(namespace, 'message', threadIndex, ordinal)
    const parentMessageId = isRoot
      ? null
      : seedRecordId(namespace, 'message', threadIndex, ordinal - 1)
    const status = isRoot ? plan.rootStatus : 'sent'
    const isDraft = status !== 'sent'
    if (!isRoot) {
      elapsedMs += rng.int(15 * MS_PER_MINUTE, 4 * MS_PER_HOUR)
    }
    const eventMs = Math.min(anchorMs - MS_PER_MINUTE, effectiveRootBaseMs + elapsedMs)
    const createdAt = new Date(eventMs)
    const sentAt = isDraft ? null : createdAt

    const scheduledAt =
      isRoot && (status === 'scheduled' || status === 'releasing')
        ? floorToUtcMinute(anchorMs + ((threadIndex % 72) + 1) * MS_PER_HOUR)
        : null
    const scheduledReleaseAttempts = status === 'releasing' ? 1 : 0

    const senderUserId =
      isRoot || participants.length <= 1
        ? plan.senderUserId
        : participants[ordinal % participants.length]!

    const messageRecipients =
      plan.channelMode === 'public_outbound'
        ? []
        : plan.channelMode === 'public_inbound_channel'
          ? threadRecipients
          : pickDistinctRecipients(
              participants.length > 1 ? participants : ctx.refs.owners,
              senderUserId,
              Math.max(1, threadRecipients.length),
              rng,
            )

    const bodyFormat: MessageBodyFormat = (threadIndex + ordinal) % 3 === 0 ? 'markdown' : 'text'
    const snippet = isRoot
      ? BODY_SNIPPETS[(threadIndex + ordinal) % BODY_SNIPPETS.length]!
      : REPLY_SNIPPETS[(threadIndex + ordinal) % REPLY_SNIPPETS.length]!
    const bodyText =
      bodyFormat === 'markdown'
        ? `## ${plan.subjectKeyword} Update\n\n${snippet}\n\n- Reference: thread-${threadIndex + 1}-msg-${ordinal + 1}\n- Priority: ${plan.priority}`
        : `${plan.subjectKeyword} update (thread ${threadIndex + 1}, message ${ordinal + 1}): ${snippet}`

    const subject = isRoot ? rootSubject : `Re: ${rootSubject}`

    let actionDataJson: string | null = null
    let actionResultJson: string | null = null
    let actionTaken: string | null = null
    let actionTakenByUserId: string | null = null
    let actionTakenAt: Date | null = null

    if (isRoot && plan.hasActionData) {
      if (plan.messageType === 'messages.confirmation') {
        // messages.confirmation receives its confirm action from message-types.ts defaultActions;
        // storing commandId in messages.action_data is forbidden by messageActionSchema.
        if (plan.isConfirmed) {
          actionTaken = 'confirmation'
          actionTakenByUserId = messageRecipients[0] ?? senderUserId
          actionTakenAt = new Date(Math.min(anchorMs, createdAt.getTime() + 30 * MS_PER_MINUTE))
          actionResultJson = JSON.stringify({
            confirmed: true,
            confirmedByUserId: actionTakenByUserId,
            confirmedAt: actionTakenAt.toISOString(),
          })
        }
      } else {
        actionDataJson = JSON.stringify({
          actions: [
            {
              id: 'acknowledge',
              label: 'Acknowledge',
              variant: 'default',
              icon: 'check',
              isTerminal: true,
            },
            {
              id: 'escalate',
              label: 'Escalate',
              variant: 'outline',
              icon: 'alert-triangle',
            },
          ],
          primaryActionId: 'acknowledge',
          expiresAt: new Date(anchorMs + 14 * MS_PER_DAY).toISOString(),
        })
        if (status === 'sent' && threadIndex % 12 === 0) {
          actionTaken = 'acknowledge'
          actionTakenByUserId = messageRecipients[0] ?? senderUserId
          actionTakenAt = new Date(Math.min(anchorMs, createdAt.getTime() + 45 * MS_PER_MINUTE))
          actionResultJson = JSON.stringify({
            acknowledged: true,
            actorUserId: actionTakenByUserId,
            acknowledgedAt: actionTakenAt.toISOString(),
          })
        }
      }
    }

    const sendViaEmail =
      plan.channelMode === 'public_outbound' || plan.channelMode === 'internal_with_email'
    const emailSendSeparately =
      plan.channelMode === 'public_outbound' && threadIndex % 6 === 0
    const emailDeliveryRoute: EmailDeliveryRoute | null =
      !isDraft && plan.channelMode === 'public_outbound'
        ? (threadIndex % 6 === 3 ? 'send_as_user' : 'system')
        : null
    const sourceEntityType =
      plan.channelMode === 'public_inbound_channel'
        ? EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
        : emailDeliveryRoute === 'send_as_user'
          ? SEND_AS_USER_SOURCE_ENTITY_TYPE
          : null
    const sourceEntityId = sourceEntityType
      ? seedRecordId(namespace, 'source-entity', threadIndex)
      : null
    const idempotencyKey =
      plan.channelMode === 'public_inbound_channel' || (isRoot && threadIndex % 4 === 0)
        ? `perf-msg-${messageId}`
        : null

    const senderChannelId =
      isDraft && plan.channelMode === 'public_outbound'
        ? seedRecordId(namespace, 'sender-channel', threadIndex % 4)
        : null
    const senderDeliveryOptionsJson =
      (isDraft && plan.channelMode === 'public_outbound') || emailDeliveryRoute === 'send_as_user'
        ? JSON.stringify({
            channelMetadata: {
              source: 'perf-seed',
              threadIndex,
              ordinal,
            },
            inReplyTo: parentMessageId ? `<${parentMessageId}@perf.open-mercato.test>` : null,
            references: parentMessageId ? [`<${plan.rootMessageId}@perf.open-mercato.test>`] : [],
          })
        : null

    let externalEmailSentAt: Date | null = null
    let externalEmailFailedAt: Date | null = null
    let externalEmailError: string | null = null

    if (plan.hasExternalParticipants && plan.externalEmail) {
      const participantRows: Array<{
        role: ExternalParticipantRole
        email: string
        name: string | null
        deliveryStatus: ExternalParticipantDeliveryStatus | null
      }> = []

      const primaryDeliveryStatus: ExternalParticipantDeliveryStatus | null =
        isDraft || plan.channelMode === 'public_inbound_channel'
          ? null
          : EXTERNAL_DELIVERY_STATUSES[(threadIndex + ordinal) % EXTERNAL_DELIVERY_STATUSES.length]!

      participantRows.push({
        role: 'to',
        email: plan.externalEmail,
        name: plan.externalName,
        deliveryStatus: primaryDeliveryStatus,
      })

      if (isRoot && (threadIndex % 2 === 0 || plan.channelMode === 'public_outbound')) {
        const extraRole: ExternalParticipantRole = threadIndex % 3 === 0 ? 'bcc' : 'cc'
        const domain = EXTERNAL_DOMAINS[(threadIndex + 1) % EXTERNAL_DOMAINS.length]!
        const extraEmail = `${extraRole}-${ordinal}-${messageId.slice(0, 8)}@${domain}`
        const extraDeliveryStatus: ExternalParticipantDeliveryStatus | null =
          isDraft || plan.channelMode === 'public_inbound_channel'
            ? null
            : EXTERNAL_DELIVERY_STATUSES[(threadIndex + ordinal + 1) % EXTERNAL_DELIVERY_STATUSES.length]!
        participantRows.push({
          role: extraRole,
          email: extraEmail,
          name: `${EXTERNAL_FIRST_NAMES[(threadIndex + 3) % EXTERNAL_FIRST_NAMES.length]} ${EXTERNAL_LAST_NAMES[(threadIndex + 5) % EXTERNAL_LAST_NAMES.length]}`,
          deliveryStatus: extraDeliveryStatus,
        })
      }

      for (let pIndex = 0; pIndex < participantRows.length; pIndex += 1) {
        const participant = participantRows[pIndex]!
        const participantId = seedRecordId(namespace, 'ext-participant', threadIndex, ordinal, pIndex)
        const pSentAt =
          participant.deliveryStatus === 'sent' && sentAt
            ? new Date(Math.min(anchorMs, sentAt.getTime() + 60_000))
            : null
        const pNextAttemptAt =
          participant.deliveryStatus === 'pending' && sentAt
            ? new Date(Math.min(anchorMs + 15 * MS_PER_MINUTE, sentAt.getTime() + 15 * MS_PER_MINUTE))
            : null
        const pError =
          participant.deliveryStatus === 'failed'
            ? EXTERNAL_DELIVERY_ERRORS[(threadIndex + pIndex) % EXTERNAL_DELIVERY_ERRORS.length]!
            : null

        if (pIndex === 0) {
          if (pSentAt) {
            externalEmailSentAt = pSentAt
          } else if (pError && sentAt) {
            externalEmailFailedAt = new Date(Math.min(anchorMs, sentAt.getTime() + 120_000))
            externalEmailError = pError
          }
        }

        rows.message_external_participants.push({
          id: participantId,
          message_id: messageId,
          role: participant.role,
          email: participant.email,
          email_hash: hashForLookup(participant.email),
          name: participant.name,
          delivery_status: participant.deliveryStatus,
          delivery_error: pError,
          next_attempt_at: pNextAttemptAt,
          sent_at: pSentAt,
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          created_at: createdAt,
          updated_at: pSentAt ?? createdAt,
        })
      }
    }

    const updatedAt = actionTakenAt ?? externalEmailSentAt ?? externalEmailFailedAt ?? createdAt

    rows.messages.push({
      id: messageId,
      type: isRoot ? plan.messageType : 'default',
      thread_id: plan.threadId,
      parent_message_id: parentMessageId,
      sender_user_id: senderUserId,
      subject,
      body: bodyText,
      body_format: bodyFormat,
      priority: plan.priority,
      status,
      is_draft: isDraft,
      sent_at: sentAt,
      action_data: actionDataJson,
      action_result: actionResultJson,
      action_taken: actionTaken,
      action_taken_by_user_id: actionTakenByUserId,
      action_taken_at: actionTakenAt,
      send_via_email: sendViaEmail,
      email_send_separately: emailSendSeparately,
      tenant_id: ctx.scope.tenantId,
      organization_id: ctx.scope.organizationId,
      created_at: createdAt,
      updated_at: updatedAt,
      deleted_at: null,
      visibility: plan.visibility,
      source_entity_type: sourceEntityType,
      source_entity_id: sourceEntityId,
      external_email: plan.externalEmail,
      external_email_hash: plan.externalEmail ? hashForLookup(plan.externalEmail) : null,
      idempotency_key: idempotencyKey,
      external_name: plan.externalName,
      external_email_sent_at: externalEmailSentAt,
      external_email_failed_at: externalEmailFailedAt,
      external_email_error: externalEmailError,
      scheduled_at: scheduledAt,
      scheduled_release_attempts: scheduledReleaseAttempts,
      sender_channel_id: senderChannelId,
      sender_delivery_options: senderDeliveryOptionsJson,
      email_delivery_route: emailDeliveryRoute,
    })

    for (let rIndex = 0; rIndex < messageRecipients.length; rIndex += 1) {
      const recipientUserId = messageRecipients[rIndex]!
      const recipientType = RECIPIENT_TYPES[Math.min(rIndex, RECIPIENT_TYPES.length - 1)]!
      const recipientStatus: RecipientStatus = isDraft
        ? 'unread'
        : RECIPIENT_STATUSES[(threadIndex + ordinal + rIndex) % RECIPIENT_STATUSES.length]!
      const readAt =
        !isDraft && (recipientStatus === 'read' || recipientStatus === 'archived')
          ? new Date(Math.min(anchorMs, createdAt.getTime() + 10 * MS_PER_MINUTE))
          : null
      const archivedAt =
        !isDraft && recipientStatus === 'archived'
          ? new Date(Math.min(anchorMs, createdAt.getTime() + 25 * MS_PER_MINUTE))
          : null
      const deletedAt =
        !isDraft && recipientStatus === 'deleted'
          ? new Date(Math.min(anchorMs, createdAt.getTime() + 35 * MS_PER_MINUTE))
          : null

      const internalEmail = !isDraft && plan.channelMode === 'internal_with_email'
      const emailFailed = internalEmail && (threadIndex + rIndex) % 4 === 3
      const emailSentAt = internalEmail && !emailFailed ? new Date(Math.min(anchorMs, createdAt.getTime() + 30_000)) : null
      const emailDeliveredAt = emailSentAt ? new Date(Math.min(anchorMs, emailSentAt.getTime() + 30_000)) : null
      const emailOpenedAt =
        emailDeliveredAt && readAt ? new Date(Math.min(anchorMs, readAt.getTime())) : null
      const emailFailedAt = emailFailed ? new Date(Math.min(anchorMs, createdAt.getTime() + 60_000)) : null
      const emailError = emailFailed
        ? EXTERNAL_DELIVERY_ERRORS[(threadIndex + rIndex) % EXTERNAL_DELIVERY_ERRORS.length]!
        : null

      rows.message_recipients.push({
        id: seedRecordId(namespace, 'recipient', threadIndex, ordinal, rIndex),
        message_id: messageId,
        recipient_user_id: recipientUserId,
        recipient_type: recipientType,
        status: recipientStatus,
        read_at: readAt,
        archived_at: archivedAt,
        deleted_at: deletedAt,
        email_sent_at: emailSentAt,
        email_delivered_at: emailDeliveredAt,
        email_opened_at: emailOpenedAt,
        email_failed_at: emailFailedAt,
        email_error: emailError,
        created_at: createdAt,
      })
    }

    if (plan.hasChannelInboxState) {
      const recipientSet = new Set(messageRecipients)
      const nonRecipientOwners = ctx.refs.owners.filter(
        (ownerId) => ownerId !== plan.senderUserId && !recipientSet.has(ownerId),
      )
      const inboxOwnerPool =
        nonRecipientOwners.length > 0 ? nonRecipientOwners : ctx.refs.owners
      const inboxUsers = pickDistinctRecipients(
        inboxOwnerPool,
        plan.senderUserId,
        Math.min(2, inboxOwnerPool.length),
        rng,
      )
      for (let iIndex = 0; iIndex < inboxUsers.length; iIndex += 1) {
        const inboxStatus = RECIPIENT_STATUSES[(threadIndex + ordinal + iIndex) % RECIPIENT_STATUSES.length]!
        const readAt =
          inboxStatus === 'read' || inboxStatus === 'archived'
            ? new Date(Math.min(anchorMs, createdAt.getTime() + 12 * MS_PER_MINUTE))
            : null
        const archivedAt =
          inboxStatus === 'archived'
            ? new Date(Math.min(anchorMs, createdAt.getTime() + 30 * MS_PER_MINUTE))
            : null
        const deletedAt =
          inboxStatus === 'deleted'
            ? new Date(Math.min(anchorMs, createdAt.getTime() + 40 * MS_PER_MINUTE))
            : null

        rows.message_channel_inbox_states.push({
          id: seedRecordId(namespace, 'channel-inbox-state', threadIndex, ordinal, iIndex),
          tenant_id: ctx.scope.tenantId,
          organization_id: ctx.scope.organizationId,
          message_id: messageId,
          recipient_user_id: inboxUsers[iIndex]!,
          status: inboxStatus,
          read_at: readAt,
          archived_at: archivedAt,
          deleted_at: deletedAt,
          created_at: createdAt,
          updated_at: deletedAt ?? archivedAt ?? readAt ?? createdAt,
        })
      }
    }

    if (isRoot && plan.hasObjects) {
      const objectCount = plan.messageType === 'messages.defaultWithObjects' ? 2 : 1
      for (let oIndex = 0; oIndex < objectCount; oIndex += 1) {
        const spec = OBJECT_ENTITY_SPECS[(threadIndex + oIndex) % OBJECT_ENTITY_SPECS.length]!
        const isDefaultWithObjects = plan.messageType === 'messages.defaultWithObjects'
        const actionRequired = !isDefaultWithObjects && oIndex === 0
        rows.message_objects.push({
          id: seedRecordId(namespace, 'object', threadIndex, ordinal, oIndex),
          message_id: messageId,
          entity_module: spec.entityModule,
          entity_type: spec.entityType,
          entity_id: seedRecordId(namespace, 'object-entity', threadIndex, oIndex),
          action_required: actionRequired,
          action_type: actionRequired ? spec.actionType : null,
          action_label: actionRequired ? spec.actionLabel : null,
          entity_snapshot: JSON.stringify({
            title: `${spec.labelPrefix} #${threadIndex + 1}-${oIndex + 1}`,
            subtitle: plan.subjectKeyword,
            status: 'active',
          }),
          created_at: createdAt,
        })
      }
    }

    if (isRoot && plan.hasAccessTokens && messageRecipients.length > 0) {
      const tokenRowId = seedRecordId(namespace, 'access-token', threadIndex, ordinal, 0)
      const rawToken = `om_perf_${tokenRowId}`
      const isExpired = threadIndex % 2 === 1
      const expiresAt = new Date(
        isExpired ? anchorMs - 7 * MS_PER_DAY : anchorMs + 7 * MS_PER_DAY,
      )
      const useCount = isExpired ? 1 : threadIndex % 3
      const usedAt = useCount > 0 ? new Date(Math.min(anchorMs, createdAt.getTime() + 20 * MS_PER_MINUTE)) : null

      rows.message_access_tokens.push({
        id: tokenRowId,
        message_id: messageId,
        recipient_user_id: messageRecipients[0]!,
        token: hashToken(rawToken),
        expires_at: expiresAt,
        used_at: usedAt,
        use_count: useCount,
        created_at: createdAt,
      })
    }

    if (isRoot && plan.isConfirmed) {
      rows.message_confirmations.push({
        id: seedRecordId(namespace, 'confirmation', messageId),
        message_id: messageId,
        tenant_id: ctx.scope.tenantId,
        organization_id: ctx.scope.organizationId,
        confirmed: true,
        confirmed_by_user_id: actionTakenByUserId,
        confirmed_at: actionTakenAt,
        created_at: createdAt,
        updated_at: actionTakenAt ?? createdAt,
      })
    }

    if (isRoot && !isDraft && plan.channelMode === 'public_outbound' && plan.externalEmail && sentAt) {
      rows.message_external_recipient_days.push({
        id: seedRecordId(namespace, 'ext-recipient-day', messageId),
        tenant_id: ctx.scope.tenantId,
        utc_day: sentAt.toISOString().slice(0, 10),
        recipient_hash: hashForLookup(plan.externalEmail, 'messages.external_recipient'),
        created_at: sentAt,
      })
    }
  }

  if (plan.emitsEmailWindow) {
    const anchorHour = Math.floor(anchorMs / MS_PER_HOUR) * 3600
    const orgSlot = hashSeed(`${ctx.scope.organizationId}|${ctx.seed}|window-slot`) % 2000
    const windowStart = anchorHour - (30 * 24 + orgSlot * 168 + threadIndex) * 3600
    const windowCreatedAt = new Date(windowStart * 1000)
    const windowScope: 'user' | 'tenant' = threadIndex % 2 === 0 ? 'user' : 'tenant'
    rows.message_external_email_windows.push({
      id: seedRecordId(namespace, 'ext-email-window', threadIndex),
      scope: windowScope,
      tenant_id: ctx.scope.tenantId,
      subject_id: windowScope === 'user' ? plan.senderUserId : ctx.scope.tenantId,
      window_start: windowStart,
      count: rng.int(1, 15),
      created_at: windowCreatedAt,
      updated_at: windowCreatedAt,
    })
  }

  return { plan, rows }
}

export function buildBatch(
  ctx: GeneratorContext,
  startIndex: number,
  endIndex: number,
): GeneratedBatch {
  const rows = emptyBatchRows()
  const safeStart = Math.max(0, startIndex)
  const safeEnd = Math.min(ctx.threadCount, endIndex)
  for (let threadIndex = safeStart; threadIndex < safeEnd; threadIndex += 1) {
    const bundle = buildThreadBundle(ctx, threadIndex)
    for (const table of MESSAGE_SEED_TABLES) {
      const items = bundle.rows[table]
      if (items.length > 0) rows[table].push(...items)
    }
  }
  return { rows }
}

export { parseAnchorDate }
