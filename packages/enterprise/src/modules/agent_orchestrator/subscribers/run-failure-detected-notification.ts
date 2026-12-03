import { AGENT_RUN_FAILURE_DETECTED_NOTIFICATION } from '../notifications'
import {
  notifyRunReviewers,
  type RunNotificationResolverContext,
} from '../lib/notifications/runReviewNotifications'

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
