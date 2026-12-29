import { createModuleEvents } from '@open-mercato/shared/modules/events'

/**
 * Workflows Module Events
 *
 * Declares all events that can be emitted by the workflows module.
 */
const events = [
  { id: 'workflows.example.approval_completed', label: 'Example: Approval Completed', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.approval_requested', label: 'Example: Approval Requested', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.checkout_started', label: 'Example: Checkout Started', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.fulfillment_ready', label: 'Example: Fulfillment Ready', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.order_approved', label: 'Example: Order Approved', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.order_created', label: 'Example: Order Created', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.oze_install_failed', label: 'Example: Oze Install Failed', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.oze_quote_sent', label: 'Example: Oze Quote Sent', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.example.sales_pipeline_completed', label: 'Example: Sales Pipeline Completed', category: 'lifecycle', workflowEmittable: true, excludeFromTriggers: true },
  { id: 'workflows.task.escalated', label: 'Workflows Task Escalated', category: 'lifecycle', workflowEmittable: true },

  // Workflow Definitions
  { id: 'workflows.definition.created', label: 'Workflow Definition Created', entity: 'definition', category: 'crud' },
  { id: 'workflows.definition.updated', label: 'Workflow Definition Updated', entity: 'definition', category: 'crud' },
  { id: 'workflows.definition.deleted', label: 'Workflow Definition Deleted', entity: 'definition', category: 'crud' },
  { id: 'workflows.definition.customized', label: 'Workflow Definition Customized', entity: 'definition', category: 'lifecycle' },
  { id: 'workflows.definition.reset_to_code', label: 'Workflow Definition Reset to Code', entity: 'definition', category: 'lifecycle' },
  { id: 'workflows.definition.published', label: 'Workflow Definition Published', entity: 'definition', category: 'lifecycle' },

  // Workflow Instances
  { id: 'workflows.instance.created', label: 'Workflow Instance Created', entity: 'instance', category: 'crud' },
  { id: 'workflows.instance.updated', label: 'Workflow Instance Updated', entity: 'instance', category: 'crud' },
  { id: 'workflows.instance.deleted', label: 'Workflow Instance Deleted', entity: 'instance', category: 'crud' },

  /**
   * Workflow lifecycle. All six carry `clientBroadcast: true` so the run views
   * update live through the DOM Event Bridge (spec §8.3).
   *
   * Safe to broadcast: the payload `emitInstanceLifecycleEvent` publishes is
   * instance identity and state — id, tenant, organization, workflowId,
   * version, status, current stepId — and carries no authored content, no task
   * name and no run context. It is also already tenant + organization scoped by
   * the bridge, which refuses to deliver a payload with no `tenantId` at all.
   *
   * `paused` and `resumed` are published by `emitInstanceParkTransition`
   * (`lib/instance-lifecycle-events.ts`) once per actual instance-level
   * `→ PAUSED` / `PAUSED → RUNNING` transition; a branch park or a re-park of
   * an already-parked instance publishes nothing.
   */
  { id: 'workflows.instance.started', label: 'Workflow Started', category: 'lifecycle', clientBroadcast: true },
  { id: 'workflows.instance.completed', label: 'Workflow Completed', category: 'lifecycle', clientBroadcast: true },
  { id: 'workflows.instance.failed', label: 'Workflow Failed', category: 'lifecycle', clientBroadcast: true },
  { id: 'workflows.instance.cancelled', label: 'Workflow Cancelled', category: 'lifecycle', clientBroadcast: true },
  { id: 'workflows.instance.paused', label: 'Workflow Paused', category: 'lifecycle', clientBroadcast: true },
  { id: 'workflows.instance.resumed', label: 'Workflow Resumed', category: 'lifecycle', clientBroadcast: true },
  /**
   * A BUSINESS milestone the run announced — emitted when a step carrying a
   * `milestone` annotation completes.
   *
   * It is deliberately not a step event. A milestone can be announced after a
   * parallel join, after a retry, or after ten steps, and a consumer reading the
   * business narrative must never have to know which. `milestoneKey` is the
   * business vocabulary; `stepId` rides along for the trace, not for matching.
   */
  {
    id: 'workflows.instance.milestone_reached',
    label: 'Workflow Milestone Reached',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['instanceId', 'workflowId', 'milestoneKey', 'stepId', 'occurredAt', 'tenantId', 'organizationId'],
  },

  // User Task Events
  { id: 'workflows.task.assigned', label: 'Task Assigned', entity: 'task', category: 'lifecycle' },
  { id: 'workflows.task.reminder_due', label: 'Task Reminder Due', entity: 'task', category: 'lifecycle' },
  { id: 'workflows.task.deadline_breached', label: 'Task Deadline Breached', entity: 'task', category: 'lifecycle' },
  /**
   * A task addressed to a PORTAL principal, bridged to that principal's browser
   * so it appears without a reload.
   *
   * A separate event rather than `portalBroadcast` on `workflows.task.assigned`,
   * and the difference is a leak. The portal SSE bridge scopes a payload by
   * tenant + organization and narrows to one user ONLY when the payload carries
   * `recipientUserId`; `workflows.task.assigned` carries none, plus the task
   * name and its entity bindings — broadcasting it would hand every portal user
   * in the organization the name of every other customer's task. This one is
   * addressed to exactly one principal and carries an ID and nothing else, so
   * the receiver has to ask the (authorized) API what it is.
   */
  { id: 'workflows.task.portal_assigned', label: 'Portal Task Assigned', entity: 'task', category: 'lifecycle', portalBroadcast: true, excludeFromTriggers: true },

  // Activity Events
  { id: 'workflows.activity.started', label: 'Activity Started', category: 'lifecycle' },
  { id: 'workflows.activity.completed', label: 'Activity Completed', category: 'lifecycle' },
  { id: 'workflows.activity.failed', label: 'Activity Failed', category: 'lifecycle' },

  /**
   * Live agent-action telemetry for an INVOKE_AGENT step (spec §Phase 2). Emitted
   * per AI-SDK step by the optional `agent_orchestrator` peer's native runner so
   * the run view can show what the agent is doing WHILE it runs, instead of only
   * refetching on `instance.*` lifecycle changes. `clientBroadcast` so it reaches
   * the browser via the DOM Event Bridge; `excludeFromTriggers` because it is UI
   * telemetry, not a business signal a workflow should react to.
   *
   * Ephemeral and safe to broadcast: the payload is instance/step identity plus
   * a coarse action descriptor (`kind`: step_finish | tool_call, an optional tool
   * `name`, step index, tool-call count) — NO token text, NO model output, NO
   * authored content — and is tenant + organization scoped like the lifecycle
   * events. Low-frequency (a handful per agent run), so it fits the bridge's
   * dedup/heartbeat envelope where a token stream never could.
   */
  { id: 'workflows.agent.action', label: 'Workflow Agent Action', category: 'lifecycle', clientBroadcast: true, excludeFromTriggers: true },

  /**
   * Step-level live state (spec 2026-12-21-workflows-live-step-events). Emitted
   * after every step state transition (entered → ACTIVE, COMPLETED, FAILED)
   * and on every reported progress change of a running step, so the run view
   * can refresh step state without waiting for an instance lifecycle event.
   *
   * Safe to broadcast for the same reason the lifecycle events are: the
   * `clientPayloadFields` allowlist keeps it to identity and state keys — no
   * step input/output, no progress message, no run context. Emitted
   * ephemerally (not `persistent`): it is UI telemetry and high-frequency, so
   * it must not enqueue a job per step transition for every wildcard
   * persistent subscriber. `excludeFromTriggers` for the same reason.
   */
  {
    id: 'workflows.step.changed',
    label: 'Workflow Step Changed',
    entity: 'step',
    category: 'lifecycle',
    clientBroadcast: true,
    excludeFromTriggers: true,
    clientPayloadFields: [
      'instanceId',
      'stepInstanceId',
      'stepId',
      'status',
      'previousStatus',
      'subStatus',
      'previousSubStatus',
      'branchInstanceId',
      'occurredAt',
      'tenantId',
      'organizationId',
    ],
  },
  /**
   * INBOUND contract: any module (including optional peers that core must not
   * import, such as an external-runtime agent bridge) emits this to report the
   * progress of a running step. The workflows module's own subscriber applies
   * it through `reportStepProgress` (`lib/step-progress.ts`). Payload:
   * `{ instanceId, stepId? | stepInstanceId?, subStatus?: string | null,
   * message?: string, tenantId, organizationId }`.
   */
  {
    id: 'workflows.step.progress_reported',
    label: 'Workflow Step Progress Reported',
    entity: 'step',
    category: 'lifecycle',
    excludeFromTriggers: true,
  },

  // Event Triggers
  { id: 'workflows.trigger.created', label: 'Trigger Created', entity: 'trigger', category: 'crud' },
  { id: 'workflows.trigger.updated', label: 'Trigger Updated', entity: 'trigger', category: 'crud' },
  { id: 'workflows.trigger.deleted', label: 'Trigger Deleted', entity: 'trigger', category: 'crud' },

  // Parallel Fork / Join (branch lifecycle)
  { id: 'workflows.branch.opened', label: 'Parallel Branch Opened', entity: 'branch', category: 'lifecycle' },
  { id: 'workflows.branch.completed', label: 'Parallel Branch Completed', entity: 'branch', category: 'lifecycle' },
  { id: 'workflows.branch.cancelled', label: 'Parallel Branch Cancelled', entity: 'branch', category: 'lifecycle' },
  { id: 'workflows.branch.failed', label: 'Parallel Branch Failed', entity: 'branch', category: 'lifecycle' },
  { id: 'workflows.join.completed', label: 'Parallel Join Completed', entity: 'branch', category: 'lifecycle' },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'workflows',
  events,
})

/** Type-safe event emitter for workflows module */
export const emitWorkflowsEvent = eventsConfig.emit

/** Event IDs that can be emitted by the workflows module */
export type WorkflowsEventId = typeof events[number]['id']

export default eventsConfig
