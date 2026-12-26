import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerInteraction } from '../data/entities'
import { resolveUserNames } from './userNames'
import { buildEmailVisibilityMikroFilter } from './visibilityFilter'
import { buildInteractionOccurredAtOrderBy } from './interactionOrderBy'
import type { ConversationShareGrant } from './conversationShares'

/**
 * Read model that turns a Person's email `CustomerInteraction` rows into
 * Gmail-style threads for the CRM Person page.
 *
 * The Person↔email anchor lives only on `CustomerInteraction`
 * (`interactionType='email'`, `externalMessageId` → `MessageChannelLink.id`).
 * The thread grouping key and the rich per-message content (From/To/Cc, body,
 * direction) live in the communication_channels hub. We read the hub entities
 * by their string class names — the same cross-module pattern used by
 * `link-channel-message-handler.ts` — so the customers module never imports the
 * hub's entity classes (root AGENTS.md: no direct ORM relationships between
 * modules).
 */

export type EmailThreadDirection = 'inbound' | 'outbound'

export type PersonEmailMessage = {
  id: string
  /** Open Mercato `messages.message` id — used as `parentMessageId` when replying so the reply joins this thread. */
  messageId: string | null
  /** RFC2822 Message-ID of this email — used as `In-Reply-To` on a reply. */
  rfcMessageId: string | null
  /** RFC2822 References chain for this email. */
  references: string[]
  direction: EmailThreadDirection
  fromName: string | null
  fromEmail: string | null
  /**
   * True when the viewer is the author of this message. Outbound email carries
   * no `from` header in `channelMetadata`, so the sender label cannot be derived
   * from the addresses — and since conversation/channel sharing lets a teammate
   * read someone else's outbound mail, direction alone is not the author either.
   */
  authoredByViewer: boolean
  delivery?: { userChannelId: string; retryScheduled: boolean; deliveryFailureId: string | null }
  /** Display label of the sending colleague; null for the viewer's own mail and for inbound. */
  authorName: string | null
  to: string[]
  cc: string[]
  subject: string | null
  bodyText: string | null
  sentAt: string | null
  providerKey: string | null
}

export type PersonEmailThread = {
  threadKey: string
  subject: string | null
  preview: string | null
  participants: string[]
  lastMessageAt: string | null
  messageCount: number
  providerKey: string | null
  lastDirection: EmailThreadDirection
  messages: PersonEmailMessage[]
}

export type BuildPersonEmailThreadsOptions = {
  personId: string
  tenantId: string
  organizationId: string | null
  viewerUserId: string | null
  userFeatures: string[] | null | undefined
  /**
   * Conversation shares that widen this viewer's access. Optional and fail-closed:
   * omitting it yields the strict owner-only view.
   */
  sharedConversations?: ConversationShareGrant[]
  /** Channels marked as shared team mailboxes; optional and fail-closed. */
  sharedChannelIds?: string[]
  maxThreads?: number
  maxMessagesPerThread?: number
}

const DEFAULT_MAX_THREADS = 50
const DEFAULT_MAX_MESSAGES_PER_THREAD = 200
const PREVIEW_LENGTH = 140

type JsonRecord = Record<string, unknown>

/** Extracts `{ email, name }[]` from the many shapes a channel address field can take. */
function extractAddresses(value: unknown): Array<{ email: string; name: string | null }> {
  const out: Array<{ email: string; name: string | null }> = []
  const pushOne = (item: unknown): void => {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed) out.push({ email: trimmed, name: null })
      return
    }
    if (item && typeof item === 'object') {
      const rec = item as JsonRecord
      const address = typeof rec.address === 'string' ? rec.address.trim() : null
      const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : null
      if (address) out.push({ email: address, name })
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) pushOne(item)
  } else {
    pushOne(value)
  }
  return out
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return null
}

function toStringArray(...values: unknown[]): string[] {
  for (const value of values) {
    if (Array.isArray(value)) {
      const strings = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      if (strings.length > 0) return strings
    }
  }
  return []
}

