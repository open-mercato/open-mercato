import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  AGENT_RUN_FAILURE_DETECTED_NOTIFICATION,
  AGENT_RUN_NOT_APPLICABLE_NOTIFICATION,
  AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION,
  AGENT_RUN_SOURCE_ENTITY_TYPE,
} from '../notifications'
import { hasUnreviewedRunsForAgent } from '../lib/guardrails/integrity/reviewAcknowledgement'

const logger = createLogger('agent_orchestrator').child({
  component: 'run-review-acknowledged-notification-clear',
})

/**
 * Clears grouped run-review notifications (`run.review_requested`,
 * `run.failure_detected`, `run.not_applicable`) for an agent once no unreviewed
 * runs remain for that agent in the corresponding queue of the organization.
 *
 * Notifications are grouped per `(type, agentId)` via `groupKey`, so clearing
 * only when the queue drains ensures an older unreviewed run is never hidden
 * when a newer run of the same agent is acknowledged first.
 */
export const metadata = {
  event: 'agent_orchestrator.run.review_acknowledged',
  persistent: true,
  id: 'agent_orchestrator:run-review-acknowledged-notification-clear',
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
  container?: { resolve<T = unknown>(name: string): T }
  tenantId?: string | null
  organizationId?: string | null
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export default async function handle(payload: unknown, ctx: ResolverContext): Promise<void> {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const agentRunId = readString(record, 'agentRunId')
  const agentId = readString(record, 'agentId')
  const tenantId = ctx.tenantId ?? readString(record, 'tenantId')
  const organizationId = ctx.organizationId ?? readString(record, 'organizationId')
  if (!agentRunId || !agentId || !tenantId || !organizationId) return

  const scope = { tenantId, organizationId }

  try {
    // Fork isolates subscriber read queries from any shared root EM state.
    const em = (ctx.resolve('em') as EntityManager).fork()
    const [hasNeedsReview, hasNotApplicable] = await Promise.all([
      hasUnreviewedRunsForAgent(em, scope, agentId, 'needs-review'),
      hasUnreviewedRunsForAgent(em, scope, agentId, 'not-applicable'),
    ])

    const notificationService = resolveNotificationService(ctx.container ?? { resolve: ctx.resolve })
    const clearByGroup = async (notificationType: string) => {
      const groupKey = `${notificationType}:${agentId}`
      if (typeof notificationService.deleteByGroupKey === 'function') {
        await notificationService.deleteByGroupKey(notificationType, groupKey, scope)
      } else {
        await notificationService.deleteBySource(AGENT_RUN_SOURCE_ENTITY_TYPE, agentRunId, scope)
      }
    }

    if (!hasNeedsReview) {
      await clearByGroup(AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION)
      await clearByGroup(AGENT_RUN_FAILURE_DETECTED_NOTIFICATION)
    }
    if (!hasNotApplicable) {
      await clearByGroup(AGENT_RUN_NOT_APPLICABLE_NOTIFICATION)
    }
  } catch (err) {
    logger.warn('clear failed', {
      agentRunId,
      agentId,
      error: err instanceof Error ? err.message : String(err),
    })
    getTelemetryRuntime()?.reportError(err, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.run_review_notification_clear_failed',
      attributes: { agentRunId, agentId },
    })
  }
}
