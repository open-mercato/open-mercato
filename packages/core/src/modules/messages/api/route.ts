import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { expressionBuilder, type Kysely, type SqlBool, sql } from 'kysely'
import { runWithCacheTenant } from '@open-mercato/cache'
import type { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import {
  buildCollectionTags,
  debugCrudCache,
  isCrudCacheEnabled,
  normalizeTagSegment,
  resolveCrudCache,
} from '@open-mercato/shared/lib/crud/cache'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { User } from '../../auth/data/entities'
import { Message, MessageObject } from '../data/entities'
import { buildRecipientSummaries } from '../lib/recipientSummary'
import { composeMessageSchema, listMessagesSchema, type ComposeMessageInput, type ListMessagesInput } from '../data/validators'
import {
  composeRequiresChannelTypeResolution,
  composeSourceHintSchema,
  resolveComposeSourceChannelType,
} from '../lib/composeSourceChannelType'
import { delegateComposeToSender, hasSenderAttachments, requiresSenderDelegation, validateMessageSender } from '../lib/composeSenderDelegation'
import { isMessageComposerUploadRecordId } from '@open-mercato/shared/modules/messages/compose-payload'
import { getExternalEmailBudgetErrorResponse } from '../lib/externalEmailBudget'
import { getOutboundPolicyErrorResponse } from '../lib/outboundPolicy'
import {
  EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE,
  resolveMessageChannelThreadAccess,
} from '../lib/channelThreadAccess'
import { hasChannelInboxHub, resolveChannelInboxPredicate } from '../lib/channelThreadWidening'
import { pruneIneligibleChannelInboxStates } from '../lib/channelInboxRecipient'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveMessageActionData } from '../lib/actions'
import { MESSAGE_ATTACHMENT_ENTITY_ID } from '../lib/constants'
import { isAttachmentsModuleAvailable } from '../lib/optionalModules'
import { getAllMessageTypes, getMessageType } from '../lib/message-types-registry'
import { validateMessageObjectsForType } from '../lib/object-validation'
import { attachOperationMetadataHeader } from '../lib/operationMetadata'
import {
  canPostToChannelThread,
  canUseChannelThreadFallback,
  resolveReplyParentMessage,
  canUseMessageEmailFeature,
  buildValidationFieldErrors,
  refuseUnsupportedSchedule,
  resolveMessageContext,
} from '../lib/routeHelpers'
import {
  applyMessageParticipantScope,
  buildAuthorSenderClause,
  channelInboxStateColumn,
  channelInboxWideningClause,
  type MessagesParticipantScopeDatabase,
} from '../lib/participantScope'
import {
  resolveInboundMessageSqlPredicate,
  resolveTechnicalSenderMessageIds,
} from '../lib/technicalSender'
import { resolveUserFeatures, runMessageMutationGuardAfterSuccess, runMessageMutationGuards } from './guards'
import { resolveSearchTokenKeyDepsFromContainer } from '@open-mercato/shared/lib/search/tokenKey'
import { findMessageIdsBySearchTokens } from '../lib/searchLookup'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { MessageCommandExecuteResult } from '../commands/shared'
import {
  composeMessageRequestSchema as composeSchema,
  composeResponseSchema,
  errorResponseSchema,
  listMessagesSchema as listSchema,
  messageListItemSchema,
} from './openapi'

type MessageCommandExecuteResultWithThreadId = MessageCommandExecuteResult & {
  threadId: string
}

const NO_MATCH_ID = '00000000-0000-0000-0000-000000000000'
const MESSAGE_LIST_CACHE_TTL_MS = 30_000
const MESSAGE_LIST_RESOURCE = 'messages.message'

type ExternalEmailFilterDatabase = {
  m: { id: string; external_email_hash: string | null; sender_user_id: string }
  message_external_participants: {
    message_id: string
    tenant_id: string
    organization_id: string | null
    email_hash: string
    role: string
  }
}

/**
 * Messages addressed to an external email: the primary address, or any participant
 * with the same hash. A blind copy matches only for the author, so the filter cannot
 * reveal who was copied.
 */
function buildExternalEmailFilter(
  scope: { tenantId: string; organizationId: string | null; userId: string },
  hashCandidates: string[],
) {
  const eb = expressionBuilder<ExternalEmailFilterDatabase, 'm'>()
  return eb.or([
    eb('m.external_email_hash', 'in', hashCandidates),
    eb.exists(
      eb.selectFrom('message_external_participants as mep')
        .select(sql<number>`1`.as('one'))
        .whereRef('mep.message_id', '=', 'm.id')
        .where('mep.tenant_id', '=', scope.tenantId)
        .where('mep.organization_id', scope.organizationId ? '=' : 'is', scope.organizationId ?? null)
        .where('mep.email_hash', 'in', hashCandidates)
        .where((participant) => participant.or([
          participant('mep.role', '<>', 'bcc'),
          participant('m.sender_user_id', '=', scope.userId),
        ])),
    ),
  ])
}