function truncate(value: string | null): string | null {
  if (!value) return value
  const collapsed = value.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= PREVIEW_LENGTH) return collapsed
  return `${collapsed.slice(0, PREVIEW_LENGTH - 1)}…`
}

export type EmailThreadLinkContext = { occurredAt: Date | null; authorUserId: string | null }

export type EmailThreadMessageEntry = {
  message: PersonEmailMessage
  threadKey: string
  /** Author of an outbound message, not viewer-relative. Always null for inbound mail. */
  authorUserId: string | null
}

export type BuildThreadMessageDtosOptions = {
  messageById: ReadonlyMap<string, JsonRecord>
  personId?: string
  linkContextById: ReadonlyMap<string, EmailThreadLinkContext>
  viewerUserId: string | null
  authorNames: ReadonlyMap<string, string>
}

/**
 * Turns already-chosen channel links into per-message DTOs, one per message.
 * Shared by the Emails tab and the thread summary so both read a message the
 * same way.
 */
export function buildThreadMessageDtos(
  links: ReadonlyArray<JsonRecord>,
  opts: BuildThreadMessageDtosOptions,
): EmailThreadMessageEntry[] {
  const entries: EmailThreadMessageEntry[] = []
  // A "send separately" message has one link per recipient; one Person shows it once.
  const renderedMessageIds = new Set<string>()
  for (const link of links) {
    const linkId = typeof link.id === 'string' ? (link.id as string) : null
    if (!linkId) continue
    const linkMessageId = typeof link.messageId === 'string' ? (link.messageId as string) : null
    if (linkMessageId) {
      if (renderedMessageIds.has(linkMessageId)) continue
      renderedMessageIds.add(linkMessageId)
    }
    const direction: EmailThreadDirection = link.direction === 'outbound' ? 'outbound' : 'inbound'
    // `authorUserId` on the interaction is the MAILBOX OWNER, which on an
    // inbound message is the recipient, not the sender — so authorship is an
    // outbound-only notion. Inbound senders are named by the `from` header.
    const authorUserId = direction === 'outbound' ? opts.linkContextById.get(linkId)?.authorUserId ?? null : null
    const authoredByViewer = !!opts.viewerUserId && !!authorUserId && authorUserId === opts.viewerUserId
    const providerKey = typeof link.providerKey === 'string' ? (link.providerKey as string) : null
    const payload = (link.channelPayload ?? null) as JsonRecord | null
    const meta = (link.channelMetadata ?? null) as JsonRecord | null
    const messageId = typeof link.messageId === 'string' ? (link.messageId as string) : null
    const message = messageId ? opts.messageById.get(messageId) ?? null : null
    const retryScheduled = link.deliveryStatus === 'pending'
    const deliveryFailureId = typeof meta?.deliveryFailureId === 'string' ? meta.deliveryFailureId : null
    const delivery = authoredByViewer && opts.personId && meta?.crmPersonId === opts.personId &&
      message?.senderUserId === opts.viewerUserId && typeof message?.sourceEntityId === 'string' &&
      (retryScheduled || deliveryFailureId)
      ? { userChannelId: message.sourceEntityId, retryScheduled, deliveryFailureId }
      : null

    // Outbound addresses live in channelMetadata; inbound in channelPayload.
    // Prefer the direction-appropriate source, fall back to the other.
    const primary = direction === 'outbound' ? meta : payload
    const secondary = direction === 'outbound' ? payload : meta
    const fromList = extractAddresses(primary?.from ?? secondary?.from)
    const toList = extractAddresses(primary?.to ?? secondary?.to)
    const ccList = extractAddresses(primary?.cc ?? secondary?.cc)

    const subject = firstString(
      primary?.subject,
      secondary?.subject,
      typeof message?.subject === 'string' ? message.subject : null,
    )
    const bodyText = firstString(
      direction === 'outbound' ? meta?.bodyText : payload?.text,
      direction === 'outbound' ? payload?.text : meta?.bodyText,
      typeof message?.body === 'string' ? message.body : null,
    )

    const messageSentAt = message?.sentAt instanceof Date || typeof message?.sentAt === 'string'
      ? new Date(message.sentAt)
      : null
    const sentAt = messageSentAt && !Number.isNaN(messageSentAt.getTime())
      ? messageSentAt.toISOString()
      : null

    const threadKey =
      (typeof message?.threadId === 'string' && message.threadId ? message.threadId : null) ??
      (messageId ? `message:${messageId}` : `link:${linkId}`)

    const dto: PersonEmailMessage = {
      id: linkId,
      messageId,
      rfcMessageId: firstString(primary?.messageId, secondary?.messageId),
      references: toStringArray(primary?.references, secondary?.references),
      direction,
      fromName: fromList[0]?.name ?? null,
      fromEmail: fromList[0]?.email ?? null,
      authoredByViewer,
      ...(delivery ? { delivery } : {}),
      authorName: authoredByViewer ? null : authorUserId ? opts.authorNames.get(authorUserId) ?? null : null,
      to: toList.map((a) => a.email),
      cc: ccList.map((a) => a.email),
      subject,
      bodyText,
      sentAt,
      providerKey,
    }
    entries.push({ message: dto, threadKey, authorUserId })
  }
  return entries
}

