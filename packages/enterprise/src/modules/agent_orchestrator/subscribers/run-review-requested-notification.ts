import {
  AGENT_RUN_NOT_APPLICABLE_NOTIFICATION,
  AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION,
} from '../notifications'
import {
  notifyRunReviewers,
  type RunNotificationResolverContext,
} from '../lib/notifications/runReviewNotifications'

export {
  TRACE_VIEW_FEATURE,
  UNATTENDED_REVIEWER_FEATURE,
  buildRunReviewLinkHref,
} from '../lib/notifications/runReviewNotifications'

/**
 * Tell a human that a run outside the proposal flow asked for review (B-7).
 * A needs-review request (no `kind`, or `kind: 'needs_review'`) sends
 * `run.review_requested`; an opted-in not-applicable outcome
 * (`kind: 'not_applicable'`) sends `run.not_applicable`, so each recipient can
 * mute the two separately. Recipients and payload rules: `notifyRunReviewers`.
 */
export const metadata = {
  event: 'agent_orchestrator.run.review_requested',
  persistent: true,
  id: 'agent_orchestrator:run-review-requested-notification',
}

export default async function handle(payload: unknown, ctx: RunNotificationResolverContext): Promise<void> {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const notApplicable = record.kind === 'not_applicable'
  await notifyRunReviewers(payload, ctx, {
    notificationType: notApplicable ? AGENT_RUN_NOT_APPLICABLE_NOTIFICATION : AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION,
    facet: notApplicable ? 'not-applicable' : 'needs-review',
  })
}
