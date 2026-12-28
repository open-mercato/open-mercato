import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CustomerEmailConversationShare, CustomerEntity, CustomerInteraction } from '../data/entities'
import { findPeopleByAddresses, normalizeAddresses } from './findPeopleByAddresses'
import { emitCustomersEvent } from '../events'
import { INTERACTION_STATUS_COMPLETED } from './interactionStatus'
import { CRM_OUTREACH_POLICY_ID } from './outreachSuppression'
import { NO_EMAIL_BROWSER_RECIPIENT } from './visibilityFilter'

/**
 * Shared implementation for the link-channel-message subscribers.
 *
 * The auto-discovery scanner requires a single string `event` value on each
 * subscriber file. Because we must handle both `communication_channels.message.received`
 * AND `.sent`, we use TWO thin subscriber files (link-channel-message-received.ts
 * and link-channel-message-sent.ts) that both delegate here.
 */

// ── Types ─────────────────────────────────────────────────────────────────

/**
 * Payload emitted by `communication_channels.message.received` and
 * `communication_channels.message.sent`.
 *
 * The canonical field is `channelLinkId` (as emitted by the hub). The alias
 * `messageChannelLinkId` is kept for test stubs and legacy compatibility.
 */
type LinkChannelMessagePayload = {
  eventType?: string
  /** UUID of the MessageChannelLink row (canonical hub field name). */
  channelLinkId?: string
  /** Alias used in some older stubs / test payloads. Prefer channelLinkId. */
  messageChannelLinkId?: string
  channelId?: string | null
  tenantId?: string
  organizationId?: string | null
  providerKey?: string | null
  direction?: 'inbound' | 'outbound' | null
  /**
   * The provider's own receive/send time, carried by the hub on the event
   * (#6095). An ISO string when the event rode the queue, a Date for an
   * in-process emit. Absent on events enqueued before the field existed and on
   * adapters that supply no timestamp.
   */
  providerTimestamp?: string | Date | null
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

// ── Constants ─────────────────────────────────────────────────────────────

const POSTGRES_UNIQUE_VIOLATION = '23505'
// Matches `SEND_AS_USER_SOURCE_ENTITY_TYPE` in `messages` without importing
// from that optional module (`wms` enables `customers` without `messages`).
// Pinned against the canonical export in `link-channel-message.test.ts`.
const SEND_AS_USER_SOURCE_ENTITY_TYPE = 'communication_channels.send_as_user'

// ── Main handler ──────────────────────────────────────────────────────────

export default async function handler(
  payload: LinkChannelMessagePayload,
  ctx: SubscriberContext,
): Promise<void> {
  // Resolve the link ID from either field name.
  const linkId = payload?.channelLinkId ?? payload?.messageChannelLinkId
  if (typeof linkId !== 'string' || !linkId) return

  // Fail-closed when tenantId is missing — unscoped queries are unsafe.
  if (typeof payload.tenantId !== 'string' || !payload.tenantId) return

  const tenantId = payload.tenantId
  const organizationId = typeof payload.organizationId === 'string' && payload.organizationId.trim().length > 0
    ? payload.organizationId.trim()
    : null
  // CustomerEntity and CustomerInteraction are organization-scoped. Without an
  // organization id, fail closed instead of linking tenant-wide by email/thread.
  if (!organizationId) return
  const dscope = { tenantId, organizationId }

  // em.fork() gives us an isolated identity map for this event.
  const em = (ctx.resolve('em') as EntityManager).fork()

  // ── (1) Load the MessageChannelLink row ───────────────────────────────
  //
  // The customers module MUST NOT import MessageChannelLink from the
  // communication_channels module (cross-module ORM boundary rule in AGENTS.md).
  // We use the entity class name as a string so MikroORM's identity map resolves
  // it at runtime — the generated entity registry includes the hub's entities.
  // Read through findOneWithDecryption so any encrypted columns on the hub
  // entity are transparently decrypted (per the Encryption section in AGENTS.md).
  const link = (await findOneWithDecryption(
    em,
    'MessageChannelLink' as any,
    { id: linkId, tenantId, organizationId } as any,
    undefined,
    dscope,
  )) as Record<string, unknown> | null

  if (!link) return

  const metaJson = (link.channelMetadata ?? null) as Record<string, unknown> | null
  const payloadJson = (link.channelPayload ?? null) as Record<string, unknown> | null

  // ── (2) Resolve the channel to get its owner userId ───────────────────
  //
  // The channel.userId is needed for two purposes:
  //   - authorUserId on the CustomerInteraction row
  //   - default visibility ('private' for user-scoped, 'shared' for tenant-scoped)
  //
  // We look up the channel only when channelId is provided in the event payload.
  let channelUserId: string | null = null
  let channelShared = false
  // Denormalized onto each interaction so a read path can ask "is this row's
  // channel shared?" without a three-join hop. NULL when the event carried no
  // channelId — every predicate treats that as not shared (fail closed).
  const resolvedChannelId: string | null =
    typeof payload.channelId === 'string' && payload.channelId ? payload.channelId : null
  if (typeof payload.channelId === 'string' && payload.channelId) {
    const channel = (await findOneWithDecryption(
      em,
      'CommunicationChannel' as any,
      { id: payload.channelId, tenantId, organizationId } as any,
      undefined,
      dscope,
    )) as { userId?: string | null; visibility?: string | null; deletedAt?: Date | null } | null
    channelUserId = channel?.userId ?? null
    channelShared = channel?.visibility === 'shared' && !channel.deletedAt
  }

  const message = typeof link.messageId === 'string'
    ? await findOneWithDecryption(
        em,
        'Message' as never,
        { id: link.messageId, ...dscope, deletedAt: null } as never,
        undefined,
        dscope,
      ) as LinkedMessage | null
    : null
  const occurredAt = resolveEmailOccurredAt(message, payload)

  // ── (3) Collect recipient addresses ───────────────────────────────────
  //
  // The channel metadata shape differs by provider and direction:
  //   - Outbound (Gmail): subject/to/cc/bcc/from are in channelMetadata
  //     (merged from GmailEmailNativeMetadata by deliver-outbound-message.ts)
  //   - Inbound (Gmail): from/to/cc/bcc/subject are in channelPayload
  //     (from NormalizedInboundMessage.channelPayload)
  //
  // We check channelMetadata first (works for outbound + any provider that
  // writes addresses there), then fall back to channelPayload for inbound.
  const rawAddresses: unknown[] = []

  // For inbound IMAP messages we ALWAYS read addresses from `channelPayload`,
  // not `channelMetadata`. The IMAP adapter stores raw provider headers in
  // `channelMetadata` (where `from` is a JSON-stringified string that's
  // useless for address matching), and the structured normalized addresses
  // in `channelPayload.from` / `.to` / `.cc` / `.bcc`. Reading metadata
  // first poisoned `rawAddresses` with stringified-JSON garbage so the
  // payload-fallback never ran.
  //
  // Priority: payloadJson (canonical normalized shape) → metaJson fallback
  // (for legacy/outbound providers that still write addresses there).
  if (payloadJson) {
    collectAddressField(rawAddresses, payloadJson.from)
    collectAddressField(rawAddresses, payloadJson.to)
    collectAddressField(rawAddresses, payloadJson.cc)
    collectAddressField(rawAddresses, payloadJson.bcc)
  }

  if (rawAddresses.length === 0 && metaJson) {
    collectAddressField(rawAddresses, metaJson.from)
    collectAddressField(rawAddresses, metaJson.to)
    collectAddressField(rawAddresses, metaJson.cc)
    collectAddressField(rawAddresses, metaJson.bcc)
  }

  const normalized = normalizeAddresses(rawAddresses as string[])

  const crmPersonId = await resolveAuthorizedComposePerson(em, ctx, {
    scope: dscope,
    link,
    message,
    metadata: metaJson,
    channelId: resolvedChannelId,
    channelUserId,
  })

  // Early exit: no addresses AND no hint → nothing to link.
  if (normalized.length === 0 && !crmPersonId) {
    // Before giving up, try threading-inheritance (TC-CRM-EMAIL-005).
    await handleThreadingInheritance(em, link, linkId, tenantId, organizationId, channelUserId, resolvedChannelId, channelShared, metaJson, payloadJson, occurredAt)
    return
  }

  // ── (5) Resolve People by address ────────────────────────────────────
  const matched = await findPeopleByAddresses(em, normalized, tenantId, organizationId)
  const personIdSet = new Set<string>(matched.map((m) => m.id))
  if (crmPersonId) personIdSet.add(crmPersonId)

  if (personIdSet.size === 0) {
    // Try threading-inheritance before giving up.
    await handleThreadingInheritance(em, link, linkId, tenantId, organizationId, channelUserId, resolvedChannelId, channelShared, metaJson, payloadJson, occurredAt)
    return
  }

  const visibility = resolveVisibility(channelUserId, crmPersonId ? metaJson?.crmVisibility : undefined)

  // ── (7) Extract subject / body / timestamps ───────────────────────────
  const subject =
    typeof metaJson?.subject === 'string'
      ? (metaJson!.subject as string)
      : typeof payloadJson?.subject === 'string'
        ? (payloadJson!.subject as string)
        : null

  const bodyText =
    typeof metaJson?.bodyText === 'string'
      ? (metaJson!.bodyText as string)
      : typeof payloadJson?.text === 'string'
        ? (payloadJson!.text as string)
        : null

  const providerKey =
    typeof link.providerKey === 'string' ? (link.providerKey as string) : null

  // ── (8) INSERT one CustomerInteraction per matched Person ─────────────
  await persistInteractions(
    em,
    personIdSet,
    {
      linkId,
      tenantId,
      organizationId,
      interactionType: 'email',
      title: subject,
      body: bodyText,
      authorUserId: channelUserId,
      occurredAt,
      visibility,
      channelProviderKey: providerKey,
      channelId: resolvedChannelId,
      channelShared,
    },
  )
}

// ── Threading-inheritance fallback ────────────────────────────────────────

/**
 * When direct address matching finds 0 people AND crmPersonId is absent, look
 * up parent message references from channelMetadata (`inReplyTo` + `references`).
 *
 * For each reference (an RFC2822 Message-ID), find a prior MessageChannelLink
 * in this tenant whose `channelMetadata.messageId` matches. For each such
 * parent link, find any existing email CustomerInteraction rows where
 * `externalMessageId = parent.id` — and link THIS message to the same Persons.
 *
 * This enables TC-CRM-EMAIL-005: a reply from an unknown address is still
 * attached to alice's timeline because the original thread was.
 */
async function handleThreadingInheritance(
  em: EntityManager,
  _link: Record<string, unknown>,
  linkId: string,
  tenantId: string,
  organizationId: string,
  channelUserId: string | null,
  channelId: string | null,
  channelShared: boolean,
  metaJson: Record<string, unknown> | null,
  payloadJson: Record<string, unknown> | null,
  occurredAt: Date | null,
): Promise<void> {
  // ── Primary: inherit Person(s) from the hub's authoritative thread ──────
  //
  // The hub threads an inbound reply into the same `messages.message.thread_id`
  // as the outbound that started the conversation (via the thread token /
  // subject+participants matcher). That outbound is already linked to the CRM
  // Person (through the `crmPersonId` hint set by the compose route). So a reply
  // inherits the Person of any existing email interaction in the same thread.
  //
  // This is the dependable join where the alternatives are not:
  //   - Address matching (`findPeopleByAddresses`) filters the *encrypted*
  //     `primary_email` column by a plaintext value, which never matches when
  //     tenant data encryption is on (ciphertext != plaintext).
  //   - RFC Message-IDs are rewritten by some providers (e.g. Gmail) on send,
  //     so the legacy In-Reply-To/References inheritance below also misses.
  // The hub thread id survives both, so we resolve by it first.
  // "Send separately" links are skipped: each recipient's copy is private to its
  // Person, so a reply inherits it only through its own Message-ID (fallback below).
  const inboundMessageId = typeof _link.messageId === 'string' ? _link.messageId : null
  if (inboundMessageId) {
    const threadPersonRows = (await em.getConnection().execute(
      `SELECT DISTINCT ci.entity_id AS entity_id
       FROM messages inbound_m
       JOIN messages thread_m ON thread_m.thread_id = inbound_m.thread_id
       JOIN message_channel_links mcl ON mcl.message_id = thread_m.id
       JOIN customer_interactions ci ON ci.external_message_id = mcl.id
       WHERE inbound_m.id = ?
         AND inbound_m.tenant_id = ?
         AND inbound_m.organization_id = ?
         AND inbound_m.deleted_at IS NULL
         AND inbound_m.thread_id IS NOT NULL
         AND thread_m.tenant_id = ?
         AND thread_m.organization_id = ?
         AND thread_m.deleted_at IS NULL
         AND mcl.tenant_id = ?
         AND mcl.organization_id = ?
         AND mcl.external_participant_id IS NULL
         AND ci.tenant_id = ?
         AND ci.organization_id = ?
         AND ci.interaction_type = 'email'
         AND ci.deleted_at IS NULL
         AND ci.entity_id IS NOT NULL
       LIMIT 200`,
      [
        inboundMessageId,
        tenantId,
        organizationId,
        tenantId,
        organizationId,
        tenantId,
        organizationId,
        tenantId,
        organizationId,
      ],
    )) as Array<{ entity_id: string }>
    const threadPersonIds = new Set<string>(
      threadPersonRows.map((row) => row.entity_id).filter((id): id is string => !!id),
    )
    if (threadPersonIds.size > 0) {
      const subject =
        typeof metaJson?.subject === 'string'
          ? (metaJson.subject as string)
          : typeof payloadJson?.subject === 'string'
            ? (payloadJson.subject as string)
            : null
      const bodyText =
        typeof payloadJson?.text === 'string'
          ? (payloadJson.text as string)
          : typeof metaJson?.bodyText === 'string'
            ? (metaJson.bodyText as string)
            : null
      const providerKey = typeof _link.providerKey === 'string' ? (_link.providerKey as string) : null
      await persistInteractions(em, threadPersonIds, {
        linkId,
        tenantId,
        organizationId,
        interactionType: 'email',
        title: subject,
        body: bodyText,
        authorUserId: channelUserId,
        occurredAt,
        visibility: resolveVisibility(channelUserId),
        channelProviderKey: providerKey,
        channelId,
        channelShared,
      })
      return
    }
  }

  // ── Fallback: legacy In-Reply-To / References Message-ID inheritance ─────
  // Collect reference message-ids from inReplyTo + references
  const refIds: string[] = []
  const inReplyTo =
    typeof metaJson?.inReplyTo === 'string'
      ? stripBrackets(metaJson!.inReplyTo as string)
      : typeof payloadJson?.inReplyTo === 'string'
        ? stripBrackets(payloadJson!.inReplyTo as string)
        : null
  if (inReplyTo) refIds.push(inReplyTo)

  const refs =
    Array.isArray(metaJson?.references)
      ? (metaJson!.references as unknown[])
      : Array.isArray(payloadJson?.references)
        ? (payloadJson!.references as unknown[])
        : []
  for (const r of refs) {
    if (typeof r === 'string') {
      const stripped = stripBrackets(r)
      if (stripped && !refIds.includes(stripped)) refIds.push(stripped)
    }
  }

  if (refIds.length === 0) return

  // Find parent MessageChannelLinks whose channelMetadata.messageId is in refIds.
  // Bounded lookup: narrow to the candidate Message-IDs directly in SQL instead
  // of loading every link in the tenant and filtering in JS (which does not scale
  // on a busy mailbox — this path runs for every inbound reply that didn't match a
  // Person by address). channel_metadata is NOT an encrypted column, so a
  // parameterized raw query is safe; we match both bracketed (`<id>`) and
  // unbracketed (`id`) Message-ID storage forms, capped to a sane page.
  const dscope = { tenantId, organizationId }
  const messageIdCandidates = Array.from(
    new Set(refIds.flatMap((ref) => [ref, `<${ref}>`])),
  )
  const placeholders = messageIdCandidates.map(() => '?').join(', ')
  const parentLinkRows = (await em.getConnection().execute(
    `SELECT id FROM message_channel_links
     WHERE tenant_id = ?
       AND organization_id = ?
       AND channel_metadata->>'messageId' IN (${placeholders})
     LIMIT 200`,
    [tenantId, organizationId, ...messageIdCandidates],
  )) as Array<{ id: string }>

  const matchedParentIds = parentLinkRows.map((parentLink) => parentLink.id)

  if (matchedParentIds.length === 0) return

  // Find existing email CustomerInteraction rows for those parent links.
  const parentInteractions = (await findWithDecryption(
    em,
    CustomerInteraction,
    {
      externalMessageId: { $in: matchedParentIds },
      tenantId,
      organizationId,
      interactionType: 'email',
      deletedAt: null,
    } as any,
    undefined,
    dscope,
  )) as Array<{ entity: { id: string } }>

  const inheritedPersonIdSet = new Set<string>(
    parentInteractions.map((pi) => pi.entity?.id).filter(Boolean) as string[],
  )

  if (inheritedPersonIdSet.size === 0) return

  const visibility = resolveVisibility(channelUserId)
  const link = _link
  const inheritedMeta = (link.channelMetadata ?? null) as Record<string, unknown> | null
  const subject =
    typeof inheritedMeta?.subject === 'string' ? (inheritedMeta.subject as string) : null
  const providerKey =
    typeof link.providerKey === 'string' ? (link.providerKey as string) : null

  await persistInteractions(
    em,
    inheritedPersonIdSet,
    {
      linkId,
      tenantId,
      organizationId,
      interactionType: 'email',
      title: subject,
      body: null,
      authorUserId: channelUserId,
      occurredAt,
      visibility,
      channelProviderKey: providerKey,
      channelId,
      channelShared,
    },
  )
}

type LinkedMessage = {
  sentAt?: Date | null
  senderUserId?: string
  sourceEntityType?: string | null
  sourceEntityId?: string | null
}

async function resolveAuthorizedComposePerson(
  em: EntityManager,
  ctx: SubscriberContext,
  { scope, link, message, metadata, channelId, channelUserId }: {
    scope: { tenantId: string; organizationId: string }
    link: Record<string, unknown>
    message: LinkedMessage | null
    metadata: Record<string, unknown> | null
    channelId: string | null
    channelUserId: string | null
  },
): Promise<string | null> {
  if (
    link.direction !== 'outbound' ||
    !channelId || !channelUserId ||
    message?.senderUserId !== channelUserId ||
    message.sourceEntityType !== SEND_AS_USER_SOURCE_ENTITY_TYPE ||
    message.sourceEntityId !== channelId
  ) return null

  const personId = z.string().uuid().safeParse(metadata?.crmPersonId)
  if (!personId.success) return null
  const policyIds = metadata?.outboundRequiredPolicyIds
  const policyContext = metadata?.outboundPolicyContext
  if (
    !Array.isArray(policyIds) || !policyIds.includes(CRM_OUTREACH_POLICY_ID) ||
    !policyContext || typeof policyContext !== 'object' ||
    !('personId' in policyContext) || policyContext.personId !== personId.data
  ) return null

  const rbac = tryResolve<Pick<RbacService, 'userHasAllFeatures'>>(ctx, 'rbacService')
  if (!(await rbac?.userHasAllFeatures(channelUserId, ['customers.email.compose'], scope))) return null

  const person = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: personId.data, kind: 'person', ...scope, deletedAt: null },
    undefined,
    scope,
  )
  return person ? personId.data : null
}