/**
 * Builds the per-Person email-thread read model. Pure data assembly — callers
 * are responsible for auth and scoping (tenantId/organizationId required).
 */
export async function buildPersonEmailThreads(
  em: EntityManager,
  opts: BuildPersonEmailThreadsOptions,
): Promise<PersonEmailThread[]> {
  const {
    personId,
    tenantId,
    organizationId,
    viewerUserId,
    userFeatures,
    sharedConversations,
    sharedChannelIds,
    maxThreads = DEFAULT_MAX_THREADS,
    maxMessagesPerThread = DEFAULT_MAX_MESSAGES_PER_THREAD,
  } = opts

  // ── (1) Load the Person's email interactions (the Person↔email anchor) ──
  const interactionWhere: JsonRecord = {
    entity: personId,
    interactionType: 'email',
    deletedAt: null,
    tenantId,
  }
  if (organizationId) interactionWhere.organizationId = organizationId

  // Per-email visibility (v1: strict owner-only, no admin bypass) — the CRM
  // Person page applies the SAME rule as every other interactions read path via
  // `buildEmailVisibilityMikroFilter`, so the Emails tab and the `/interactions`
  // timeline can never disagree about who sees an email:
  //   - `visibility = 'shared'` is visible to every user with CRM access to this
  //     Person (lets a teammate pick up a handed-off thread),
  //   - `visibility = 'private'` is visible ONLY to its author (the mailbox
  //     owner) — never to teammates, not even an admin/superadmin (team
  //     oversight is a deliberate v2 follow-up),
  //   - legacy/unset rows (`visibility IS NULL`) stay visible so pre-existing
  //     CRM history is never silently hidden.
  // Fail-closed: a null viewer (API-key caller) never matches the author arm, so
  // it only ever sees shared/legacy rows — never anyone's private email.
  // Merge the WHOLE fragment. Cherry-picking `.$or` here would silently discard
  // any other arm the predicate grows, which fails OPEN at a compile-clean call
  // site — the exact hazard the fragment contract now documents.
  Object.assign(
    interactionWhere,
    buildEmailVisibilityMikroFilter({
      currentUserId: viewerUserId,
      userFeatures,
      sharedConversations,
      sharedChannelIds,
    }),
  )

  // `customer_interaction.title`/`body` are encrypted at rest, so reads go
  // through `findWithDecryption` even though we only consume non-encrypted
  // columns here — this keeps the encrypted-entity contract intact.
  const dscope = { tenantId, organizationId: organizationId ?? null }
  const interactions = (await findWithDecryption(
    em,
    CustomerInteraction,
    interactionWhere as never,
    {
      orderBy: buildInteractionOccurredAtOrderBy('desc'),
      limit: maxThreads * 20,
    },
    dscope,
  )) as CustomerInteraction[]

  const linkIdByInteraction = new Map<string, { occurredAt: Date | null; authorUserId: string | null }>()
  const linkIds: string[] = []
  for (const interaction of interactions) {
    const linkId = interaction.externalMessageId
    if (!linkId || linkIdByInteraction.has(linkId)) continue
    linkIdByInteraction.set(linkId, {
      occurredAt: interaction.occurredAt ?? null,
      authorUserId: interaction.authorUserId ?? null,
    })
    linkIds.push(linkId)
  }
  if (linkIds.length === 0) return []

  // ── (2) Resolve MessageChannelLink rows (rich content + direction) ──────
  const linkWhere: JsonRecord = { id: { $in: linkIds }, tenantId }
  if (organizationId) linkWhere.organizationId = organizationId
  const links = (await findWithDecryption(
    em,
    'MessageChannelLink' as never,
    linkWhere as never,
    undefined,
    dscope,
  )) as JsonRecord[]

  // ── (3) Resolve hub Message rows (the authoritative thread grouping) ────
  const messageIds = Array.from(
    new Set(
      links
        .map((link) => (typeof link.messageId === 'string' ? (link.messageId as string) : null))
        .filter((value): value is string => !!value),
    ),
  )
  const messageById = new Map<string, JsonRecord>()
  if (messageIds.length > 0) {
    const messageWhere: JsonRecord = { id: { $in: messageIds }, tenantId }
    if (organizationId) messageWhere.organizationId = organizationId
    const messages = (await findWithDecryption(
      em,
      'Message' as never,
      messageWhere as never,
      undefined,
      dscope,
    )) as JsonRecord[]
    for (const message of messages) {
      if (typeof message.id === 'string') messageById.set(message.id, message)
    }
  }

  // ── (3b) Resolve sender labels for colleagues' messages ─────────────────
  //
  // Only for authors other than the viewer: their own mail renders as "You" and
  // needs no lookup. A shared conversation is exactly the case where a message
  // the viewer did not write shows up in their thread list, so without this the
  // UI would have to fall back on direction and misattribute it to the reader.
  const foreignAuthorIds = Array.from(
    new Set(
      Array.from(linkIdByInteraction.values())
        .map((entry) => entry.authorUserId)
        .filter((id): id is string => !!id && id !== viewerUserId),
    ),
  )
  const authorNames = foreignAuthorIds.length
    ? await resolveUserNames(em, tenantId, organizationId, foreignAuthorIds)
    : new Map<string, string>()

  // ── (4) Build per-message DTOs grouped by thread ────────────────────────
  const threadsByKey = new Map<string, PersonEmailThread>()

  const entries = buildThreadMessageDtos(links, {
    messageById,
    personId,
    linkContextById: linkIdByInteraction,
    viewerUserId,
    authorNames,
  })
  for (const { message: dto, threadKey } of entries) {
    const existing = threadsByKey.get(threadKey)
    if (existing) {
      existing.messages.push(dto)
    } else {
      threadsByKey.set(threadKey, {
        threadKey,
        subject: dto.subject,
        preview: null,
        participants: [],
        lastMessageAt: dto.sentAt,
        messageCount: 0,
        providerKey: dto.providerKey,
        lastDirection: dto.direction,
        messages: [dto],
      })
    }
  }

  // ── (5) Finalize thread summaries ───────────────────────────────────────
  const threads: PersonEmailThread[] = []
  for (const thread of threadsByKey.values()) {
    thread.messages.sort((left, right) => compareNullableIsochronological(
      left.sentAt,
      right.sentAt,
      left.id,
      right.id,
    ))
    const datedMessages = thread.messages.filter((message) => message.sentAt !== null)
    const undatedMessages = thread.messages.filter((message) => message.sentAt === null)
    if (thread.messages.length > maxMessagesPerThread) {
      const retainedDatedMessages = maxMessagesPerThread > 0
        ? datedMessages.slice(-maxMessagesPerThread)
        : []
      const remainingSlots = Math.max(0, maxMessagesPerThread - retainedDatedMessages.length)
      const retainedUndatedMessages = remainingSlots > 0
        ? undatedMessages.slice(-remainingSlots)
        : []
      thread.messages = [...retainedDatedMessages, ...retainedUndatedMessages]
    }
    const retainedDatedMessages = thread.messages.filter((message) => message.sentAt !== null)
    const latestDatedMessage = retainedDatedMessages[retainedDatedMessages.length - 1]
    const summaryMessage = latestDatedMessage ?? thread.messages[thread.messages.length - 1]
    const firstWithSubject = thread.messages.find((m) => m.subject)
    const participantSet = new Set<string>()
    for (const message of thread.messages) {
      // External counterpart = the "from" for inbound, the "to" for outbound.
      if (message.direction === 'inbound' && message.fromEmail) participantSet.add(message.fromEmail)
      if (message.direction === 'outbound') message.to.forEach((email) => participantSet.add(email))
    }
    thread.subject = firstWithSubject?.subject ?? thread.subject
    thread.preview = truncate(summaryMessage?.bodyText ?? null)
    thread.participants = Array.from(participantSet)
    thread.lastMessageAt = latestDatedMessage?.sentAt ?? null
    thread.lastDirection = summaryMessage?.direction ?? thread.lastDirection
    thread.providerKey = summaryMessage?.providerKey ?? thread.providerKey
    thread.messageCount = thread.messages.length
    threads.push(thread)
  }

  threads.sort((left, right) => compareNullableIsochronological(
    left.lastMessageAt,
    right.lastMessageAt,
    left.threadKey,
    right.threadKey,
    'desc',
  ))
  return threads.slice(0, maxThreads)
}

