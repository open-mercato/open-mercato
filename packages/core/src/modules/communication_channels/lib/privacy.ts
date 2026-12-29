import type { EntityManager } from '@mikro-orm/postgresql'
import { isEncryptedPayloadShape, looksLikeEncryptedPayload, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  getLookupValuesByKind,
  normalizePrivacyIdentifierValue,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyFindSubjectsOptions,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  MessageReaction,
} from '../data/entities'
import { bumpChannelLifecycleGeneration } from './lifecycle-generation'

const logger = createLogger('communication_channels').child({ component: 'privacy' })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCAN_BATCH_SIZE = 500
const DEFAULT_SCAN_BUDGET_MS = 30_000

export type ExternalMessageLookupScanStats = {
  hashScanned: number
  hashMatched: number
  fallbackScanned: number
  fallbackMatched: number
  incomplete: boolean
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    $or: [{ organizationId: scope.organizationId }, { organizationId: null }],
  }
}

function normalizePhoneDigits(value: string | null | undefined): string {
  if (!value) return ''
  return value.replace(/\D/g, '')
}

function identifierMatchesLookup(
  rawValue: string | null | undefined,
  emailSet: ReadonlySet<string>,
  phoneNormalizedSet: ReadonlySet<string>,
  phoneDigitsSet: ReadonlySet<string>,
): boolean {
  if (!rawValue) return false
  const trimmed = rawValue.trim()
  if (!trimmed) return false
  if (emailSet.size > 0 && emailSet.has(trimmed.toLowerCase())) return true
  if (phoneNormalizedSet.size > 0) {
    const normalizedPhone = normalizePrivacyIdentifierValue(trimmed, 'phone_e164')
    if (normalizedPhone && phoneNormalizedSet.has(normalizedPhone)) return true
  }
  if (phoneDigitsSet.size > 0) {
    const digits = normalizePhoneDigits(trimmed)
    if (digits.length >= 6 && phoneDigitsSet.has(digits)) return true
  }
  return false
}