function getDb(em: EntityManager): Kysely<MessagesParticipantScopeDatabase> {
  return em.getKysely<MessagesParticipantScopeDatabase>()
}

type MessageListScopeRow = {
  id: string
  sender_user_id: string
  is_draft: boolean
  message_status: string
  recipient_status: string | null
  read_at: string | null
}

/**
 * List status of a row the caller has no recipient row for. Their own drafts and
 * sent messages keep `draft` / `sent`. Anything else can only be a channel-inbox
 * message (#6106) — the participant scope admits nothing else without a row — and
 * is reported `unread`: until the operator opens or acts on it there is no row to
 * carry a read state, and a new customer message must be flagged as new.
 */
function resolveListStatus(row: MessageListScopeRow, userId: string, isTechnicalSender: boolean): string {
  if (row.message_status === 'scheduled' || row.message_status === 'releasing') return 'scheduled'
  if (row.is_draft) return 'draft'
  return row.sender_user_id === userId && !isTechnicalSender ? 'sent' : 'unread'
}

type AttachmentCountRow = {
  record_id: string
  count: string | number
}

type RecipientCountRow = {
  message_id: string
  count: string | number
}

type MessageListPayload = {
  items: Array<Record<string, unknown>>
  page: number
  pageSize: number
  total: number
  totalPages: number
}

type MessageListScope = Awaited<ReturnType<typeof resolveMessageContext>>['scope']

function normalizeCacheFilterValue(value: unknown): unknown {
  if (value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(normalizeCacheFilterValue)
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
      .map(([key, entryValue]) => [key, normalizeCacheFilterValue(entryValue)])
  }
  return value
}

function buildMessageListFilterSignature(input: ListMessagesInput): string {
  const canonicalInput = Object.entries(input)
    .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
    .map(([key, value]) => [key, normalizeCacheFilterValue(value)])

  return createHash('sha256')
    .update(JSON.stringify(canonicalInput))
    .digest('hex')
    .slice(0, 32)
}

function buildMessageListCacheKey(scope: MessageListScope, input: ListMessagesInput): string {
  return [
    input.folder === 'archived' ? 'messages:list:archived-participants:v1' : 'messages:list:v2',
    `tenant:${normalizeTagSegment(scope.tenantId)}`,
    `org:${normalizeTagSegment(scope.organizationId)}`,
    `user:${normalizeTagSegment(scope.userId)}`,
    `filters:${buildMessageListFilterSignature(input)}`,
  ].join('|')
}

async function hasChannelArchive(db: Kysely<MessagesParticipantScopeDatabase>, scope: MessageListScope) {
  const match = await db.selectFrom('message_channel_inbox_states')
    .select('recipient_user_id')
    .where('tenant_id', '=', scope.tenantId)
    .where('recipient_user_id', '=', scope.userId)
    .where((eb) => scope.organizationId
      ? eb('organization_id', '=', scope.organizationId)
      : eb('organization_id', 'is', null))
    .where('archived_at', 'is not', null)
    .limit(1)
    .executeTakeFirst()
  return Boolean(match)
}

function isMessageListPayload(value: unknown): value is MessageListPayload {
  if (!value || typeof value !== 'object') return false
  const payload = value as Partial<MessageListPayload>
  return Array.isArray(payload.items)
    && typeof payload.page === 'number'
    && typeof payload.pageSize === 'number'
    && typeof payload.total === 'number'
    && typeof payload.totalPages === 'number'
}

export const metadata = {
  GET: { requireAuth: true },
  POST: { requireAuth: true, requireFeatures: ['messages.compose'] },
}