function compareNullableIsochronological(
  leftValue: string | null,
  rightValue: string | null,
  leftTieBreaker: string,
  rightTieBreaker: string,
  direction: 'asc' | 'desc' = 'asc',
): number {
  if (leftValue === rightValue) {
    const tie = leftTieBreaker.localeCompare(rightTieBreaker)
    return direction === 'asc' ? tie : -tie
  }
  if (leftValue === null) return 1
  if (rightValue === null) return -1
  return direction === 'asc'
    ? leftValue.localeCompare(rightValue)
    : rightValue.localeCompare(leftValue)
}

export type PersonEmailMessageAccessOptions = Pick<
  BuildPersonEmailThreadsOptions,
  'personId' | 'tenantId' | 'organizationId' | 'viewerUserId' | 'userFeatures' | 'sharedConversations' | 'sharedChannelIds'
> & {
  /** Open Mercato `messages.message` id the caller wants to reply to. */
  messageId: string
}

/**
 * Whether `messageId` is on this Person's email history as the viewer sees it —
 * i.e. whether {@link buildPersonEmailThreads} would show it to them.
 *
 * Walks the same anchor (email `CustomerInteraction` → `MessageChannelLink` →
 * message) with the same scope and the same visibility predicate, so a reply
 * from the Person page can only name a parent the Emails tab could have shown:
 * the viewer's own mail, shared or legacy mail, a conversation shared for THIS
 * Person, or a shared team mailbox. Callers remain responsible for resolving the
 * Person in scope first.
 */
