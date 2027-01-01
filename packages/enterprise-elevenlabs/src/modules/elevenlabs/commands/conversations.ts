import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  ElevenLabsAgentBinding,
  ElevenLabsConversation,
  type ElevenLabsConversationStatus,
} from '../data/entities'
import { emitElevenLabsEvent, type ElevenLabsEventId } from '../events'
import {
  ACTIVE_CONVERSATION_STATUSES,
  computeConversationTimeline,
  isTransitionAllowed,
  resolveMaxConcurrentConversations,
} from '../lib/conversation-settings'
import { buildConversationEventPayload } from '../lib/conversation-events'
import { defaultElevenLabsJobEnqueuer, type ElevenLabsJobEnqueuer } from '../lib/queue'

const logger = createLogger('elevenlabs').child({ component: 'conversation-commands' })

export const CONVERSATION_RESOURCE_KIND = 'elevenlabs.conversation'
export const CONVERSATION_LIMIT_CODE = 'concurrency_limit'
export const CONVERSATION_INVALID_TRANSITION_CODE = 'invalid_transition'
export const CONVERSATION_BINDING_UNAVAILABLE_CODE = 'binding_unavailable'

const statusSchema = z.enum(['requested', 'in_progress', 'ending', 'completed', 'declined', 'missed', 'failed', 'expired'])
const safeCodeSchema = z.string().trim().regex(/^[a-z][a-z0-9_.-]{0,99}$/)

export const createConversationInputSchema = z.object({
  tenantId: z.uuid(),
  organizationId: z.uuid(),
  bindingId: z.uuid(),
  agentRunId: z.uuid(),
  inviteeKind: z.enum(['user', 'api_key', 'link']),
  inviteeRef: z.string().min(1).max(200),
  subject: z.object({ entityType: z.string().min(1).max(200), id: z.uuid() }).nullable(),
  context: z.record(z.string(), z.unknown()),
})
export type CreateConversationInput = z.infer<typeof createConversationInputSchema>

export type CreateConversationResult = {
  conversationId: string
  ringDeadline: string
  callDeadline: string
}

export const transitionConversationInputSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  organizationId: z.uuid(),
  to: statusSchema,
  from: z.array(statusSchema).min(1).optional(),
  remoteConversationId: z.string().trim().min(1).max(200).optional(),
  answeredAt: z.coerce.date().optional(),
  endedAt: z.coerce.date().optional(),
  deadlineAt: z.coerce.date().optional(),
  outcome: safeCodeSchema.nullable().optional(),
  lastError: safeCodeSchema.nullable().optional(),
})
export type TransitionConversationInput = z.input<typeof transitionConversationInputSchema>

export type TransitionConversationResult = {
  conversationId: string
  agentRunId: string | null
  bindingId: string
  from: ElevenLabsConversationStatus
  to: ElevenLabsConversationStatus
  changed: boolean
}

let jobEnqueuer: ElevenLabsJobEnqueuer = defaultElevenLabsJobEnqueuer

/** Test seam: replaces the queue producer. Returns the restore function. */
export function setConversationJobEnqueuer(next: ElevenLabsJobEnqueuer): () => void {
  const previous = jobEnqueuer
  jobEnqueuer = next
  return () => {
    jobEnqueuer = previous
  }
}

export function getConversationJobEnqueuer(): ElevenLabsJobEnqueuer {
  return jobEnqueuer
}

async function translated(status: number, code: string, key: string, fallback: string): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(status, { error: translate(key, fallback), code })
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

/** Event emitted when a conversation enters a status. `ending` and a direct `completed` both mean "ended". */
export function eventForTransition(
  from: ElevenLabsConversationStatus,
  to: ElevenLabsConversationStatus,
): ElevenLabsEventId | null {
  switch (to) {
    case 'in_progress':
      return 'elevenlabs.conversation.answered'
    case 'declined':
      return 'elevenlabs.conversation.declined'
    case 'missed':
      return 'elevenlabs.conversation.missed'
    case 'ending':
      return 'elevenlabs.conversation.ended'
    case 'completed':
      return from === 'in_progress' ? 'elevenlabs.conversation.ended' : null
    case 'failed':
    case 'expired':
      return 'elevenlabs.conversation.failed'
    default:
      return null
  }
}

