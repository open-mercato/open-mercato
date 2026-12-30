import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AiChatRequestContext } from './attachment-bridge-types'
import { AiTokenUsageRepository } from '../data/repositories/AiTokenUsageRepository'
import { emitAiAssistantEvent } from '../events'
import { reportAiAssistantError } from './report-ai-assistant-error'

const logger = createLogger('ai_assistant')

export interface RecordTokenUsageInput {
  authContext: AiChatRequestContext
  agentId: string
  moduleId: string
  sessionId: string
  turnId: string
  stepIndex: number
  providerId: string
  modelId: string
  usage: {
    inputTokens?: number
    outputTokens?: number
    cachedInputTokens?: number
    reasoningTokens?: number
  }
  finishReason?: string
  loopAbortReason?: string
}

/**
 * Thin fire-and-forget collector that persists one row in `ai_token_usage_events`
 * and upserts the matching `ai_token_usage_daily` row inside a single transaction.
 *
 * CRITICAL SAFETY CONTRACT (R12):
 * - This function MUST NEVER throw — any failure is caught, logged at `warn`,
 *   and silently swallowed so the agent turn is never interrupted.
 * - Callers MUST invoke as `void recordTokenUsage(...)` without awaiting.
 *
 * After writing the row the function emits `ai.token_usage.recorded` so
 * downstream subscribers (cost dashboards, metering) can react without polling.
 *
 * Phase 6.3 of spec `2026-04-28-ai-agents-agentic-loop-controls`.
 */
export async function recordTokenUsage(
  input: RecordTokenUsageInput,
  container: AwilixContainer,
): Promise<void> {
  const tenantId = input.authContext.tenantId
  if (!tenantId) return

  try {
    const em = container.resolve<EntityManager>('em')
    // Usage recording can outlive the turn and must not flush the caller's pending changes.
    const forkedEm = em.fork()

    const inputTokens = input.usage.inputTokens ?? 0
    const outputTokens = input.usage.outputTokens ?? 0
    const cachedInputTokens = input.usage.cachedInputTokens ?? 0
    const reasoningTokens = input.usage.reasoningTokens ?? 0

    const now = new Date()
    const day = now.toISOString().slice(0, 10)

    const persistUsage = async (txEm: EntityManager) => {
      const repo = new AiTokenUsageRepository(txEm)
      await repo.upsertDaily({
        tenantId,
        organizationId: input.authContext.organizationId ?? null,
        day,
        turnId: input.turnId,
        agentId: input.agentId,
        modelId: input.modelId,
        providerId: input.providerId,
        sessionId: input.sessionId,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        reasoningTokens,
      })

      await repo.createEvent({
        tenantId,
        organizationId: input.authContext.organizationId ?? null,
        userId: input.authContext.userId,
        agentId: input.agentId,
        moduleId: input.moduleId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        stepIndex: input.stepIndex,
        providerId: input.providerId,
        modelId: input.modelId,
        inputTokens,
        outputTokens,
        cachedInputTokens: input.usage.cachedInputTokens ?? null,
        reasoningTokens: input.usage.reasoningTokens ?? null,
        finishReason: input.finishReason ?? null,
        loopAbortReason: input.loopAbortReason ?? null,
      })
    }

    if (typeof forkedEm.transactional === 'function') {
      await forkedEm.transactional(persistUsage)
    } else {
      await persistUsage(forkedEm)
    }
  } catch (error) {
    logger.warn('recordTokenUsage failed (turn continues unaffected)', { err: error })
    reportAiAssistantError(error, 'ai_assistant.token_usage_record_failed', {
      agentId: input.agentId,
      modelId: input.modelId,
    })
    return
  }

  // Emit event AFTER successful write — detached from the try/catch so a
  // failed event emission does not retroactively fail the DB write.
  try {
    await emitAiAssistantEvent(
      'ai.token_usage.recorded',
      {
        tenantId,
        agentId: input.agentId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        stepIndex: input.stepIndex,
        modelId: input.modelId,
        inputTokens: input.usage.inputTokens ?? 0,
        outputTokens: input.usage.outputTokens ?? 0,
      },
      { persistent: false, ...organizationEventScope(input.authContext) },
    )
  } catch (emitError) {
    logger.warn('Token-usage event emit failed (non-fatal)', { err: emitError })
    reportAiAssistantError(emitError, 'ai_assistant.token_usage_emit_failed', {
      agentId: input.agentId,
      modelId: input.modelId,
    })
  }
}