export async function isMessageOnPersonEmailHistory(
  em: EntityManager,
  opts: PersonEmailMessageAccessOptions,
): Promise<boolean> {
  const { personId, tenantId, organizationId, messageId } = opts
  const dscope = { tenantId, organizationId: organizationId ?? null }

  const linkWhere: JsonRecord = { messageId, tenantId }
  if (organizationId) linkWhere.organizationId = organizationId
  const links = (await findWithDecryption(
    em,
    'MessageChannelLink' as never,
    linkWhere as never,
    undefined,
    dscope,
  )) as JsonRecord[]
  const linkIds = links
    .map((link) => (typeof link.id === 'string' ? (link.id as string) : null))
    .filter((value): value is string => !!value)
  if (linkIds.length === 0) return false

  const interactionWhere: JsonRecord = {
    entity: personId,
    interactionType: 'email',
    deletedAt: null,
    tenantId,
    externalMessageId: { $in: linkIds },
  }
  if (organizationId) interactionWhere.organizationId = organizationId
  Object.assign(
    interactionWhere,
    buildEmailVisibilityMikroFilter({
      currentUserId: opts.viewerUserId,
      userFeatures: opts.userFeatures,
      sharedConversations: opts.sharedConversations,
      sharedChannelIds: opts.sharedChannelIds,
    }),
  )
  const visible = await em.count(CustomerInteraction, interactionWhere as never)
  return visible > 0
}