function resolveEmailOccurredAt(
  message: LinkedMessage | null,
  payload: LinkChannelMessagePayload,
): Date | null {
  if (message) return message.sentAt ?? null
  const carried = payload.providerTimestamp
  const providerTimestamp = carried instanceof Date
    ? carried
    : typeof carried === 'string' && carried ? new Date(carried) : null
  return providerTimestamp && !Number.isNaN(providerTimestamp.getTime()) ? providerTimestamp : null
}

// ── Helpers ───────────────────────────────────────────────────────────────

interface InteractionData {
  linkId: string
  tenantId: string
  organizationId: string
  interactionType: string
  title: string | null
  body: string | null
  authorUserId: string | null
  occurredAt: Date | null
  visibility: 'private' | 'shared'
  channelProviderKey: string | null
  /**
   * Denormalized channel id, so a read path can ask "is this row's channel
   * shared?" without a three-join hop. NULL when the event carried no channelId
   * (the predicate then treats the row as not shared — fail closed).
   */
  channelId: string | null
  channelShared: boolean
}

async function loadOwnSharedPersonIds(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  ownerUserId: string,
  personIds: readonly string[],
): Promise<Set<string>> {
  if (personIds.length === 0) return new Set()
  try {
    const rows = (await em.find(CustomerEmailConversationShare, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      ownerUserId,
      personEntity: { $in: [...personIds] },
      deletedAt: null,
    } as never)) as unknown as Array<{ personEntity?: string | { id?: string | null } | null }>
    const sharedPersonIds = new Set<string>()
    if (!Array.isArray(rows)) return sharedPersonIds
    for (const row of rows) {
      const personId = typeof row?.personEntity === 'string'
        ? row.personEntity
        : row?.personEntity?.id
      if (typeof personId === 'string' && personId.length > 0) {
        sharedPersonIds.add(personId)
      }
    }
    return sharedPersonIds
  } catch (error: unknown) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'customers',
        code: 'customers.email_link_share_lookup_failed',
      })
    } catch {
      /* telemetry failures must not abort email linking */
    }
    return new Set()
  }
}