export async function emitConversationEventSafely(eventId: ElevenLabsEventId, payload: Record<string, unknown>): Promise<void> {
  try {
    await emitElevenLabsEvent(eventId, payload, { persistent: true })
  } catch (error) {
    logger.warn('conversation event emit failed', { eventId, err: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.conversation_event_failed', attributes: { eventId } })
  }
}

/**
 * Creates the conversation in `requested`. The per-tenant concurrency limit counts conversations in
 * `requested | in_progress | ending` under a transaction-scoped advisory lock, so two starts cannot
 * both take the last slot. Schedules the ring-timeout job after commit.
 */
export const createConversationCommand: CommandHandler<CreateConversationInput, CreateConversationResult> = {
  id: 'elevenlabs.conversation.create',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = createConversationInputSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const limit = resolveMaxConcurrentConversations()
    const em = forkEm(ctx)
    const created = await em.transactional(async (tx) => {
      await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [`elevenlabs:conversations:${input.tenantId}`])
      const binding = await findOneWithDecryption(
        tx,
        ElevenLabsAgentBinding,
        { id: input.bindingId, tenantId: input.tenantId, organizationId: input.organizationId, deletedAt: null },
        undefined,
        { tenantId: input.tenantId, organizationId: input.organizationId },
      )
      if (!binding || !binding.isActive) {
        throw await translated(409, CONVERSATION_BINDING_UNAVAILABLE_CODE, 'elevenlabs.errors.bindingUnavailable', 'This voice agent binding is not active.')
      }
      const active = await tx.count(ElevenLabsConversation, {
        tenantId: input.tenantId,
        status: { $in: [...ACTIVE_CONVERSATION_STATUSES] },
      })
      if (active >= limit) {
        throw await translated(429, CONVERSATION_LIMIT_CODE, 'elevenlabs.errors.concurrencyLimit', 'Too many voice conversations are active. Try again later.')
      }
      const timeline = computeConversationTimeline(binding)
      const record = tx.create(ElevenLabsConversation, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        bindingId: binding.id,
        agentRunId: input.agentRunId,
        channel: 'browser',
        status: 'requested',
        subjectEntityType: input.subject?.entityType ?? null,
        subjectId: input.subject?.id ?? null,
        inviteeKind: input.inviteeKind,
        inviteeRef: input.inviteeRef,
        context: input.context,
        deadlineAt: timeline.ringDeadline,
        requestedAt: timeline.requestedAt,
      })
      await tx.flush()
      return { record, timeline }
    })

    const { record, timeline } = created
    await emitConversationEventSafely('elevenlabs.conversation.requested', {
      ...buildConversationEventPayload(record),
      inviteeKind: record.inviteeKind,
    })
    try {
      await jobEnqueuer.enqueueRingTimeout(
        { conversationId: record.id, tenantId: record.tenantId, organizationId: record.organizationId },
        timeline.ringDeadline.getTime() - Date.now(),
      )
    } catch (error) {
      logger.warn('ring-timeout job could not be scheduled; the AO deadline remains the backstop', {
        conversationId: record.id,
        err: error instanceof Error ? error.message : String(error),
      })
      getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.ring_timeout_enqueue_failed' })
    }
    return {
      conversationId: record.id,
      ringDeadline: timeline.ringDeadline.toISOString(),
      callDeadline: timeline.callDeadline.toISOString(),
    }
  },
  buildLog: async ({ result, input }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      replayable: false,
      actionLabel: translate('elevenlabs.audit.conversationRequested', 'Request ElevenLabs voice conversation'),
      resourceKind: CONVERSATION_RESOURCE_KIND,
      resourceId: result.conversationId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
  },
}

/**
 * The only writer of conversation status after creation. Locks the row, refuses a transition the
 * state machine does not allow (or whose expected `from` no longer holds), and is idempotent: a
 * repeated transition into the current status changes nothing. Not undoable: it records external facts.
 */
