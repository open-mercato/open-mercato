import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'
import {
  AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY,
  type AgentArtifactDataExitService,
} from './lib/runtime/artifactDataExitService'

/**
 * Data Exit GDPR tenant-return declaration for `agent_orchestrator`.
 *
 * Table & credential classification:
 * - All 28 non-credential entities are explicitly projected under `gdprReturn.entities`
 *   using narrow scalar allowlists and nested leaf allowlists (`agent_run.output.{kind,summary}`,
 *   `agent_proposal.payload.rationale`, `process_instance.triggered_by.{kind,ref}`).
 * - Eval-case `mocks` are excluded from `gdpr_return`, like `input` and `expected`,
 *   because arbitrary fixture payloads may contain secrets or other subjects' data.
 *   The scalar `mock_count` is returned; omitted payloads appear in `manifest.omittedColumns`.
 *
 * External object & S3 derived-store policy (lockstep with `privacy.ts` `derivedStores`):
 * - `agent-run-artifacts` (`AGENT_ARTIFACT_FILE_NAMESPACE`): **RETURNED** via
 *   `gdprReturn.externalObjects` (`agent_orchestrator.run_artifacts` ->
 *   `agentArtifactDataExitService`). Strictly validated per `(organizationId, tenantId)`
 *   scope (rejecting `org_shared`/`tenant_shared`, foreign scopes, and other namespaces)
 *   and decrypted under the tenant DEK before streaming into the archive.
 * - `agent-trace-artifacts` (`AGENT_TRACE_ARTIFACT_NAMESPACE`: `runOutput`, `runRawOutput`,
 *   `toolRequest`, `toolResponse`): **EXPLICITLY EXCLUDED** from `gdpr_return`. Stores
 *   opaque trace overflow and pre-repair diagnostic payloads without full secret, PII, or
 *   cross-module projection controls (`runOutput`/`runRawOutput` are unredacted; tool
 *   summaries apply narrow key-name redaction only and may carry cross-org/multi-subject
 *   data). All DB pointer and inline columns (`agent_runs.output_artifact_key`,
 *   `agent_runs.input`, `agent_tool_calls.request_artifact_key`,
 *   `agent_tool_calls.response_artifact_key`, `agent_tool_calls.request_summary`,
 *   `agent_tool_calls.response_summary`, `agent_guardrail_checks.evidence`,
 *   `agent_spans.attributes`) are omitted and surfaced in `manifest.omittedColumns`.
 *   Erased on subject erasure and retention prune via `agent_orchestrator.runs` (`lib/privacyStorage.ts`).
 * - `agent-trace-content` (`AGENT_TRACE_CONTENT_NAMESPACE`: `llmRequest`, `llmResponse`,
 *   `contextPayload`): **EXPLICITLY EXCLUDED** from `gdpr_return`. Opt-in (`full`),
 *   short-lived operational LLM/context telemetry (default 30d retention via
 *   `agent_orchestrator:trace-content-retention`; append-only DB pointers remain after
 *   expiry) carrying system prompts, unstructured model reasoning/messages, copied
 *   cross-module context records/OCR spans, and vendor metadata gated by
 *   `agent_orchestrator.trace.view_content` + access logs. DB pointer columns
 *   (`agent_spans.attributes`, `agent_context_bundles.payload_ref`) are omitted and
 *   surfaced in `manifest.omittedColumns`. Erased via `trace-content-retention` and
 *   `lib/privacyStorage.ts`.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'agent_orchestrator:agent_definition': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'slug',
          'version',
          'lifecycle',
          'definition_hash',
          'label',
          'description',
          'agent_type',
          'result_kind',
          'tools',
          'skills',
          'allowed_actions',
          'facts',
          'outcome_schema',
          'default_provider',
          'default_model',
          'model_settings',
          'max_steps',
          'accepted_media_types',
          'attachment_limits',
          'required_features',
          'created_by_user_id',
          'published_by_user_id',
          'published_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_run_review': {
        allowFields: ['id', 'organization_id', 'agent_run_id', 'disposition', 'reviewed_by', 'reviewed_at', 'created_at'],
      },
      'agent_orchestrator:agent_eval_set_snapshot': {
        allowFields: [
          'id',
          'organization_id',
          'agent_definition_id',
          'version',
          'label',
          'source',
          'case_count',
          'assertion_count',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_model_price_schedule': {
        allowFields: [
          'id',
          'organization_id',
          'provider',
          'model',
          'source',
          'effective_from',
          'currency',
          'context_window',
          'created_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_pricing_discrepancy_review': {
        allowFields: [
          'id',
          'organization_id',
          'discrepancy_id',
          'status',
          'resolved_by',
          'resolved_at',
          'created_at',
          'updated_at',
        ],
      },
      'agent_orchestrator:agent_pricing_watched_model': {
        allowFields: [
          'id',
          'organization_id',
          'provider',
          'model',
          'created_by',
          'created_at',
          'updated_at',
        ],
      },
      'agent_orchestrator:agent_trace_content_retention_cursor': {
        allowFields: [
          'id',
          'organization_id',
          'source',
          'cursor_created_at',
          'cursor_row_id',
          'created_at',
          'updated_at',
        ],
      },
      'agent_orchestrator:agent_trace_export': {
        allowFields: [
          'id',
          'organization_id',
          'agent_run_id',
          'destination_id',
          'status',
          'attempts',
          'exported_at',
          'created_at',
          'updated_at',
        ],
      },
      'agent_orchestrator:agent_run': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'source',
          'parent_run_id',
          'workflow_instance_id',
          'step_id',
          'invocation_id',
          'proposal_id',
          'agent_version',
          'model',
          'runtime',
          'external_run_id',
          'confidence',
          'input_tokens',
          'output_tokens',
          'cost_minor',
          'currency',
          'latency_ms',
          'eval_score',
          'eval_passed',
          'golden_case_id',
          'golden_passed',
          'flagged_at',
          'flagged_by',
          'rerun_of_run_id',
          'status',
          'completed_at',
          'result_kind',
          'agent_type',
          'error_message',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          output: ['kind', 'summary'],
        },
      },
      'agent_orchestrator:agent_span': {
        allowFields: [
          'id',
          'organization_id',
          'agent_run_id',
          'external_span_id',
          'parent_span_id',
          'sequence',
          'name',
          'kind',
          'started_at',
          'ended_at',
          'duration_ms',
          'status',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_tool_call': {
        allowFields: [
          'id',
          'organization_id',
          'span_id',
          'agent_run_id',
          'tool_name',
          'status',
          'latency_ms',
          'error_message',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_correction': {
        allowFields: [
          'id',
          'organization_id',
          'workflow_instance_id',
          'step_id',
          'agent_run_id',
          'proposal_id',
          'corrected_by_user_id',
          'action',
          'reason',
          'eval_case_id',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_eval_case': {
        allowFields: [
          'id',
          'organization_id',
          'source_type',
          'source_id',
          'agent_definition_id',
          'name',
          'process_type',
          'input_key',
          'mock_count',
          'status',
          'approved_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_eval_assertion': {
        allowFields: [
          'id',
          'organization_id',
          'key',
          'scorer_key',
          'title',
          'description',
          'applies_to',
          'type',
          'severity',
          'version',
          'enabled',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_eval_result': {
        allowFields: [
          'id',
          'organization_id',
          'agent_run_id',
          'assertion_id',
          'assertion_key',
          'eval_case_run_id',
          'matched_eval_case_id',
          'passed',
          'score',
          'severity',
          'evaluated_at',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_metric_rollup': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'window_start',
          'window_end',
          'computed_at',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_guardrail_check': {
        allowFields: [
          'id',
          'organization_id',
          'agent_run_id',
          'proposal_id',
          'guardrail_set_version',
          'capability',
          'phase',
          'kind',
          'result',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_guardrail_set': {
        allowFields: [
          'id',
          'organization_id',
          'capability',
          'version',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_principal': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'agent_definition_id',
          'role_id',
          'credential_mode',
          'enabled',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_delegation_grant': {
        allowFields: [
          'id',
          'organization_id',
          'agent_principal_id',
          'agent_user_id',
          'delegator_user_id',
          'scopes',
          'expires_at',
          'revoked_at',
          'revoked_by_user_id',
          'issuer',
          'subject',
          'audience',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_proposal': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'run_id',
          'workflow_instance_id',
          'step_id',
          'user_task_id',
          'confidence',
          'source',
          'disposition',
          'disposition_reason',
          'selected_option_id',
          'auto_disposition_block',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          payload: ['rationale'],
        },
      },
      'agent_orchestrator:agent_context_bundle': {
        allowFields: [
          'id',
          'organization_id',
          'agent_run_id',
          'workflow_instance_id',
          'step_id',
          'capability',
          'token_budget',
          'tokens_used',
          'created_at',
        ],
      },
      'agent_orchestrator:process_definition': {
        allowFields: [
          'id',
          'organization_id',
          'name',
          'description',
          'workflow_id',
          'enabled',
          'created_by',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:process_instance': {
        allowFields: [
          'id',
          'organization_id',
          'workflow_instance_id',
          'process_definition_id',
          'workflow_id',
          'workflow_version',
          'source_entity_type',
          'source_entity_id',
          'subject_type',
          'subject_id',
          'subject_label',
          'subject_title',
          'subject_value_minor',
          'subject_fraud',
          'status',
          'current_stage',
          'agent_ids',
          'cost_minor',
          'currency',
          'run_count',
          'pending_proposal_count',
          'outcome_type',
          'outcome_id',
          'outcome_label',
          'failure_reason',
          'waiting_since',
          'opened_at',
          'completed_at',
          'last_activity_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          triggered_by: ['kind', 'ref'],
        },
      },
      'agent_orchestrator:agent_setting': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'icon',
          'tags',
          'created_at',
          'updated_at',
        ],
      },
      'agent_orchestrator:agent_run_artifact': {
        allowFields: [
          'id',
          'organization_id',
          'run_id',
          'file_name',
          'mime_type',
          'file_size',
          'sha256',
          'caption',
          'source',
          'promoted_attachment_id',
          'created_at',
          'deleted_at',
        ],
      },
      'agent_orchestrator:agent_eval_suite_run': {
        allowFields: [
          'id',
          'organization_id',
          'agent_definition_id',
          'release_id',
          'trigger',
          'status',
          'outcome',
          'judge_may_gate',
          'repeat_count',
          'case_count',
          'error_count',
          'eval_set_version',
          'pass_score',
          'min_pass_score',
          'score_variance',
          'baseline_suite_run_id',
          'triggered_by',
          'started_at',
          'finished_at',
          'created_at',
        ],
      },
      'agent_orchestrator:agent_eval_case_run': {
        allowFields: [
          'id',
          'organization_id',
          'suite_run_id',
          'eval_case_id',
          'agent_run_id',
          'trial_index',
          'status',
          'score',
          'passed',
          'latency_ms',
          'cost_minor',
          'error_message',
          'created_at',
        ],
      },
    },
    externalObjects: [
      {
        id: 'agent_orchestrator.run_artifacts',
        kind: 'artifact',
        async enumerate(ctx) {
          const service = tryResolve<AgentArtifactDataExitService>(
            ctx.container,
            AGENT_ARTIFACT_DATA_EXIT_SERVICE_DI_KEY,
          )
          if (!service || typeof service.enumerateForDataExit !== 'function') {
            throw new Error('[internal] agent_orchestrator_data_exit_service_unavailable')
          }
          return service.enumerateForDataExit(ctx.scope, { signal: ctx.signal })
        },
      },
    ],
  },
}

export default dataExit
