import { AGENT_RUN_FAILURE_DETECTED_NOTIFICATION } from '../notifications'
import {
  notifyRunReviewers,
  type RunNotificationResolverContext,
} from '../lib/notifications/runReviewNotifications'

/**
 * Tell a human that a run's `abstain_or_review` signal fired because a tool call
 * or retrieval failed. Sent whatever the rule's route: whether failures reach a
 * person is that person's choice in notification preferences. Recipients and
 * payload rules: `notifyRunReviewers`.
 */
export const metadata = {
  event: 'agent_orchestrator.run.failure_detected',
  persistent: true,
  id: 'agent_orchestrator:run-failure-detected-notification',
}

export default async function handle(payload: unknown, ctx: RunNotificationResolverContext): Promise<void> {
  await notifyRunReviewers(payload, ctx, {
    notificationType: AGENT_RUN_FAILURE_DETECTED_NOTIFICATION,
    facet: 'needs-review',
  })
}