const THREAD_READER_LIMIT = 200
const THREAD_MESSAGE_CHUNK = 50

/** Structural view of the messages-owned `messageThreadReader` DI port. */
export type EmailThreadMessageReader = {
  listThreadMessageIds(
    scope: { tenantId: string; organizationId: string | null },
    messageId: string,
    options?: { limit?: number },
  ): Promise<{ threadKey: string; messages: Array<{ id: string; updatedAt: string | null }> } | null>
}

export type EmailThreadWindowEntry = {
  messageId: string
  updatedAt: string | null
  linkId: string
  authorUserId: string | null
  occurredAt: Date | null
}

export type EmailThreadMembership =
  | { ok: true; threadKey: string; window: EmailThreadWindowEntry[] }
  | { ok: false; reason: 'unavailable' | 'not_found' }

export type ResolveEmailThreadMembershipOptions = {
  /** The clicked email interaction. Its own readability is the caller's check. */
  anchor: { entityId: string; externalMessageId: string }
  tenantId: string
  organizationId: string
  viewerUserId: string | null
  sharedConversations?: ConversationShareGrant[]
  sharedChannelIds?: string[]
  /** `null` when the messages module is not registered. */
  threadReader: EmailThreadMessageReader | null
  /** Record-level read guard for interaction ids (`customers:customer_interaction`). */
  filterReadableInteractionIds: (ids: readonly string[]) => Promise<string[]>
  windowSize: number
}

