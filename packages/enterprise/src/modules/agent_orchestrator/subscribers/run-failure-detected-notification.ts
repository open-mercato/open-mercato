import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { AgentGuardrailCheck } from '../data/entities'
import { AGENT_RUN_FAILURE_DETECTED_NOTIFICATION } from '../notifications'
import {
  notifyRunReviewers,
  type RunNotificationResolverContext,
} from '../lib/notifications/runReviewNotifications'

const logger = createLogger('agent_orchestrator').child({ component: 'run-failure-detected-notification' })

/**
 * Tell a human that a run's `abstain_or_review` signal fired because a tool call
 * or retrieval failed. Sent whatever the rule's route: whether failures reach a
 * person is that person's choice in notification preferences. Recipients and
 * payload rules: `notifyRunReviewers`.
 *
 * Skipped when the same run already asked for review (its `abstain_or_review`
 * check is a `warn` routed to `review`): `run.review_requested` notifies the same
 * recipients about the same run, so a second notification would only duplicate it.
 * The event itself is still emitted for other subscribers.
 */
export const metadata = {
  event: 'agent_orchestrator.run.failure_detected',
  persistent: true,
  id: 'agent_orchestrator:run-failure-detected-notification',
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

async function reviewRequestAlreadySent(
  record: Record<string, unknown>,
  ctx: RunNotificationResolverContext,
): Promise<boolean> {
  const agentRunId = readString(record, 'agentRunId')
  const tenantId = ctx.tenantId ?? readString(record, 'tenantId')
  const organizationId = ctx.organizationId ?? readString(record, 'organizationId')
  if (!agentRunId || !tenantId || !organizationId) return false
  try {
    const em = (ctx.resolve('em') as EntityManager).fork()
    const check = await em.findOne(AgentGuardrailCheck, {
      agentRunId,
      tenantId,
      organizationId,
      kind: 'abstain_or_review',
      result: 'warn',
    })
    const evidence = check?.evidence
    return Boolean(evidence && typeof evidence === 'object' && (evidence as Record<string, unknown>).route === 'review')
  } catch (err) {
    logger.warn('review-request lookup failed; sending the failure notification', {
      runId: agentRunId,
      error: err instanceof Error ? err.message : String(err),
    })
    getTelemetryRuntime()?.reportError(err, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.failure_review_lookup_failed',
      attributes: { runId: agentRunId },
    })
    return false
  }
}

export default async function handle(payload: unknown, ctx: RunNotificationResolverContext): Promise<void> {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  if (await reviewRequestAlreadySent(record, ctx)) return
  await notifyRunReviewers(payload, ctx, {
    notificationType: AGENT_RUN_FAILURE_DETECTED_NOTIFICATION,
    facet: 'needs-review',
  })
}