export const transitionConversationCommand: CommandHandler<TransitionConversationInput, TransitionConversationResult> = {
  id: 'elevenlabs.conversation.transition',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = transitionConversationInputSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const em = forkEm(ctx)
    const outcome = await em.transactional(async (tx) => {
      const record = await findOneWithDecryption(
        tx,
        ElevenLabsConversation,
        { id: input.id, tenantId: input.tenantId, organizationId: input.organizationId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId: input.tenantId, organizationId: input.organizationId },
      )
      if (!record) {
        throw await translated(404, 'conversation_not_found', 'elevenlabs.errors.conversationNotFound', 'Conversation not found.')
      }
      const from = record.status
      if (from === input.to) {
        return { record, from, changed: false }
      }
      if ((input.from && !input.from.includes(from)) || !isTransitionAllowed(from, input.to)) {
        throw await translated(409, CONVERSATION_INVALID_TRANSITION_CODE, 'elevenlabs.errors.invalidTransition', 'The conversation is no longer in a state that allows this action.')
      }
      record.status = input.to
      if (input.remoteConversationId !== undefined) record.remoteConversationId = input.remoteConversationId
      if (input.answeredAt !== undefined) record.answeredAt = input.answeredAt
      if (input.endedAt !== undefined) record.endedAt = input.endedAt
      if (input.deadlineAt !== undefined) record.deadlineAt = input.deadlineAt
      if (input.outcome !== undefined) record.outcome = input.outcome
      if (input.lastError !== undefined) record.lastError = input.lastError
      record.updatedAt = new Date()
      await tx.flush()
      return { record, from, changed: true }
    })

    const { record, from, changed } = outcome
    if (changed) {
      const eventId = eventForTransition(from, record.status)
      if (eventId) {
        await emitConversationEventSafely(eventId, buildConversationEventPayload(record))
      }
    }
    return {
      conversationId: record.id,
      agentRunId: record.agentRunId ?? null,
      bindingId: record.bindingId,
      from,
      to: record.status,
      changed,
    }
  },
  buildLog: async ({ result, input }) => {
    if (!result || !result.changed) return null
    const { translate } = await resolveTranslations()
    return {
      replayable: false,
      actionLabel: translate('elevenlabs.audit.conversationTransition', 'ElevenLabs conversation status changed'),
      resourceKind: CONVERSATION_RESOURCE_KIND,
      resourceId: result.conversationId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      changes: { status: { from: result.from, to: result.to } },
    }
  },
}

export const reissueLinkInputSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  organizationId: z.uuid(),
  inviteeRef: z.string().regex(/^[a-f0-9]{64}$/),
})
export type ReissueLinkInput = z.infer<typeof reissueLinkInputSchema>

/** Replaces the stored link-nonce hash of a ringing `link` conversation; the previous link stops working. */
export const reissueLinkCommand: CommandHandler<ReissueLinkInput, { conversationId: string }> = {
  id: 'elevenlabs.conversation.reissue_link',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = reissueLinkInputSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const em = forkEm(ctx)
    await em.transactional(async (tx) => {
      const record = await findOneWithDecryption(
        tx,
        ElevenLabsConversation,
        { id: input.id, tenantId: input.tenantId, organizationId: input.organizationId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId: input.tenantId, organizationId: input.organizationId },
      )
      if (!record) {
        throw await translated(404, 'conversation_not_found', 'elevenlabs.errors.conversationNotFound', 'Conversation not found.')
      }
      if (record.inviteeKind !== 'link' || record.status !== 'requested') {
        throw await translated(409, CONVERSATION_INVALID_TRANSITION_CODE, 'elevenlabs.errors.invalidTransition', 'The conversation is no longer in a state that allows this action.')
      }
      record.inviteeRef = input.inviteeRef
      record.updatedAt = new Date()
      await tx.flush()
    })
    return { conversationId: input.id }
  },
  buildLog: async ({ result, input }) => {
    if (!result) return null
    const { translate } = await resolveTranslations()
    return {
      replayable: false,
      actionLabel: translate('elevenlabs.audit.conversationLinkReissued', 'Reissue ElevenLabs conversation link'),
      resourceKind: CONVERSATION_RESOURCE_KIND,
      resourceId: result.conversationId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
  },
}

registerCommand(createConversationCommand)
registerCommand(transitionConversationCommand)
registerCommand(reissueLinkCommand)