export async function GET(req: Request) {
  const { ctx, scope } = await resolveMessageContext(req)
  const url = new URL(req.url)
  const params = Object.fromEntries(url.searchParams)
  let input: ListMessagesInput
  try {
    input = listMessagesSchema.parse(params)
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { translate } = await resolveTranslations()
      return Response.json(
        { error: translate('messages.errors.invalidListQuery', 'Invalid request parameters'), details: err.issues },
        { status: 400 },
      )
    }
    throw err
  }

  // Channel-inbox widening (#6106): inbound messages on unassigned conversations of
  // channels the caller may work are listed without a recipient row. The predicate is
  // SQL, resolved from the channels hub; null when the caller lacks `messages.view`
  // or the hub is absent.
  const cacheEnabled = isCrudCacheEnabled()
  const channelArchive = input.folder === 'archived' && (
    !cacheEnabled || await hasChannelArchive(getDb(ctx.container.resolve('em') as EntityManager), scope)
  )
  const isChannelInboxFolder = input.folder === 'inbox' || input.folder === 'all' || channelArchive
  const channelInboxPredicate =
    isChannelInboxFolder && scope.userId && scope.tenantId
      ? await resolveChannelInboxPredicate(ctx.container, {
          userId: scope.userId,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        })
      : null

  const cache = cacheEnabled && !channelArchive && !channelInboxPredicate ? resolveCrudCache(ctx.container) : null
  const cacheKey = cache ? buildMessageListCacheKey(scope, input) : null
  if (cache && cacheKey) {
    try {
      const cached = await runWithCacheTenant(scope.tenantId, () => cache.get(cacheKey))
      if (isMessageListPayload(cached)) {
        return Response.json(cached)
      }
    } catch (error) {
      debugCrudCache('messages-list-cache-read-failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const em = ctx.container.resolve('em') as EntityManager
  const db = getDb(em)
  const inboundMessagePredicate = scope.tenantId
    ? resolveInboundMessageSqlPredicate(ctx.container, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
    : null
  if (isChannelInboxFolder && scope.userId && scope.tenantId && (channelInboxPredicate || hasChannelInboxHub(ctx.container))) {
    await pruneIneligibleChannelInboxStates(em, scope, channelInboxPredicate)
  }
  const attachmentsAvailable = await isAttachmentsModuleAvailable(em)

  const searchIds = input.search
    ? await findMessageIdsBySearchTokens({
        em,
        query: input.search,
        tenantId: scope.tenantId ?? null,
        organizationId: scope.organizationId,
        keyDeps: resolveSearchTokenKeyDepsFromContainer(ctx.container),
      })
    : undefined

  const actionMessageTypes = input.hasActions !== undefined
    ? getAllMessageTypes()
        .filter((entry) => Boolean(entry.defaultActions?.length))
        .map((entry) => entry.type)
    : []

  const recipientStatus = channelInboxPredicate
    ? sql<string | null>`case when r.message_id is null and m.sender_user_id is distinct from ${scope.userId}
        then coalesce(${channelInboxStateColumn(scope.userId, 'status')}, 'unread') else r.status end`
    : sql<string | null>`r.status`
  const readAt = channelInboxPredicate
    ? sql<Date | null>`case when r.message_id is null and m.sender_user_id is distinct from ${scope.userId}
        then ${channelInboxStateColumn(scope.userId, 'read_at')} else r.read_at end`
    : sql<Date | null>`r.read_at`

  const buildBaseQuery = () => {
    let baseQuery = db
      .selectFrom('messages as m')
      .where('m.tenant_id', '=', scope.tenantId)
      .where('m.deleted_at', 'is', null)

    if (scope.organizationId) {
      baseQuery = baseQuery.where('m.organization_id', '=', scope.organizationId)
    } else {
      baseQuery = baseQuery.where('m.organization_id', 'is', null)
    }

    let q = input.folder === 'all'
      ? applyMessageParticipantScope(baseQuery, scope.userId, channelInboxPredicate, inboundMessagePredicate)
      : baseQuery.leftJoin('message_recipients as r', (join) => join
          .onRef('m.id', '=', 'r.message_id')
          .on('r.recipient_user_id', '=', scope.userId))

    switch (input.folder) {
      case 'inbox':
        // An inbound message on an unassigned conversation of a channel the caller may
        // work is listed even with no recipient row. The widening clause requires that
        // the caller has no row at all (deleted or archived included), so a row the
        // caller archived or deleted cannot resurface through it (#6106).
        q = q
          .where((eb) => eb.or([
            eb.and([
              eb('r.message_id', 'is not', null),
              eb('r.deleted_at', 'is', null),
              eb('r.archived_at', 'is', null),
            ]),
            ...(channelInboxPredicate
              ? [channelInboxWideningClause(eb, scope.userId, channelInboxPredicate, 'inbox')]
              : []),
          ]))
          .where('m.is_draft', '=', false)
        break
      case 'archived':
        q = q
          .where((eb) => eb.or([
            eb.and([
              eb('r.message_id', 'is not', null),
              eb('r.deleted_at', 'is', null),
              eb('r.archived_at', 'is not', null),
            ]),
            ...(channelInboxPredicate
              ? [channelInboxWideningClause(eb, scope.userId, channelInboxPredicate, 'archived')]
              : []),
          ]))
          .where('m.is_draft', '=', false)
        break
      case 'sent':
        q = q
          .where((eb) => buildAuthorSenderClause(eb, scope.userId, inboundMessagePredicate))
          .where('m.is_draft', '=', false)
        break
      case 'drafts':
        q = q
          .where((eb) => buildAuthorSenderClause(eb, scope.userId, inboundMessagePredicate))
          .where('m.is_draft', '=', true)
          .where('m.status', 'not in', ['scheduled', 'releasing'])
        break
      case 'scheduled':
        q = q
          .where('m.sender_user_id', '=', scope.userId)
          .where('m.status', 'in', ['scheduled', 'releasing'])
        break
      case 'all':
        q = q
          .where('m.status', 'not in', ['scheduled', 'releasing'])
          .where((eb) => eb.or([
            eb('m.is_draft', '=', false),
            buildAuthorSenderClause(eb, scope.userId, inboundMessagePredicate),
          ]))
        break
      default: {
        const unsupportedFolder: never = input.folder
        throw new Error(`Unsupported folder: ${String(unsupportedFolder)}`)
      }
    }

    if (input.status) q = q.where(recipientStatus, '=', input.status)
    if (input.type) q = q.where('m.type', '=', input.type)
    if (input.visibility) q = q.where('m.visibility', '=', input.visibility)
    if (input.sourceEntityType) q = q.where('m.source_entity_type', '=', input.sourceEntityType)
    if (input.sourceEntityId) q = q.where('m.source_entity_id', '=', input.sourceEntityId)
    if (input.externalEmail) {
      q = q.where(buildExternalEmailFilter(scope, lookupHashCandidates(input.externalEmail)))
    }
    if (input.senderId) q = q.where('m.sender_user_id', '=', input.senderId)

    if (input.search) {
      if (!searchIds || searchIds.length === 0) {
        q = q.where('m.id', '=', NO_MATCH_ID)
      } else {
        q = q.where('m.id', 'in', searchIds)
      }
    }

    if (input.since) q = q.where('m.sent_at', '>', new Date(input.since))

    if (input.hasObjects !== undefined) {
      q = q.where((eb) => {
        const exists = eb.exists(eb.selectFrom('message_objects')
          .select(sql<number>`1`.as('one'))
          .whereRef('message_objects.message_id', '=', 'm.id'))
        return input.hasObjects ? exists : eb.not(exists)
      })
    }

    if (input.hasAttachments === true && !attachmentsAvailable) {
      q = q.where('m.id', '=', NO_MATCH_ID)
    } else if (input.hasAttachments !== undefined && attachmentsAvailable) {
      q = q.where((eb) => {
        const exists = eb.exists(eb.selectFrom('attachments')
          .select(sql<number>`1`.as('one'))
          .where('attachments.entity_id', '=', MESSAGE_ATTACHMENT_ENTITY_ID)
          .where(sql<boolean>`attachments.record_id = m.id::text`))
        return input.hasAttachments ? exists : eb.not(exists)
      })
    }

    if (input.hasActions !== undefined) {
      // Match the response `hasActions` computation (actionData.actions,
      // message type defaultActions, and actionable attached objects) in SQL
      // so pagination/counts stay DB-side without decrypting unbounded rows
      // (#3278, #3386). When encryption is on, `action_data` is a JSONB string
      // that SQL cannot inspect; non-empty strings stay treated as actionable
      // to preserve existing behavior for encrypted payloads.
      q = q.where((eb) => {
        const hasActionData = sql<SqlBool>`coalesce(
          case
            when jsonb_typeof(m.action_data) = 'object' then
              case
                when jsonb_typeof(m.action_data -> 'actions') = 'array'
                  then jsonb_array_length(m.action_data -> 'actions') > 0
                else false
              end
            when jsonb_typeof(m.action_data) = 'string' then
              btrim(m.action_data #>> '{}') not in ('', '{}', '[]', 'null')
            else false
          end,
          false
        )`
        const hasActionableObject = eb.exists(
          eb.selectFrom('message_objects')
            .select(sql<number>`1`.as('one'))
            .whereRef('message_objects.message_id', '=', 'm.id')
            .where('message_objects.action_required', '=', true)
            .where('message_objects.action_type', 'is not', null)
            .where('message_objects.action_type', '<>', ''),
        )
        const conditions = [
          hasActionData,
          hasActionableObject,
          ...(actionMessageTypes.length > 0 ? [eb('m.type', 'in', actionMessageTypes)] : []),
        ]
        const matches = eb.or(conditions)
        return input.hasActions ? matches : eb.not(matches)
      })
    }

    return q
  }

  // Audited for #3386 rollout (P3): sort is on m.sent_at (a plain timestamp —
  // not in the messages:message encryption map whose encrypted fields are:
  // subject, body, external_email, external_name, action_data, action_result).
  // The handler already uses the correct two-phase shape: Kysely SQL
  // ORDER BY + LIMIT/OFFSET produces a bounded page of IDs, then
  // findWithDecryption is called only for those IDs — never for the full
  // result set. The #3278 unbounded-decrypt hazard does not apply here.
  // Covered by __tests__/list.test.ts.
  const countResult = await buildBaseQuery()
    .select(sql<number>`count(*)`.as('count'))
    .executeTakeFirst() as { count: string | number } | undefined
  const total = Number(countResult?.count ?? 0)

  const offset = (input.page - 1) * input.pageSize
  const scopeRows = await buildBaseQuery()
    .select([
      'm.id',
      'm.sender_user_id',
      'm.is_draft',
      'm.status as message_status',
      recipientStatus.as('recipient_status'),
      readAt.as('read_at'),
    ])
    .orderBy(input.folder === 'scheduled' ? sql`${sql.ref('m.scheduled_at')} asc` : sql`${sql.ref('m.sent_at')} desc nulls last`)
    .orderBy('m.id', 'desc')
    .offset(offset)
    .limit(input.pageSize)
    .execute()

  const typedRows = scopeRows as MessageListScopeRow[]
  const messageIds = typedRows.map((row) => row.id)

  const messageEntities = messageIds.length > 0
    ? await findWithDecryption(
        em,
        Message,
        { id: { $in: messageIds } },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId }
      )
    : []

  const messagesById = new Map<string, Message>()
  for (const message of messageEntities) {
    messagesById.set(message.id, message)
  }

  const objects = messageIds.length > 0
    ? await em.find(MessageObject, { messageId: { $in: messageIds } })
    : []

  const objectsByMessage = objects.reduce((acc, obj) => {
    if (!acc[obj.messageId]) acc[obj.messageId] = []
    acc[obj.messageId].push(obj)
    return acc
  }, {} as Record<string, MessageObject[]>)

  const attachmentCounts: AttachmentCountRow[] = attachmentsAvailable && messageIds.length > 0
    ? await db
        .selectFrom('attachments')
        .select(['record_id', sql<string>`count(*)`.as('count')])
        .where('entity_id', '=', MESSAGE_ATTACHMENT_ENTITY_ID)
        .where('record_id', 'in', messageIds)
        .groupBy('record_id')
        .execute()
    : []

  const attachmentCountByMessage = attachmentCounts.reduce((acc: Record<string, number>, row) => {
    acc[row.record_id] = Number(row.count)
    return acc
  }, {})

  const senderCandidateMessages = typedRows
    .filter((row) => !row.is_draft && row.sender_user_id === scope.userId)
    .map((row) => messagesById.get(row.id))
    .filter((message): message is Message => Boolean(message))
  const technicalSenderMessageIds = senderCandidateMessages.length > 0
    ? await resolveTechnicalSenderMessageIds(ctx.container, em, scope, senderCandidateMessages)
    : new Set<string>()

  const authorMessageIds = typedRows
    .filter((row) => row.sender_user_id === scope.userId && !technicalSenderMessageIds.has(row.id))
    .map((row) => row.id)

  const recipientCounts: RecipientCountRow[] = messageIds.length > 0
    ? await getDb(em)
        .selectFrom('message_recipients')
        .select(['message_id', sql<string>`count(*)`.as('count')])
        .where('message_id', 'in', messageIds)
        .where('deleted_at', 'is', null)
        .where((eb) => eb.or([
          eb('recipient_type', '<>', 'bcc'),
          eb('recipient_user_id', '=', scope.userId),
          ...(authorMessageIds.length > 0 ? [eb('message_id', 'in', authorMessageIds)] : []),
        ]))
        .groupBy('message_id')
        .execute()
    : []

  const recipientCountByMessage = recipientCounts.reduce((acc: Record<string, number>, row) => {
    acc[row.message_id] = Number(row.count)
    return acc
  }, {})

  const isAuthorFolder = input.folder === 'sent' || input.folder === 'drafts' || input.folder === 'scheduled'
  const recipientSummaryByMessage = isAuthorFolder
    ? await buildRecipientSummaries(em, messageEntities, { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null })
    : null

  const senderUserIds = Array.from(new Set(typedRows.map((row) => row.sender_user_id).filter(Boolean)))
  const senderUsers = senderUserIds.length > 0
    ? (await findWithDecryption(
        em,
        User,
        { id: { $in: senderUserIds }, tenantId: scope.tenantId },
        undefined,
        { tenantId: scope.tenantId, organizationId: scope.organizationId }
      )).filter((user) => user.tenantId === undefined || user.tenantId === scope.tenantId)
    : []

  const senderMetaById = new Map<string, { name: string | null; email: string | null }>()
  senderUsers.forEach((user) => {
    const name = typeof user.name === 'string' && user.name.trim().length ? user.name.trim() : null
    senderMetaById.set(user.id, { name, email: user.email ?? null })
  })

  const payload: MessageListPayload = {
    items: typedRows
      .map((row) => {
        const message = messagesById.get(row.id)
        if (!message) return null
        const body = typeof message.body === 'string' ? message.body : ''
        const bodyPreview = body.substring(0, 150) + (body.length > 150 ? '...' : '')
        const actionData = resolveMessageActionData(message)
        return {
          ...(senderMetaById.get(row.sender_user_id)
            ? {
                senderName: senderMetaById.get(row.sender_user_id)?.name ?? null,
                senderEmail: senderMetaById.get(row.sender_user_id)?.email ?? null,
              }
            : { senderName: null, senderEmail: null }),
          id: message.id,
          type: message.type,
          visibility: message.visibility ?? null,
          sourceEntityType: message.sourceEntityType ?? null,
          sourceEntityId: message.sourceEntityId ?? null,
          externalEmail: message.externalEmail ?? null,
          externalName: message.externalName ?? null,
          subject: message.subject,
          bodyPreview,
          senderUserId: message.senderUserId,
          priority: message.priority,
          status: row.recipient_status ?? resolveListStatus(row, scope.userId, technicalSenderMessageIds.has(row.id)),
          isDraft: row.is_draft,
          hasObjects: (objectsByMessage[message.id] || []).length > 0,
          objectCount: (objectsByMessage[message.id] || []).length,
          hasAttachments: (attachmentCountByMessage[message.id] || 0) > 0,
          attachmentCount: attachmentCountByMessage[message.id] || 0,
          recipientCount: recipientCountByMessage[message.id] || 0,
          ...(recipientSummaryByMessage ? { recipientSummary: recipientSummaryByMessage.get(message.id) ?? null } : {}),
          hasActions:
            Boolean(actionData?.actions?.length)
            || Boolean(getMessageType(message.type)?.defaultActions?.length)
            || (objectsByMessage[message.id] || []).some((item) => item.actionRequired && Boolean(item.actionType)),
          actionTaken: message.actionTaken ?? null,
          sentAt: message.sentAt ? message.sentAt.toISOString() : null,
          scheduledAt: message.scheduledAt ? message.scheduledAt.toISOString() : null,
          readAt: row.read_at,
          threadId: message.threadId ?? null,
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null),
    page: input.page,
    pageSize: input.pageSize,
    total,
    totalPages: Math.ceil(total / input.pageSize),
  }

  if (cache && cacheKey) {
    try {
      await runWithCacheTenant(scope.tenantId, () =>
        cache.set(cacheKey, payload, {
          ttl: MESSAGE_LIST_CACHE_TTL_MS,
          tags: buildCollectionTags(
            MESSAGE_LIST_RESOURCE,
            scope.tenantId,
            [scope.organizationId],
          ),
        }),
      )
    } catch (error) {
      debugCrudCache('messages-list-cache-write-failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return Response.json(payload)
}

export async function POST(req: Request) {
  const { ctx, scope } = await resolveMessageContext(req)
  const commandBus = ctx.container.resolve('commandBus') as CommandBus
  const body = await req.json().catch(() => ({}))

  // #4975: whether `externalEmail` is required depends on the channel this
  // message originates from, so the channel type has to be established BEFORE
  // validation. It is resolved server-side from the referenced conversation or
  // parent message and any client-sent `sourceChannelType` is dropped —
  // otherwise a caller could waive the requirement by asserting its own type.
  // An unresolvable source stays `undefined`, which the validator fails closed on.
  // Only the "public, non-draft, no address" branch of the validator reads the
  // answer, so every other compose skips the lookup instead of discarding it.
  const sourceHint = composeRequiresChannelTypeResolution(body)
    ? composeSourceHintSchema.safeParse(body)
    : null
  const sourceChannelType = sourceHint?.success
    ? await resolveComposeSourceChannelType(
        ctx.container,
        { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
        sourceHint.data,
      )
    : undefined
  // `inboundFromChannel`, `sentAt`, `externalParticipants` and `senderDeliveryOptions` are likewise server-only (#6093, #6095):
  // channel ingest sets them so an inbound message can be addressed to the
  // conversation's assignee and stamped with the provider's receive time, but
  // a request body must not be able to waive the recipients rule or backdate
  // a message with them.
  const {
    sourceChannelType: _clientSuppliedChannelType,
    inboundFromChannel: _clientSuppliedInboundFlag,
    sentAt: _clientSuppliedSentAt,
    externalParticipants: _clientSuppliedParticipants,
    senderDeliveryOptions: _clientSuppliedDeliveryOptions,
    ...clientBody
  } = (body ?? {}) as Record<string, unknown>
  let input: ComposeMessageInput
  try {
    input = composeMessageSchema.parse({
      ...clientBody,
      ...(sourceChannelType ? { sourceChannelType } : {}),
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      const { translate } = await resolveTranslations()
      return Response.json(
        {
          error: translate('messages.errors.invalidComposePayload', 'Invalid message payload'),
          details: err.issues,
          fieldErrors: buildValidationFieldErrors(err),
        },
        { status: 400 },
      )
    }
    throw err
  }

  // Composer uploads move to the message inside the mailbox send; other attachments need the message to own them first, so such a send is composed as a draft and sent right after.
  const sendsDraftThroughMailbox = requiresSenderDelegation(input)
    && hasSenderAttachments(input)
    && !isMessageComposerUploadRecordId(input.attachmentRecordId)
  if (input.scheduledAt || sendsDraftThroughMailbox) {
    if (input.scheduledAt) {
      const scheduleRefusal = await refuseUnsupportedSchedule(ctx.container, scope.organizationId)
      if (scheduleRefusal) return scheduleRefusal
    }
    if (input.senderChannelId) {
      const senderCheck = await validateMessageSender(
        ctx.container,
        { userId: scope.userId, tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
        input,
      )
      if (!senderCheck.ok) {
        return Response.json({ error: senderCheck.error, fieldErrors: senderCheck.fieldErrors }, { status: senderCheck.status })
      }
    }
  }

  const isPublicVisibility = input.visibility === 'public'
  const sendViaEmail = isPublicVisibility ? true : input.sendViaEmail
  if (sendViaEmail && !(await canUseMessageEmailFeature(ctx, scope))) {
    return Response.json({ error: 'Missing feature: messages.email' }, { status: 403 })
  }

  if (input.objects?.length) {
    const objectValidationError = validateMessageObjectsForType(input.type, input.objects)
    if (objectValidationError) {
      return Response.json({ error: objectValidationError }, { status: 400 })
    }
  }

  // A parent decides which conversation the new message joins, so it is held to
  // the same rule as reading it: knowing a message id is not enough to thread
  // onto someone else's conversation. Checked on the parent the client sent, for
  // drafts and every visibility, before any guard, delegation or write runs.
  let replyParent: Message | null = null
  if (input.parentMessageId) {
    const resolution = await resolveReplyParentMessage(
      ctx,
      { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null, userId: scope.userId },
      input.parentMessageId,
    )
    if (resolution.status === 'not_found') {
      const { translate } = await resolveTranslations()
      return Response.json(
        {
          error: translate(
            'messages.errors.parentMessageNotFound',
            'The message you are replying to was not found',
          ),
        },
        { status: 404 },
      )
    }
    if (resolution.status === 'forbidden') {
      return Response.json({ error: 'Access denied' }, { status: 403 })
    }
    replyParent = resolution.message
  }

  // #5535: composing on a channel conversation without naming a parent message
  // used to open a brand-new thread. A fresh thread has no `ChannelThreadMapping`,
  // so the outbound bridge had nothing to route on and the operator got a 201 for
  // a message that was never delivered — a silent failure worse than a refusal.
  // Attach the message to the conversation's existing thread instead, and refuse
  // outright when there is no such thread to attach it to. Only messages meant to
  // leave the platform are affected: a draft, or an internal note filed against
  // the same conversation, is never delivered anyway and stays untouched.
  let composeParentMessageId = input.parentMessageId
  if (
    isPublicVisibility &&
    !input.isDraft &&
    !input.parentMessageId &&
    input.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE &&
    input.sourceEntityId
  ) {
    const channelThread = await resolveMessageChannelThreadAccess(
      ctx.container,
      { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      { externalConversationId: input.sourceEntityId },
      { userId: scope.userId, features: resolveUserFeatures(ctx.auth) },
    )
    if (!channelThread) {
      const { translate } = await resolveTranslations()
      return Response.json(
        {
          error: translate(
            'messages.errors.conversationHasNoChannelThread',
            'Conversation has no channel thread to deliver into',
          ),
        },
        { status: 409 },
      )
    }
    if (!channelThread.canAccess || !(await canUseChannelThreadFallback(ctx, scope))) {
      return Response.json({ error: 'Access denied' }, { status: 403 })
    }
    composeParentMessageId = channelThread.messageThreadId
  }

  // #5645 review: the gate above only runs when the client omits a parent. A
  // caller-supplied `parentMessageId` reaches `messages.messages.compose`, which
  // derives the thread from that parent alone — so a public, non-draft message
  // could be threaded onto a channel-linked conversation and delivered to the
  // external correspondent without any channel-access check. A tenant-wide
  // channel accepts delivery from any sender, so reading a message is not
  // enough to post onto its thread. Apply the same check to the thread the
  // command will actually derive. An internal thread and an absent hub resolve
  // to `null` and keep the pre-existing rule.
  // Both channel branches also require `messages.view`, like reply and forward:
  // the hub grants every shared channel regardless of features (#6432).
  if (isPublicVisibility && !input.isDraft && replyParent) {
    const parentThreadId = replyParent.threadId ?? replyParent.id
    if (!(await canPostToChannelThread(ctx, scope, parentThreadId))) {
      return Response.json({ error: 'Access denied' }, { status: 403 })
    }
  }

  const guardResult = await runMessageMutationGuards(
    ctx.container,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: null,
      operation: 'create',
      requestMethod: req.method,
      requestHeaders: req.headers,
      mutationPayload: input as Record<string, unknown>,
    },
    resolveUserFeatures(ctx.auth),
  )
  if (!guardResult.ok) {
    return Response.json(
      guardResult.errorBody ?? { error: 'Operation blocked by guard' },
      { status: guardResult.errorStatus ?? 422 },
    )
  }

  // #6258: an explicitly chosen mailbox routes the whole send through the
  // communication-channels facade, which writes the conversation, thread mapping
  // and outbound channel link the inbound thread matcher needs. Without the
  // field this stays the platform-sender path, unchanged.
  if (requiresSenderDelegation(input) && !sendsDraftThroughMailbox) {
    const delegated = await delegateComposeToSender(
      ctx.container,
      {
        userId: scope.userId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? null,
        auth: ctx.auth ?? null,
      },
      { ...input, parentMessageId: composeParentMessageId },
    )
    if (!delegated.ok) {
      return Response.json(
        {
          error: delegated.error,
          fieldErrors: delegated.fieldErrors,
          ...(delegated.code ? { code: delegated.code } : {}),
          ...(delegated.reasonCode ? { reasonCode: delegated.reasonCode } : {}),
          ...(delegated.recipients ? { recipients: delegated.recipients } : {}),
        },
        { status: delegated.status, headers: delegated.headers },
      )
    }
    const delegatedResponse = Response.json(
      { id: delegated.messageId, threadId: delegated.threadId, deliveryEnqueueStatus: delegated.deliveryEnqueueStatus },
      { status: 201 },
    )
    await runMessageMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      resourceKind: 'messages.message',
      resourceId: delegated.messageId,
      operation: 'create',
      requestMethod: req.method,
      requestHeaders: req.headers,
    })
    return delegatedResponse
  }

  let execution: Awaited<ReturnType<CommandBus['execute']>>
  const commandCtx = {
    container: ctx.container,
    auth: ctx.auth ?? null,
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: scope.organizationId ? [scope.organizationId] : null,
    request: req,
  }
  try {
    execution = await commandBus.execute('messages.messages.compose', {
      input: {
        ...input,
        ...(sendsDraftThroughMailbox ? { isDraft: true } : {}),
        parentMessageId: composeParentMessageId,
        sendViaEmail,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: scope.userId,
      },
      ctx: commandCtx,
    })
    if (sendsDraftThroughMailbox) {
      const { id: draftId } = execution.result as unknown as MessageCommandExecuteResultWithThreadId
      await commandBus.execute('messages.messages.update_draft', {
        input: {
          messageId: draftId,
          isDraft: false,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          userId: scope.userId,
        },
        ctx: commandCtx,
      })
    }
  } catch (error) {
    const budgetResponse = getExternalEmailBudgetErrorResponse(error)
    if (budgetResponse) return budgetResponse
    const policyResponse = getOutboundPolicyErrorResponse(error)
    if (policyResponse) return policyResponse
    if (isCrudHttpError(error)) {
      return Response.json(error.body, { status: error.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) {
      return Response.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw error
  }
  const { result, logEntry } = execution
  const { id: messageId, threadId: composedThreadId } = result as unknown as MessageCommandExecuteResultWithThreadId
  const responseThreadId = sendsDraftThroughMailbox ? composedThreadId ?? messageId : composedThreadId

  const response = Response.json({ id: messageId, threadId: responseThreadId }, { status: 201 })
  attachOperationMetadataHeader(response, logEntry, {
    resourceKind: 'messages.message',
    resourceId: messageId,
  })
  await runMessageMutationGuardAfterSuccess(guardResult.afterSuccessCallbacks, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId,
    resourceKind: 'messages.message',
    resourceId: messageId,
    operation: 'create',
    requestMethod: req.method,
    requestHeaders: req.headers,
  })
  return response
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Messages',
  methods: {
    GET: {
      summary: 'List messages',
      query: listSchema,
      responses: [
        {
          status: 200,
          description: 'Message list',
          schema: z.object({
            items: z.array(messageListItemSchema),
            page: z.number(),
            pageSize: z.number(),
            total: z.number(),
            totalPages: z.number(),
          }),
        },
      ],
      errors: [
        { status: 400, description: 'Query parameters failed validation', schema: errorResponseSchema },
      ],
    },
    POST: {
      summary: 'Compose a message',
      requestBody: {
        schema: composeSchema,
      },
      responses: [
        {
          status: 201,
          description: 'Message created',
          schema: composeResponseSchema,
        },
      ],
      errors: [
        { status: 400, description: 'Compose payload failed validation', schema: errorResponseSchema },
        { status: 403, description: 'Access denied, including a parentMessageId the caller cannot read', schema: errorResponseSchema },
        { status: 404, description: 'parentMessageId is unknown, deleted, or outside the caller organization', schema: errorResponseSchema },
        { status: 422, description: 'scheduledAt given while scheduling is unavailable (scheduler module disabled) or with a mailbox sender', schema: errorResponseSchema },
        { status: 429, description: 'External email rate or recipient budget exceeded', schema: errorResponseSchema },
        { status: 503, description: 'External email budget enforcement is temporarily unavailable', schema: errorResponseSchema },
      ],
    },
  },
}
