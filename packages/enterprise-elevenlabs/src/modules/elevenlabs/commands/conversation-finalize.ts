import { z } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ElevenLabsConversation, type ElevenLabsConversationStatus } from '../data/entities'
import { emitElevenLabsEvent } from '../events'
import { isActiveConversationStatus, isTransitionAllowed } from '../lib/conversation-settings'
import {
  ELEVENLABS_CONVERSATION_FINALIZE_COMMAND_ID,
  ELEVENLABS_CONVERSATION_RESOURCE_KIND,
} from '../lib/postCall/constants'
import { eventForTransition } from './conversations'

const logger = createLogger('elevenlabs').child({ command: ELEVENLABS_CONVERSATION_FINALIZE_COMMAND_ID })

const safeCode = z.string().regex(/^[a-z][a-z0-9_.-]{0,99}$/)

export const finalizeConversationSchema = z.object({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
  conversationId: z.string().uuid(),
  status: z.enum(['completed', 'missed', 'failed']),
  outcome: z.string().trim().min(1).max(100).nullable().optional(),
  phoneCallId: z.string().uuid().nullable().optional(),
  answeredAt: z.coerce.date().nullable().optional(),
  endedAt: z.coerce.date().nullable().optional(),
  lastError: safeCode.nullable().optional(),
})
export type FinalizeConversationInput = z.infer<typeof finalizeConversationSchema>

export type FinalizeConversationResult = {
  conversationId: string
  status: ElevenLabsConversationStatus
  previousStatus: ElevenLabsConversationStatus
  transitioned: boolean
  phoneCallId: string | null
}

/**
 * Target status of a post-call fact under the conversation state machine (`lib/conversation-settings`,
 * shared with `elevenlabs.conversation.transition`). An allowed transition takes the reported status
 * (a late `completed` may upgrade `failed`/`expired`). An active conversation whose reported status the
 * machine does not allow from there (a `missed` after the call was answered) ends `failed`, so it never
 * stays active. Anything else is terminal already: only the phone call link may be attached.
 */
export function resolveFinalizeTarget(
  current: ElevenLabsConversationStatus,
  next: FinalizeConversationInput['status'],
): ElevenLabsConversationStatus | null {
  if (current === next) return null
  if (isTransitionAllowed(current, next)) return next
  if (isActiveConversationStatus(current) && isTransitionAllowed(current, 'failed')) return 'failed'
  return null
}

export function planConversationFinalize(
  current: ElevenLabsConversationStatus,
  next: FinalizeConversationInput['status'],
): 'transition' | 'attach_only' {
  return resolveFinalizeTarget(current, next) ? 'transition' : 'attach_only'
}

/**
 * `elevenlabs.conversation.finalize` — terminal transition fed by the post-call webhook or the fallback
 * fetch. Status changes follow the same state machine and event mapping as
 * `elevenlabs.conversation.transition` (row lock, allowed transitions, `eventForTransition`); this command
 * additionally records the post-call outcome, timestamps and the `phone_calls` link. Idempotent: replaying
 * it on a finalized conversation changes nothing but a missing phone call link. Not undoable.
 */
const finalizeConversationCommand: CommandHandler<FinalizeConversationInput, FinalizeConversationResult> = {
  id: ELEVENLABS_CONVERSATION_FINALIZE_COMMAND_ID,
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = finalizeConversationSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    ensureOrganizationScope(ctx, input.organizationId)
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const outcome = await em.transactional(async (tx) => {
      const conversation = await findOneWithDecryption(
        tx,
        ElevenLabsConversation,
        { id: input.conversationId, ...scope },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        scope,
      )
      if (!conversation) {
        const { translate } = await resolveTranslations()
        throw notFound(translate('elevenlabs.errors.conversationNotFound', 'Conversation not found.'))
      }
      const previousStatus = conversation.status
      const target = resolveFinalizeTarget(previousStatus, input.status)
      let changed = false
      if (target) {
        const now = new Date()
        conversation.status = target
        conversation.outcome = input.outcome ?? input.status
        conversation.endedAt = input.endedAt ?? conversation.endedAt ?? now
        if (input.answeredAt && !conversation.answeredAt) conversation.answeredAt = input.answeredAt
        conversation.lastError = target === 'completed'
          ? null
          : input.lastError ?? conversation.lastError ?? (target !== input.status ? `post_call_${input.status}` : null)
        changed = true
      }
      if (input.phoneCallId && !conversation.phoneCallId) {
        conversation.phoneCallId = input.phoneCallId
        changed = true
      }
      if (changed) {
        conversation.updatedAt = new Date()
        await tx.flush()
      }
      return { conversation, previousStatus, transitioned: target !== null }
    })

    const { conversation, previousStatus, transitioned } = outcome
    const eventId = transitioned ? eventForTransition(previousStatus, conversation.status) : null
    if (eventId) {
      await emitElevenLabsEvent(
        eventId,
        {
          id: conversation.id,
          conversationId: conversation.id,
          bindingId: conversation.bindingId,
          agentRunId: conversation.agentRunId ?? null,
          phoneCallId: conversation.phoneCallId ?? null,
          status: conversation.status,
          outcome: conversation.outcome ?? null,
          tenantId: conversation.tenantId,
          organizationId: conversation.organizationId,
        },
        { persistent: true },
      ).catch((error: unknown) => {
        logger.warn('conversation event emit failed', { conversationId: conversation.id, err: error })
        getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.conversation_event_emit_failed' })
      })
    }

    return {
      conversationId: conversation.id,
      status: conversation.status,
      previousStatus,
      transitioned,
      phoneCallId: conversation.phoneCallId ?? null,
    }
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('elevenlabs.audit.conversationFinalized', 'Finalize ElevenLabs conversation'),
      resourceKind: ELEVENLABS_CONVERSATION_RESOURCE_KIND,
      resourceId: result.conversationId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      replayable: false,
      context: {
        previousStatus: result.previousStatus,
        status: result.status,
        transitioned: result.transitioned,
      },
    }
  },
}

registerCommand(finalizeConversationCommand)

export { finalizeConversationCommand }
