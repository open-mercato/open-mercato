import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Reviewed safe leaf paths inside `workflow_definitions.metadata` and
 * `workflow_definition_drafts.metadata`.
 *
 * Explicitly omits `editor.*` (which can store pinned sample envelopes with
 * arbitrary `data: unknown` payloads and arbitrary extension keys).
 */
const WORKFLOW_DEFINITION_METADATA_PATHS = [
  'tags',
  'category',
  'icon',
  'generatedBy.module',
  'generatedBy.ownerId',
  'minEngineVersion',
]

/**
 * Reviewed safe leaf paths inside `workflow_instances.metadata`.
 *
 * Explicitly omits `labels` (arbitrary map), `attention.error` (unredacted
 * runtime error message), `initialExecutionStarted` (`@internal` replay flag),
 * `errorHandlerRuns` (`@internal` idempotency map), and `stepThrough`
 * (engine-owned step-through release token).
 */
const WORKFLOW_INSTANCE_METADATA_PATHS = [
  'entityType',
  'entityId',
  'initiatedBy',
  'attention.reason',
  'attention.stepId',
  'attention.at',
  'errorHandler.depth',
  'errorHandler.forInstanceId',
  'errorHandler.forStepId',
  'subWorkflowAncestors',
]

/**
 * Reviewed safe leaf paths inside `user_tasks.completion` (`TaskCompletion`).
 */
const USER_TASK_COMPLETION_PATHS = [
  'surface',
  'href',
]

/**
 * Reviewed safe scalar leaf paths inside `workflow_event_triggers.config`.
 *
 * Explicitly omits `filterConditions` and `contextMapping` (arrays of arbitrary
 * filter/mapping objects).
 */
const WORKFLOW_EVENT_TRIGGER_CONFIG_PATHS = [
  'debounceMs',
  'maxConcurrentInstances',
  'entityType',
]

/**
 * Reviewed KPI leaf paths inside `workflow_definition_metric_rollups.metrics`,
 * matching `workflowDefinitionMetricsSchema`.
 */
const WORKFLOW_DEFINITION_METRICS_PATHS = [
  'runsStarted',
  'runsTerminal',
  'runsCompleted',
  'runsFailed',
  'runsCancelled',
  'runsPartialFailure',
  'runsCompensated',
  'successRate',
  'durationSampleCount',
  'avgDurationMs',
  'p50DurationMs',
  'p95DurationMs',
  'tasksWithDeadline',
  'tasksMetDeadline',
  'taskSlaHitRate',
]

/**
 * Data Exit declaration for the `workflows` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies,
 * exclusions, or tenant-shared opt-in; every workflow table is strictly scoped
 * by `tenant_id` and non-null `organization_id`).
 *
 * Explicit GDPR return omissions requiring separate reviewed designs:
 * - `workflow_definitions.definition` and `workflow_definition_drafts.definition`:
 *   opaque workflow graphs (`steps`, `transitions`, `activities`, `triggers`)
 *   that may embed API call configurations, headers, or unreviewed expressions.
 * - `workflow_instances.context` and `workflow_branch_instances.context_namespace`:
 *   opaque arbitrary runtime workflow inputs and state bags without a reviewed
 *   field projection policy.
 * - `step_instances.input_data`, `output_data`, `error_data`: opaque arbitrary
 *   step execution inputs, outputs, and error payloads.
 * - `user_tasks.form_schema`, `form_data`, `entity_bindings`: opaque authored
 *   task schemas, user-submitted task form payloads, and object-array bindings
 *   (safe `entity_types` string[] is exported instead).
 * - `user_tasks.reminders_sent`: internal JSONB idempotency map of claimed
 *   reminder `fireAt` timestamps -> sent-at timestamps.
 * - `workflow_events.event_data`: opaque arbitrary event-sourcing payloads that
 *   may carry workflow inputs, activity outputs, signals, or raw errors.
 * - `workflow_instances.{error_message,error_details,pending_transition,wait_version}`
 *   and `workflow_branch_instances.{error_message,error_details,pending_transition}`:
 *   unredacted runtime error payloads, internal engine transition checkpoints
 *   with arbitrary `activityResults`, and internal SQL CAS concurrency tokens.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'workflows:workflow_definition': {
        allowFields: [
          'id',
          'workflow_id',
          'code_workflow_id',
          'workflow_name',
          'description',
          'version',
          'enabled',
          'kind',
          'lifecycle',
          'effective_from',
          'effective_to',
          'organization_id',
          'granted_features',
          'created_by',
          'updated_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          metadata: [...WORKFLOW_DEFINITION_METADATA_PATHS],
        },
      },
      'workflows:workflow_definition_draft': {
        allowFields: [
          'id',
          'definition_id',
          'user_id',
          'base_updated_at',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          metadata: [...WORKFLOW_DEFINITION_METADATA_PATHS],
        },
      },
      'workflows:workflow_instance': {
        allowFields: [
          'id',
          'definition_id',
          'workflow_id',
          'version',
          'status',
          'outcome',
          'current_step_id',
          'correlation_key',
          'business_key',
          'started_at',
          'completed_at',
          'paused_at',
          'cancelled_at',
          'active_fork_step_id',
          'retry_count',
          'is_dry_run',
          'organization_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          metadata: [...WORKFLOW_INSTANCE_METADATA_PATHS],
        },
      },
      'workflows:workflow_branch_instance': {
        allowFields: [
          'id',
          'workflow_instance_id',
          'fork_step_id',
          'join_step_id',
          'branch_key',
          'parent_branch_id',
          'current_step_id',
          'status',
          'started_at',
          'completed_at',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'workflows:step_instance': {
        allowFields: [
          'id',
          'workflow_instance_id',
          'branch_instance_id',
          'step_id',
          'step_name',
          'step_type',
          'status',
          'entered_at',
          'exited_at',
          'retry_count',
          'organization_id',
          'created_at',
          'updated_at',
        ],
      },
      'workflows:user_task': {
        allowFields: [
          'id',
          'workflow_instance_id',
          'step_instance_id',
          'branch_instance_id',
          'task_name',
          'description',
          'status',
          'assigned_to',
          'assignee_kind',
          'assigned_to_roles',
          'claimed_by',
          'claimed_at',
          'due_date',
          'escalated_at',
          'escalated_to',
          'completed_by',
          'completed_at',
          'comments',
          'entity_types',
          'priority',
          'reassigned_by',
          'reassigned_at',
          'reassign_reason',
          'organization_id',
          'created_at',
          'updated_at',
        ],
        allowNestedPaths: {
          completion: [...USER_TASK_COMPLETION_PATHS],
        },
      },
      'workflows:workflow_event': {
        allowFields: [
          'id',
          'workflow_instance_id',
          'step_instance_id',
          'branch_instance_id',
          'event_type',
          'occurred_at',
          'user_id',
          'organization_id',
        ],
      },
      'workflows:workflow_event_trigger': {
        allowFields: [
          'id',
          'name',
          'description',
          'workflow_definition_id',
          'event_pattern',
          'enabled',
          'priority',
          'organization_id',
          'created_by',
          'updated_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          config: [...WORKFLOW_EVENT_TRIGGER_CONFIG_PATHS],
        },
      },
      'workflows:workflow_definition_metric_rollup': {
        allowFields: [
          'id',
          'organization_id',
          'workflow_id',
          'window_key',
          'window_start',
          'window_end',
          'computed_at',
          'created_at',
        ],
        allowNestedPaths: {
          metrics: [...WORKFLOW_DEFINITION_METRICS_PATHS],
        },
      },
    },
  },
}

export default dataExit