async function persistInteractions(
  em: EntityManager,
  personIdSet: Set<string>,
  data: InteractionData,
): Promise<void> {
  const persisted: Array<{ personId: string; interactionId: string }> = []
  for (const personId of personIdSet) {
    // Fork per row so a unique-violation on one row doesn't poison the identity
    // map for subsequent rows. The parent em's connection pool is reused.
    const rowEm = em.fork()
    // Use em.getReference so we satisfy the ManyToOne relation without a
    // redundant SELECT — MikroORM will flush the FK column directly.
    const entityRef = rowEm.getReference(CustomerEntity, personId)
    const interaction = rowEm.create(CustomerInteraction, {
      tenantId: data.tenantId,
      organizationId: data.organizationId,
      entity: entityRef,
      interactionType: data.interactionType,
      title: data.title,
      body: data.body,
      authorUserId: data.authorUserId,
      occurredAt: data.occurredAt,
      // Emails are logged AFTER they're sent/received — they are not
      // scheduled work. Without an explicit status the entity default
      // ('planned') combined with a past `occurredAt` makes the activity
      // timeline render the email as "overdue", which is the wrong UX.
      // The canonical terminal-success value is `INTERACTION_STATUS_COMPLETED`
      // ('done'); see `lib/interactionStatus.ts` for the open/terminal semantics.
      status: INTERACTION_STATUS_COMPLETED,
      externalMessageId: data.linkId,
      visibility: data.visibility,
      channelProviderKey: data.channelProviderKey,
      channelId: data.channelId,
    } as any)
    try {
      await rowEm.flush()
    } catch (err) {
      // Idempotency: swallow unique-violation on (entity_id, external_message_id).
      // The partial unique index `customer_interactions_email_dedupe_uq` guarantees
      // at-most-once semantics across retries.
      const code = (err as { code?: string }).code
      if (code !== POSTGRES_UNIQUE_VIOLATION) throw err
      // Duplicate (retried delivery) — already linked, skip the refresh signal.
      continue
    }
    persisted.push({ personId, interactionId: interaction.id })
  }

  if (persisted.length === 0) return

  const authorUserId = typeof data.authorUserId === 'string' && data.authorUserId.trim().length > 0
    ? data.authorUserId.trim()
    : null
  const sharedPersonIds = data.visibility === 'private' && !data.channelShared && authorUserId
    ? await loadOwnSharedPersonIds(
        em,
        { tenantId: data.tenantId, organizationId: data.organizationId },
        authorUserId,
        persisted.map((entry) => entry.personId),
      )
    : new Set<string>()

  for (const { personId, interactionId } of persisted) {
    const shared = data.visibility === 'shared' || data.channelShared || sharedPersonIds.has(personId)
    try {
      await emitCustomersEvent('customers.email.linked', {
        personId,
        interactionId,
        tenantId: data.tenantId,
        organizationId: data.organizationId,
        refreshId: randomUUID(),
        ...(!shared ? { recipientUserId: authorUserId ?? NO_EMAIL_BROWSER_RECIPIENT } : {}),
      })
    } catch {
      /* swallow — UI refresh signal is non-critical */
    }
  }
}

function resolveVisibility(
  channelUserId: string | null,
  composeVisibility?: unknown,
): 'private' | 'shared' {
  if (composeVisibility === 'shared' || composeVisibility === 'private') return composeVisibility
  // Tenant-scoped channels (no userId) → shared; user-scoped → private.
  return channelUserId ? 'private' : 'shared'
}

/**
 * Collect email address strings from a field that may be:
 *   - a plain string: 'alice@example.com'
 *   - an array of strings: ['alice@example.com', 'bob@example.com']
 *   - an object with an `address` property: { address: 'alice@example.com', name: 'Alice' }
 *   - an array of such objects
 */
function collectAddressField(out: unknown[], value: unknown): void {
  if (!value) return
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        out.push(item)
      } else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).address === 'string') {
        out.push((item as Record<string, unknown>).address as string)
      }
    }
    return
  }
  if (typeof value === 'object' && typeof (value as Record<string, unknown>).address === 'string') {
    out.push((value as Record<string, unknown>).address as string)
  }
}

function stripBrackets(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}
