import type { EntityManager } from '@mikro-orm/postgresql'
import type { SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '../../auth/data/entities'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from './composeSourceChannelType'
import { SYSTEM_SENDER_USER_ID } from './constants'
import type { InboundMessagePredicate } from './participantScope'

export type TechnicalSenderMessageLike = {
  id: string
  senderUserId?: string | null
  sourceEntityType?: string | null
  idempotencyKey?: string | null
}

export type TechnicalSenderScope = {
  tenantId: string
  organizationId: string | null
}

type BuildInboundMessagePredicate = (
  eb: Parameters<InboundMessagePredicate>[0],
  scope: TechnicalSenderScope,
) => ReturnType<InboundMessagePredicate>

type FindInboundChannelMessageIds = (
  em: EntityManager,
  scope: TechnicalSenderScope,
  messageIds: readonly string[],
) => Promise<ReadonlySet<string>>

const INGEST_IDEMPOTENCY_PREFIX = 'cc:'

function tryResolveOptionalService<T>(
  container: SoftResolver | null | undefined,
  name: string,
): T | undefined {
  if (!container || typeof container.resolve !== 'function') return undefined
  try {
    const resolved = container.resolve(name, { allowUnregistered: true }) as T | null | undefined
    return resolved ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Synchronous check for messages whose `senderUserId` is unequivocally a
 * technical/system placeholder rather than a human author:
 *   1. The sentinel system sender UUID (`00000000-...`).
 *   2. An ingested external-conversation message stamped with the `cc:` ingest
 *      dedup key (`composeMessageSchema` never accepts `idempotencyKey` from
 *      HTTP callers, so operator replies never carry it).
 */
export function hasStaticTechnicalSender(
  message: Pick<TechnicalSenderMessageLike, 'senderUserId' | 'sourceEntityType' | 'idempotencyKey'>,
): boolean {
  if (message.senderUserId === SYSTEM_SENDER_USER_ID) return true
  if (
    message.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE
    && typeof message.idempotencyKey === 'string'
    && message.idempotencyKey.startsWith(INGEST_IDEMPOTENCY_PREFIX)
  ) {
    return true
  }
  return false
}

/**
 * Resolve the optional channels-hub SQL predicate identifying inbound
 * `message_channel_links` rows. Returns `null` when the hub is absent.
 */
export function resolveInboundMessageSqlPredicate(
  container: SoftResolver | null | undefined,
  scope: TechnicalSenderScope,
): InboundMessagePredicate | null {
  if (!scope.tenantId) return null
  const build = tryResolveOptionalService<BuildInboundMessagePredicate>(
    container,
    'communicationChannelsBuildInboundMessagePredicate',
  )
  if (typeof build !== 'function') return null
  const normalizedScope = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId ?? null,
  }
  return (eb) => build(eb, normalizedScope)
}

/**
 * Return the subset of `messages` whose `senderUserId` is a technical sender
 * (ingested external/channel message or sentinel system sender) and therefore
 * MUST NOT grant author-side privileges (read, list, delete, edit, forward,
 * attachment management, audit visibility, or reply-recipient inclusion).
 *
 * Uses one batched DI lookup (`communicationChannelsIsInboundMessage`) only for
 * external-conversation messages not already classified statically, so internal
 * messages and modern `cc:`-keyed inbound messages pay zero extra queries.
 * Fails closed on DB lookup errors by classifying unresolved external-channel
 * candidates as technical-sender messages so sender shortcuts cannot widen access.
 */
export async function resolveTechnicalSenderMessageIds(
  container: SoftResolver | null | undefined,
  em: EntityManager,
  scope: TechnicalSenderScope,
  messages: readonly TechnicalSenderMessageLike[],
): Promise<Set<string>> {
  const technicalIds = new Set<string>()
  if (messages.length === 0) return technicalIds

  const channelCandidateIds: string[] = []
  for (const message of messages) {
    if (hasStaticTechnicalSender(message)) {
      technicalIds.add(message.id)
      continue
    }
    if (message.sourceEntityType === EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE) {
      channelCandidateIds.push(message.id)
    }
  }

  if (channelCandidateIds.length === 0 || !scope.tenantId) return technicalIds

  const findInbound = tryResolveOptionalService<FindInboundChannelMessageIds>(
    container,
    'communicationChannelsIsInboundMessage',
  )
  if (typeof findInbound !== 'function') return technicalIds

  try {
    const inboundIds = await findInbound(
      em,
      { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
      channelCandidateIds,
    )
    for (const id of inboundIds) technicalIds.add(id)
  } catch (error) {
    reportTelemetryError(error, {
      module: 'messages',
      code: 'messages.technical_sender_lookup_failed',
      attributes: {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? undefined,
      },
    })
    // Fail closed: if we cannot verify whether a channel-conversation message
    // is inbound, refuse to grant sender-only author privileges on it.
    for (const id of channelCandidateIds) technicalIds.add(id)
  }

  return technicalIds
}

export async function isTechnicalSenderMessage(
  container: SoftResolver | null | undefined,
  em: EntityManager,
  scope: TechnicalSenderScope,
  message: TechnicalSenderMessageLike,
): Promise<boolean> {
  if (hasStaticTechnicalSender(message)) return true
  if (message.sourceEntityType !== EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE) return false
  const technicalIds = await resolveTechnicalSenderMessageIds(container, em, scope, [message])
  return technicalIds.has(message.id)
}

/**
 * Defense-in-depth check used by `replyMessageCommand`: returns `true` when
 * `userId` is the sentinel UUID or a non-human (`service` / `agent`) user row,
 * so a channel/system service principal is never auto-added as an internal
 * reply recipient even if an inbound link were absent.
 */
export async function isNonHumanSenderUser(
  em: EntityManager,
  tenantId: string,
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId || userId === SYSTEM_SENDER_USER_ID) return true
  if (!tenantId) return false
  try {
    const user = await em.findOne(
      User,
      { id: userId, tenantId, deletedAt: null },
      { fields: ['id', 'kind'] },
    )
    return user?.kind === 'service' || user?.kind === 'agent'
  } catch (error) {
    reportTelemetryError(error, {
      module: 'messages',
      code: 'messages.non_human_sender_lookup_failed',
      attributes: { tenantId },
    })
    return false
  }
}
