import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

/**
 * The first notification type (F7): a proposal is parked on a human decision.
 *
 * Why it exists at all when a workflow-borne proposal already raises a
 * `USER_TASK`: that task is created by the INVOKE_AGENT executor, so a proposal
 * produced outside a workflow — a Playground run, most importantly — reaches
 * nobody. The cockpit's first-run failure was exactly that: the operator waited
 * on the system while the system waited on her.
 *
 * Cleared rather than superseded once the verdict lands — see
 * `subscribers/proposal-disposed-notification-clear.ts`.
 */
export const AGENT_PROPOSAL_PENDING_NOTIFICATION = 'agent_orchestrator.proposal.pending'

export const AGENT_PROPOSAL_SOURCE_ENTITY_TYPE = 'agent_orchestrator:agent_proposal'

/**
 * A run outside the proposal flow (research/analysis) asked for a human through
 * an `abstain_or_review` rule on the `review` route. Without it the
 * `run.review_requested` event reaches nobody (B-7). One notification per agent
 * per recipient, refreshed by later runs, so a busy agent cannot flood the bell.
 */
export const AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION = 'agent_orchestrator.run.review_requested'

/**
 * An `abstain_or_review` rule's not-applicable outcome opted into
 * `route: 'review'`. A separate type from needs review so each recipient can mute
 * the lower-stakes abstentions without losing real review requests.
 */
export const AGENT_RUN_NOT_APPLICABLE_NOTIFICATION = 'agent_orchestrator.run.not_applicable'

/**
 * An `abstain_or_review` signal fired because a tool call or retrieval failed.
 * Sent whatever the rule's route; each recipient decides through notification
 * preferences whether failures reach them.
 */
export const AGENT_RUN_FAILURE_DETECTED_NOTIFICATION = 'agent_orchestrator.run.failure_detected'

export const AGENT_RUN_SOURCE_ENTITY_TYPE = 'agent_orchestrator:agent_run'

export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: AGENT_PROPOSAL_PENDING_NOTIFICATION,
    module: 'agent_orchestrator',
    channels: ['in_app'],
    titleKey: 'agent_orchestrator.notifications.proposalPending.title',
    bodyKey: 'agent_orchestrator.notifications.proposalPending.body',
    icon: 'clipboard-list',
    severity: 'info',
    actions: [
      {
        id: 'review',
        labelKey: 'agent_orchestrator.notifications.proposalPending.review',
        variant: 'outline',
        href: '/backend/caseload/{sourceEntityId}',
        icon: 'external-link',
      },
    ],
    linkHref: '/backend/caseload/{sourceEntityId}',
    expiresAfterHours: 168,
  },
  {
    type: AGENT_RUN_REVIEW_REQUESTED_NOTIFICATION,
    module: 'agent_orchestrator',
    channels: ['in_app'],
    titleKey: 'agent_orchestrator.notifications.runReviewRequested.title',
    bodyKey: 'agent_orchestrator.notifications.runReviewRequested.body',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [],
    linkHref: '/backend/traces?facet=needs-review',
    expiresAfterHours: 168,
  },
  {
    type: AGENT_RUN_NOT_APPLICABLE_NOTIFICATION,
    module: 'agent_orchestrator',
    channels: ['in_app'],
    titleKey: 'agent_orchestrator.notifications.runNotApplicable.title',
    bodyKey: 'agent_orchestrator.notifications.runNotApplicable.body',
    icon: 'help-circle',
    severity: 'info',
    actions: [],
    linkHref: '/backend/traces?facet=not-applicable',
    expiresAfterHours: 168,
  },
  {
    type: AGENT_RUN_FAILURE_DETECTED_NOTIFICATION,
    module: 'agent_orchestrator',
    channels: ['in_app'],
    titleKey: 'agent_orchestrator.notifications.runFailureDetected.title',
    bodyKey: 'agent_orchestrator.notifications.runFailureDetected.body',
    icon: 'alert-octagon',
    severity: 'warning',
    actions: [],
    linkHref: '/backend/traces?facet=needs-review',
    expiresAfterHours: 168,
  },
]

export default notificationTypes