export async function findExternalMessagesByLookup(
  targetEm: EntityManager,
  scope: PrivacyScope,
  lookup: {
    emails: readonly string[]
    phones: readonly string[]
  },
  opts?: PrivacyFindSubjectsOptions,
): Promise<{ messages: ExternalMessage[]; stats: ExternalMessageLookupScanStats }> {
  const stats: ExternalMessageLookupScanStats = {
    hashScanned: 0,
    hashMatched: 0,
    fallbackScanned: 0,
    fallbackMatched: 0,
    incomplete: false,
  }
  if (!scope.tenantId) return { messages: [], stats }

  const emailSet = new Set(lookup.emails.map((email) => email.trim().toLowerCase()).filter(Boolean))
  const rawPhones = lookup.phones.map((phone) => phone.trim()).filter(Boolean)
  const phoneNormalizedSet = new Set(
    rawPhones.map((phone) => normalizePrivacyIdentifierValue(phone, 'phone_e164')).filter(Boolean),
  )
  const phoneDigitsSet = new Set(
    rawPhones.map((phone) => normalizePhoneDigits(phone)).filter((digits) => digits.length >= 6),
  )
  if (emailSet.size === 0 && phoneNormalizedSet.size === 0 && phoneDigitsSet.size === 0) {
    return { messages: [], stats }
  }

  const base = scopeWhere(scope)
  const decryptScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const messageMap = new Map<string, ExternalMessage>()
  const onIncomplete = opts?.markScanIncomplete ?? (() => {
    throw new Error('[internal] Communication channel privacy scan did not complete')
  })
  const markIncomplete = () => {
    stats.incomplete = true
    onIncomplete()
  }
  const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS

  const hashValues = new Set<string>([
    ...emailSet,
    ...rawPhones,
    ...phoneNormalizedSet,
  ])
  const candidateHashes = Array.from(
    new Set(Array.from(hashValues).flatMap((value) => lookupHashCandidates(value))),
  )

  let timedOut = false
  if (candidateHashes.length > 0) {
    let lastIndexedId: string | null = null
    for (;;) {
      if (Date.now() >= deadline) {
        timedOut = true
        markIncomplete()
        break
      }
      const batch: ExternalMessage[] = await findWithDecryption(
        targetEm,
        ExternalMessage,
        {
          ...base,
          senderIdentifierHash: { $in: candidateHashes },
          ...(lastIndexedId ? { id: { $gt: lastIndexedId } } : {}),
        },
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break
      for (const msg of batch) {
        lastIndexedId = msg.id
        stats.hashScanned += 1
        if (looksLikeEncryptedPayload(msg.senderIdentifier) || isEncryptedPayloadShape(msg.senderIdentifier)) {
          markIncomplete()
          continue
        }
        if (identifierMatchesLookup(msg.senderIdentifier, emailSet, phoneNormalizedSet, phoneDigitsSet)) {
          if (!messageMap.has(msg.id)) stats.hashMatched += 1
          messageMap.set(msg.id, msg)
        }
      }
      if (batch.length < SCAN_BATCH_SIZE) break
    }
  }

  // Exhaustive paged fallback decrypt-and-compare scan:
  // - For email-only lookups, every hashed row has a deterministic hash of `lower(trim(email))`,
  //   so only rows where `sender_identifier_hash IS NULL` need the fallback scan (unhashed rows
  //   written without a pepper or prior to backfill).
  // - When phone lookups are present, phone formatting variants can hash differently even when
  //   `sender_identifier_hash` is populated, so scan all non-null `sender_identifier` rows and
  //   skip rows already matched by hash.
  const hasPhoneLookup = phoneNormalizedSet.size > 0 || phoneDigitsSet.size > 0
  if (!timedOut) {
    let lastMsgId: string | null = null
    for (;;) {
      if (Date.now() >= deadline) {
        markIncomplete()
        break
      }
      const batch: ExternalMessage[] = await findWithDecryption(
        targetEm,
        ExternalMessage,
        {
          ...base,
          senderIdentifier: { $ne: null },
          ...(!hasPhoneLookup ? { senderIdentifierHash: null } : {}),
          ...(lastMsgId ? { id: { $gt: lastMsgId } } : {}),
        },
        { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
        decryptScope,
      )
      if (batch.length === 0) break
      for (const msg of batch) {
        lastMsgId = msg.id
        if (messageMap.has(msg.id)) continue
        stats.fallbackScanned += 1
        if (looksLikeEncryptedPayload(msg.senderIdentifier) || isEncryptedPayloadShape(msg.senderIdentifier)) {
          markIncomplete()
          continue
        }
        if (identifierMatchesLookup(msg.senderIdentifier, emailSet, phoneNormalizedSet, phoneDigitsSet)) {
          messageMap.set(msg.id, msg)
          stats.fallbackMatched += 1
        }
      }
      if (batch.length < SCAN_BATCH_SIZE) break
    }
  }

  logger.info('Completed external_message privacy identifier lookup', {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId ?? null,
    hashScanned: stats.hashScanned,
    hashMatched: stats.hashMatched,
    fallbackScanned: stats.fallbackScanned,
    fallbackMatched: stats.fallbackMatched,
    incomplete: stats.incomplete,
  })

  return { messages: Array.from(messageMap.values()), stats }
}

export type IntegrationCredentialsDeleter = {
  deleteForUser?: (input: { tenantId: string; userId: string; organizationId?: string | null }) => Promise<number>
}

type ResolvedChannelRecords = {
  channels: CommunicationChannel[]
  conversations: ExternalConversation[]
  assignedConversations: ExternalConversation[]
  externalMessages: ExternalMessage[]
  channelLinks: MessageChannelLink[]
  reactions: MessageReaction[]
}

export function createCommunicationChannelsPrivacyHandler(
  em: EntityManager,
  integrationCredentialsService?: IntegrationCredentialsDeleter | null,
): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
    opts?: PrivacyFindSubjectsOptions,
  ): Promise<ResolvedChannelRecords> => {
    const empty: ResolvedChannelRecords = {
      channels: [],
      conversations: [],
      assignedConversations: [],
      externalMessages: [],
      channelLinks: [],
      reactions: [],
    }
    if (!request.scope.tenantId) return empty

    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }
    const subject = request.subject
    const emails = getLookupValuesByKind(request.lookup, 'email')
    const phones = getLookupValuesByKind(request.lookup, 'phone')

    const emailSet = new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))
    const phoneNormalizedSet = new Set(phones.map((p) => normalizePrivacyIdentifierValue(p, 'phone_e164')).filter(Boolean))
    const phoneDigitsSet = new Set(phones.map((p) => normalizePhoneDigits(p)).filter((d) => d.length >= 6))

    let channels: CommunicationChannel[] = []
    let assignedConversations: ExternalConversation[] = []
    const conversationMap = new Map<string, ExternalConversation>()
    const messageMap = new Map<string, ExternalMessage>()
    const linkMap = new Map<string, MessageChannelLink>()
    const reactionMap = new Map<string, MessageReaction>()

    if (subject?.kind === 'auth:user' && UUID_RE.test(subject.id)) {
      const [userChannels, userReactions, userAssigned] = await Promise.all([
        findWithDecryption(targetEm, CommunicationChannel, { ...base, userId: subject.id }, undefined, decryptScope),
        targetEm.find(MessageReaction, { ...base, reactedByUserId: subject.id }),
        findWithDecryption(targetEm, ExternalConversation, { ...base, assignedUserId: subject.id }, undefined, decryptScope),
      ])
      channels = userChannels
      assignedConversations = userAssigned
      for (const reaction of userReactions) reactionMap.set(reaction.id, reaction)
    }

    if (subject?.kind === 'customers:person' && UUID_RE.test(subject.id)) {
      const personConversations = await findWithDecryption(
        targetEm,
        ExternalConversation,
        { ...base, contactPersonId: subject.id },
        undefined,
        decryptScope,
      )
      for (const conv of personConversations) conversationMap.set(conv.id, conv)
    }

    if (emailSet.size > 0 || phoneNormalizedSet.size > 0 || phoneDigitsSet.size > 0) {
      const markIncomplete = opts?.markScanIncomplete ?? (() => {
        throw new Error('[internal] Communication channel privacy scan did not complete')
      })
      const deadline = opts?.deadlineMs ?? Date.now() + DEFAULT_SCAN_BUDGET_MS
      const { messages: matchedMessages } = await findExternalMessagesByLookup(
        targetEm,
        request.scope,
        { emails, phones },
        { deadlineMs: deadline, markScanIncomplete: markIncomplete },
      )
      for (const msg of matchedMessages) {
        messageMap.set(msg.id, msg)
      }

      let lastReactionId: string | null = null
      for (;;) {
        if (Date.now() >= deadline) {
          markIncomplete()
          break
        }
        const batch: MessageReaction[] = await findWithDecryption(
          targetEm,
          MessageReaction,
          {
            ...base,
            reactedByExternalId: { $ne: null },
            ...(lastReactionId ? { id: { $gt: lastReactionId } } : {}),
          },
          { orderBy: { id: 'asc' }, limit: SCAN_BATCH_SIZE },
          decryptScope,
        )
        if (batch.length === 0) break
        for (const reaction of batch) {
          lastReactionId = reaction.id
          if (looksLikeEncryptedPayload(reaction.reactedByExternalId)) {
            markIncomplete()
            continue
          }
          if (identifierMatchesLookup(reaction.reactedByExternalId, emailSet, phoneNormalizedSet, phoneDigitsSet)) {
            reactionMap.set(reaction.id, reaction)
          }
        }
        if (batch.length < SCAN_BATCH_SIZE) break
      }
    }

    const msgConvIds = Array.from(
      new Set(Array.from(messageMap.values()).map((msg) => msg.conversationId).filter((id) => !conversationMap.has(id))),
    )
    if (msgConvIds.length > 0) {
      const extraConvs = await findWithDecryption(
        targetEm,
        ExternalConversation,
        { ...base, id: { $in: msgConvIds } },
        undefined,
        decryptScope,
      )
      for (const conv of extraConvs) conversationMap.set(conv.id, conv)
    }

    const conversationIds = Array.from(conversationMap.keys())
    if (conversationIds.length > 0) {
      const [convMessages, convLinks] = await Promise.all([
        findWithDecryption(
          targetEm,
          ExternalMessage,
          { ...base, conversationId: { $in: conversationIds } },
          undefined,
          decryptScope,
        ),
        findWithDecryption(
          targetEm,
          MessageChannelLink,
          { ...base, externalConversationId: { $in: conversationIds } },
          undefined,
          decryptScope,
        ),
      ])
      for (const msg of convMessages) messageMap.set(msg.id, msg)
      for (const link of convLinks) linkMap.set(link.id, link)
    }

    const messageIds = Array.from(messageMap.keys())
    if (messageIds.length > 0) {
      const msgLinks = await findWithDecryption(
        targetEm,
        MessageChannelLink,
        { ...base, externalMessageId: { $in: messageIds } },
        undefined,
        decryptScope,
      )
      for (const link of msgLinks) linkMap.set(link.id, link)
    }

    return {
      channels,
      conversations: Array.from(conversationMap.values()),
      assignedConversations,
      externalMessages: Array.from(messageMap.values()),
      channelLinks: Array.from(linkMap.values()),
      reactions: Array.from(reactionMap.values()),
    }
  }

  return {
    async findSubjects(
      scope: PrivacyScope,
      lookup: PrivacyLookup,
      opts?: PrivacyFindSubjectsOptions,
    ): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const base = scopeWhere(scope)
      const found = new Map<string, PrivacySubject>()
      const add = (kind: string, id: string) => found.set(`${kind}:${id}`, { kind, id })

      const userIds = getLookupValuesByKind(lookup, 'user_id').filter((id) => UUID_RE.test(id))
      if (userIds.length > 0) {
        const [chs, reacts] = await Promise.all([
          em.find(CommunicationChannel, { ...base, userId: { $in: userIds } }, { fields: ['userId'] }),
          em.find(MessageReaction, { ...base, reactedByUserId: { $in: userIds } }, { fields: ['reactedByUserId'] }),
        ])
        for (const ch of chs) {
          if (ch.userId) add('auth:user', ch.userId)
        }
        for (const react of reacts) {
          if (react.reactedByUserId) add('auth:user', react.reactedByUserId)
        }
      }

      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      if (personIds.length > 0) {
        const convs = await findWithDecryption(
          em,
          ExternalConversation,
          { ...base, contactPersonId: { $in: personIds } },
          { fields: ['contactPersonId'] },
          { tenantId: scope.tenantId, organizationId: scope.organizationId },
        )
        for (const conv of convs) {
          if (conv.contactPersonId) add('customers:person', conv.contactPersonId)
        }
      }

      const emails = getLookupValuesByKind(lookup, 'email')
      const phones = getLookupValuesByKind(lookup, 'phone')
      if (emails.length > 0 || phones.length > 0) {
        const resolved = await resolveRecords(em, { scope, lookup }, opts)
        for (const conv of resolved.conversations) {
          if (conv.contactPersonId && UUID_RE.test(conv.contactPersonId)) {
            add('customers:person', conv.contactPersonId)
          }
        }
      }

      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const sections = [
        ...(records.channels.length > 0 ? [{ key: 'communication_channels', records: records.channels.length }] : []),
        ...(records.conversations.length > 0 ? [{ key: 'external_conversations', records: records.conversations.length }] : []),
        ...(records.externalMessages.length > 0 ? [{ key: 'external_messages', records: records.externalMessages.length }] : []),
        ...(records.channelLinks.length > 0 ? [{ key: 'message_channel_links', records: records.channelLinks.length }] : []),
        ...(records.reactions.length > 0 ? [{ key: 'message_reactions', records: records.reactions.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []

      if (records.channels.length > 0) {
        sections.push({
          key: 'communication_channels',
          records: records.channels.map((ch) => ({
            id: ch.id,
            providerKey: ch.providerKey,
            channelType: ch.channelType,
            displayName: ch.displayName,
            externalIdentifier: ch.externalIdentifier ?? null,
            inboundSources: ch.inboundSources ?? null,
            status: ch.status,
            isActive: ch.isActive,
            createdAt: toIso(ch.createdAt),
          })),
        })
      }

      if (records.conversations.length > 0) {
        sections.push({
          key: 'external_conversations',
          records: records.conversations.map((conv) => ({
            id: conv.id,
            channelId: conv.channelId,
            subject: conv.subject ?? null,
            contactPersonId: conv.contactPersonId ?? null,
            lastMessageAt: toIso(conv.lastMessageAt),
            createdAt: toIso(conv.createdAt),
          })),
        })
      }

      if (records.externalMessages.length > 0) {
        sections.push({
          key: 'external_messages',
          records: records.externalMessages.map((msg) => ({
            id: msg.id,
            conversationId: msg.conversationId,
            direction: msg.direction,
            senderIdentifier: msg.senderIdentifier ?? null,
            senderDisplayName: msg.senderDisplayName ?? null,
            providerTimestamp: toIso(msg.providerTimestamp),
            createdAt: toIso(msg.createdAt),
          })),
        })
      }

      if (records.channelLinks.length > 0) {
        sections.push({
          key: 'message_channel_links',
          records: records.channelLinks.map((link) => ({
            id: link.id,
            messageId: link.messageId,
            externalConversationId: link.externalConversationId,
            direction: link.direction,
            providerKey: link.providerKey,
            channelType: link.channelType,
            deliveryStatus: link.deliveryStatus,
            createdAt: toIso(link.createdAt),
          })),
        })
      }

      if (records.reactions.length > 0) {
        sections.push({
          key: 'message_reactions',
          records: records.reactions.map((react) => ({
            id: react.id,
            messageId: react.messageId,
            emoji: react.emoji,
            reactedByDisplayName: react.reactedByDisplayName ?? null,
            createdAt: toIso(react.createdAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)
        const inboundLinks = records.channelLinks.filter((link) => link.direction === 'inbound')
        const convToAnonymizeMap = new Map<string, ExternalConversation>()
        for (const conv of records.conversations) convToAnonymizeMap.set(conv.id, conv)
        for (const conv of records.assignedConversations) convToAnonymizeMap.set(conv.id, conv)
        const allConversations = Array.from(convToAnonymizeMap.values())

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        const orgId = request.scope.organizationId ?? null

        for (const ch of records.channels) {
          const ref: PrivacyRecordRef = { entityType: 'communication_channels:communication_channel', recordId: ch.id, organizationId: ch.organizationId ?? orgId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const conv of allConversations) {
          const ref: PrivacyRecordRef = { entityType: 'communication_channels:external_conversation', recordId: conv.id, organizationId: conv.organizationId ?? orgId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const msg of records.externalMessages) {
          const ref: PrivacyRecordRef = { entityType: 'communication_channels:external_message', recordId: msg.id, organizationId: msg.organizationId ?? orgId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const link of inboundLinks) {
          const ref: PrivacyRecordRef = { entityType: 'communication_channels:message_channel_link', recordId: link.id, organizationId: link.organizationId ?? orgId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }
        for (const react of records.reactions) {
          const ref: PrivacyRecordRef = { entityType: 'communication_channels:message_reaction', recordId: react.id, organizationId: react.organizationId ?? orgId }
          touched.push(ref)
          deletedRefs.push(ref)
        }

        const anonymizedCount =
          records.channels.length
          + allConversations.length
          + records.externalMessages.length
          + inboundLinks.length
        const deletedCount = records.reactions.length

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.channels.length > 0 ? [{ table: 'communication_channels', action: 'anonymize' as const, count: records.channels.length }] : []),
          ...(allConversations.length > 0 ? [{ table: 'external_conversations', action: 'anonymize' as const, count: allConversations.length }] : []),
          ...(records.externalMessages.length > 0 ? [{ table: 'external_messages', action: 'anonymize' as const, count: records.externalMessages.length }] : []),
          ...(inboundLinks.length > 0 ? [{ table: 'message_channel_links', action: 'anonymize' as const, count: inboundLinks.length }] : []),
          ...(records.reactions.length > 0 ? [{ table: 'message_reactions', action: 'delete' as const, count: records.reactions.length }] : []),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedCount,
            anonymized: anonymizedCount,
            retained: [],
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        const now = new Date()
        for (const ch of records.channels) {
          ch.isPrimary = false
          ch.externalIdentifier = null
          ch.channelState = null
          ch.inboundSources = null
          ch.inboundSourcesUpdatedAt = now
          ch.lastError = 'privacy-erased'
          ch.lastPolledAt = now
          bumpChannelLifecycleGeneration(ch, {
            status: 'disconnected',
            isActive: false,
            credentialsRef: null,
          })
        }

        for (const conv of records.conversations) {
          conv.subject = null
          conv.contactPersonId = null
        }

        for (const conv of records.assignedConversations) {
          conv.assignedUserId = null
        }

        for (const msg of records.externalMessages) {
          msg.senderIdentifier = null
          msg.senderIdentifierHash = null
          msg.senderDisplayName = null
        }

        for (const link of inboundLinks) {
          link.channelPayload = null
          link.channelMetadata = null
          link.interactiveState = null
        }

        if (records.reactions.length > 0) {
          await ownerEm.nativeDelete(MessageReaction, {
            id: { $in: records.reactions.map((r) => r.id) },
          })
        }

        await ownerEm.flush()

        if (
          request.subject?.kind === 'auth:user'
          && UUID_RE.test(request.subject.id)
          && integrationCredentialsService?.deleteForUser
        ) {
          await integrationCredentialsService.deleteForUser({
            tenantId: request.scope.tenantId,
            userId: request.subject.id,
            ...(request.scope.organizationId ? { organizationId: request.scope.organizationId } : {}),
          })
        }

        return {
          deleted: deletedCount,
          anonymized: anonymizedCount,
          retained: [],
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