function isMissingEntityMetadata(error: unknown): boolean {
  return error instanceof Error && error.name === 'MetadataError'
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

/**
 * The summary window of the anchor email's thread as THIS viewer sees it: the
 * latest `windowSize` messages of the thread that are anchored to the same CRM
 * record and pass the timeline's email-visibility rule and the record guard.
 *
 * Ids only. No message body, link payload or interaction title is selected, so
 * a cache hit decrypts no email content. The window order is the thread
 * reader's (newest first), which makes it deterministic and lets the walk stop
 * as soon as the window is full.
 */
export async function resolveEmailThreadMembership(
  em: EntityManager,
  opts: ResolveEmailThreadMembershipOptions,
): Promise<EmailThreadMembership> {
  const { tenantId, organizationId } = opts
  const dscope = { tenantId, organizationId }
  if (!opts.threadReader) return { ok: false, reason: 'unavailable' }

  let anchorLink: JsonRecord | null
  try {
    anchorLink = (await findOneWithDecryption(
      em,
      'MessageChannelLink' as never,
      { id: opts.anchor.externalMessageId, tenantId, organizationId } as never,
      { fields: ['id', 'messageId'], disableIdentityMap: true } as never,
      dscope,
    )) as JsonRecord | null
  } catch (error) {
    if (isMissingEntityMetadata(error)) return { ok: false, reason: 'unavailable' }
    throw error
  }
  const anchorMessageId = typeof anchorLink?.messageId === 'string' ? anchorLink.messageId : null
  if (!anchorMessageId) return { ok: false, reason: 'not_found' }

  const thread = await opts.threadReader.listThreadMessageIds(dscope, anchorMessageId, { limit: THREAD_READER_LIMIT })
  if (!thread) return { ok: false, reason: 'not_found' }

  const visibility = buildEmailVisibilityMikroFilter({
    currentUserId: opts.viewerUserId,
    userFeatures: undefined,
    sharedConversations: opts.sharedConversations,
    sharedChannelIds: opts.sharedChannelIds,
  })
  const window: EmailThreadWindowEntry[] = []

  for (const messages of chunk(thread.messages, THREAD_MESSAGE_CHUNK)) {
    const links = (await findWithDecryption(
      em,
      'MessageChannelLink' as never,
      { messageId: { $in: messages.map((message) => message.id) }, tenantId, organizationId } as never,
      { fields: ['id', 'messageId'], disableIdentityMap: true } as never,
      dscope,
    )) as JsonRecord[]
    const messageIdByLinkId = new Map<string, string>()
    for (const link of links) {
      if (typeof link.id === 'string' && typeof link.messageId === 'string') {
        messageIdByLinkId.set(link.id, link.messageId)
      }
    }

    if (messageIdByLinkId.size === 0) continue

    const interactionWhere: JsonRecord = {
      entity: opts.anchor.entityId,
      interactionType: 'email',
      deletedAt: null,
      tenantId,
      organizationId,
      externalMessageId: { $in: Array.from(messageIdByLinkId.keys()) },
    }
    Object.assign(interactionWhere, visibility)
    const interactions: Array<Pick<CustomerInteraction, 'id' | 'externalMessageId' | 'occurredAt' | 'authorUserId'>> =
      await findWithDecryption(
        em,
        CustomerInteraction,
        interactionWhere as never,
        { fields: ['id', 'externalMessageId', 'occurredAt', 'authorUserId'], disableIdentityMap: true } as never,
        dscope,
      )
    if (interactions.length === 0) continue

    const readableIds = new Set(
      await opts.filterReadableInteractionIds(interactions.map((interaction) => interaction.id)),
    )
    const chosenByMessageId = new Map<string, EmailThreadWindowEntry>()
    for (const interaction of interactions) {
      const linkId = interaction.externalMessageId
      if (!linkId || !readableIds.has(interaction.id)) continue
      const messageId = messageIdByLinkId.get(linkId)
      if (!messageId) continue
      const current = chosenByMessageId.get(messageId)
      if (current && current.linkId <= linkId) continue
      chosenByMessageId.set(messageId, {
        messageId,
        updatedAt: null,
        linkId,
        authorUserId: interaction.authorUserId ?? null,
        occurredAt: interaction.occurredAt ?? null,
      })
    }

    for (const message of messages) {
      const chosen = chosenByMessageId.get(message.id)
      if (!chosen) continue
      window.push({ ...chosen, updatedAt: message.updatedAt })
      if (window.length >= opts.windowSize) return { ok: true, threadKey: thread.threadKey, window }
    }
  }

  return { ok: true, threadKey: thread.threadKey, window }
}

export type LoadEmailThreadWindowMessagesOptions = {
  window: readonly EmailThreadWindowEntry[]
  tenantId: string
  organizationId: string
}

/**
 * Loads and decrypts the content of a summary window, in window order (newest
 * first). Called only when a summary has to be generated. The entries carry
 * the viewer-independent `authorUserId`; the viewer-relative DTO fields are
 * built with no viewer and no names, and callers must not use them.
 */
export async function loadEmailThreadWindowMessages(
  em: EntityManager,
  opts: LoadEmailThreadWindowMessagesOptions,
): Promise<EmailThreadMessageEntry[]> {
  const { window, tenantId, organizationId } = opts
  if (window.length === 0) return []
  const dscope = { tenantId, organizationId }
  const [links, messages] = await Promise.all([
    findWithDecryption(
      em,
      'MessageChannelLink' as never,
      { id: { $in: window.map((entry) => entry.linkId) }, tenantId, organizationId } as never,
      undefined,
      dscope,
    ) as Promise<JsonRecord[]>,
    findWithDecryption(
      em,
      'Message' as never,
      { id: { $in: window.map((entry) => entry.messageId) }, tenantId, organizationId } as never,
      undefined,
      dscope,
    ) as Promise<JsonRecord[]>,
  ])
  const linkById = new Map<string, JsonRecord>()
  for (const link of links) {
    if (typeof link.id === 'string') linkById.set(link.id, link)
  }
  const messageById = new Map<string, JsonRecord>()
  for (const message of messages) {
    if (typeof message.id === 'string') messageById.set(message.id, message)
  }
  const orderedLinks = window
    .map((entry) => linkById.get(entry.linkId))
    .filter((link): link is JsonRecord => !!link)
  return buildThreadMessageDtos(orderedLinks, {
    messageById,
    linkContextById: new Map(
      window.map((entry) => [entry.linkId, { occurredAt: entry.occurredAt, authorUserId: entry.authorUserId }]),
    ),
    viewerUserId: null,
    authorNames: new Map(),
  })
}
