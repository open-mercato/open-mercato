import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Canonical non-reserved prompt section keys from `CANONICAL_PROMPT_SECTIONS`
 * (`lib/prompt-override-merge.ts`) excluding `RESERVED_OVERRIDE_KEYS`
 * (`mutationPolicy`, `readOnly`, `allowedTools`, `acceptedMediaTypes`).
 *
 * Any arbitrary or unreviewed section keys stored inside
 * `ai_agent_prompt_overrides.sections` are omitted fail-closed.
 */
const AI_PROMPT_OVERRIDE_ALLOWED_SECTIONS = [
  'role',
  'scope',
  'data',
  'tools',
  'attachments',
  'responseStyle',
  'overrides',
] as const

/**
 * Reviewed safe scalar leaf paths inside `ai_chat_conversations.page_context`
 * (`aiChatPageContextSchema` in `data/validators.ts` plus `source` read by
 * `resolveChatChannel` in `api/ai/chat/route.ts`).
 *
 * Passthrough extra keys and nested objects are omitted fail-closed.
 */
const AI_PAGE_CONTEXT_ALLOWED_PATHS = [
  'pageId',
  'entityType',
  'recordId',
  'source',
] as const

/**
 * Reviewed safe scalar leaf paths inside encrypted `ai_chat_messages.metadata`.
 *
 * Matches `{ runId }` written by `api/ai/chat/route.ts` and omits any
 * unreviewed extra keys fail-closed after decryption.
 */
const AI_CHAT_MESSAGE_METADATA_ALLOWED_PATHS = ['runId'] as const

/**
 * Reviewed safe scalar leaf paths inside `ai_pending_actions.execution_result`
 * (`AiPendingActionExecutionResult` in `lib/pending-action-types.ts`).
 *
 * Explicitly omits `error.message`, `error.details`, `error.input`, and
 * `error.stack` so unredacted handler exceptions, echoed inputs, and stack
 * snippets are never exported.
 */
const AI_PENDING_ACTION_EXECUTION_RESULT_ALLOWED_PATHS = [
  'recordId',
  'commandName',
  'error.code',
  'error.name',
] as const

/**
 * Reviewed safe scalar and primitive-array leaf paths inside
 * `ai_agent_runs.model_params` (`buildAgentRunModelParams` in
 * `lib/agent-run-recorder.ts` and `AiAgentLoopBudget` in
 * `lib/ai-agent-definition.ts`).
 *
 * Explicitly omits opaque `toolChoice` objects, dotted `gen_ai.request.*` keys,
 * and any unreviewed extra properties fail-closed.
 */
const AI_AGENT_RUN_MODEL_PARAMS_ALLOWED_PATHS = [
  'maxSteps',
  'activeTools',
  'stopWhen',
  'allowRuntimeOverride',
  'modelSource',
  'budget.maxToolCalls',
  'budget.maxWallClockMs',
  'budget.maxTokens',
] as const

/**
 * Data Exit declaration for the `ai_assistant` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * exclusions, no `denyFields`, and no `includeTenantSharedRowsInOrgScope` opt-in).
 *
 * Scoping & isolation:
 * - All 15 `ai_assistant` tables carry non-null `tenant_id` and nullable
 *   `organization_id`. Leaving `includeTenantSharedRowsInOrgScope` unset keeps
 *   organization-scoped runs strictly isolated to `organization_id = ?` so
 *   tenant-shared overrides, allowlists, conversations, and runs (`organization_id IS NULL`)
 *   never leak into a single-organization export while tenant-scoped runs export
 *   all tenant rows.
 *
 * Explicit GDPR return omissions:
 * - `tenant_id`: omitted across all 15 entities as the scope root.
 * - `ai_agent_prompt_overrides.sections.*` outside `AI_PROMPT_OVERRIDE_ALLOWED_SECTIONS`
 *   (omits reserved/arbitrary section keys fail-closed).
 * - `ai_agent_runtime_overrides.base_url`: raw custom provider/relay URL that
 *   may carry query parameters, embedded credentials, or internal relay
 *   topology (sanitized per-run hostnames remain in `ai_agent_runs.base_url_host`).
 * - `ai_agent_runtime_overrides.{allowed_override_models_by_provider,loop_stop_when_json}`:
 *   dynamic provider-keyed map and stop-condition object array without fixed
 *   scalar leaf paths.
 * - `ai_tenant_model_allowlists.allowed_models_by_provider`: dynamic
 *   provider-keyed map without fixed leaf paths.
 * - `ai_chat_conversations.page_context.*` outside `AI_PAGE_CONTEXT_ALLOWED_PATHS`.
 * - `ai_chat_messages.{client_message_id,ui_parts,files_metadata}` and
 *   `ai_chat_messages.metadata.*` outside `AI_CHAT_MESSAGE_METADATA_ALLOWED_PATHS`:
 *   internal retry/localStorage-import idempotency key, encrypted opaque UI
 *   component prop arrays, and client file metadata object arrays (authoritative
 *   attachment records and binaries are exported via `attachments`).
 * - `ai_pending_actions.{idempotency_key,correlation_id,normalized_input,field_diff,records,failed_records}`
 *   and `ai_pending_actions.execution_result.*` outside
 *   `AI_PENDING_ACTION_EXECUTION_RESULT_ALLOWED_PATHS`: internal deduplication
 *   and trace identifiers, encrypted arbitrary tool payloads/diffs, batch error
 *   arrays, and unredacted execution error diagnostics/stacks.
 * - `ai_moderation_flags.categories`: provider-dependent dynamic-key JSONB map
 *   of `{ flagged, score }` objects (keys may contain non-identifier characters
 *   such as `/` and `-`).
 * - `ai_agent_runs.{correlation_id,system_prompt,citations,error_message}` and
 *   `ai_agent_runs.model_params.*` outside `AI_AGENT_RUN_MODEL_PARAMS_ALLOWED_PATHS`:
 *   internal trace correlation ID, composed platform/runtime system prompt
 *   (fingerprint remains in `system_prompt_hash`), encrypted citation object
 *   arrays, and unredacted runtime/provider exception text (structured code
 *   remains in `error_code`).
 * - `ai_agent_run_tool_calls.{args,result,error_message}`: encrypted arbitrary
 *   tool argument/result payloads without fixed schema and unredacted tool
 *   exception text (argument key names remain in `arg_keys` and structured code
 *   remains in `error_code`).
 *
 * Attachment links & external source audit:
 * - `ai_chat_messages.attachment_ids` and `ai_pending_actions.attachment_ids`
 *   are primitive UUID arrays referencing `attachments:attachment` rows owned and
 *   enumerated by the `attachments` module (`attachments.files`). Both reference
 *   arrays are exported here; `ai_assistant` writes no out-of-database files of
 *   its own and declares no `externalObjects` to avoid duplicate or cross-module
 *   file enumeration.
 * - Unsupported external runtime sources outside Open Mercato storage (not
 *   enumerable by Data Exit): headless OpenCode server sessions
 *   (`lib/opencode-client.ts`, whose session linkage lives on excluded
 *   `api_keys.opencode_session_id`), transient third-party LLM/moderation
 *   provider API state, and unmigrated browser `localStorage` chat drafts.
 */
export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'ai_assistant:ai_agent_prompt_override': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'version',
          'notes',
          'created_by_user_id',
          'created_at',
          'updated_at',
        ],
        allowNestedPaths: {
          sections: [...AI_PROMPT_OVERRIDE_ALLOWED_SECTIONS],
        },
      },
      'ai_assistant:ai_agent_mutation_policy_override': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'mutation_policy',
          'notes',
          'created_by_user_id',
          'created_at',
          'updated_at',
        ],
      },
      'ai_assistant:ai_agent_runtime_override': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'provider_id',
          'model_id',
          'allowed_override_providers',
          'updated_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
          'loop_disabled',
          'loop_max_steps',
          'loop_max_tool_calls',
          'loop_max_wall_clock_ms',
          'loop_max_tokens',
          'loop_active_tools_json',
          'input_moderation',
        ],
      },
      'ai_assistant:ai_mcp_tool_policy': {
        allowFields: [
          'id',
          'organization_id',
          'tool_name',
          'mutation_mode',
          'updated_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'ai_assistant:ai_tenant_model_allowlist': {
        allowFields: [
          'id',
          'organization_id',
          'allowed_providers',
          'updated_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'ai_assistant:ai_chat_conversation': {
        allowFields: [
          'id',
          'organization_id',
          'conversation_id',
          'agent_id',
          'owner_user_id',
          'title',
          'status',
          'visibility',
          'last_message_at',
          'imported_from_local_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          page_context: [...AI_PAGE_CONTEXT_ALLOWED_PATHS],
        },
      },
      'ai_assistant:ai_chat_conversation_participant': {
        allowFields: [
          'id',
          'organization_id',
          'conversation_id',
          'user_id',
          'role',
          'last_read_at',
          'deleted_at',
          'created_at',
          'updated_at',
        ],
      },
      'ai_assistant:ai_chat_message': {
        allowFields: [
          'id',
          'organization_id',
          'conversation_id',
          'role',
          'content',
          'attachment_ids',
          'model',
          'created_by_user_id',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          metadata: [...AI_CHAT_MESSAGE_METADATA_ALLOWED_PATHS],
        },
      },
      'ai_assistant:ai_pending_action': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'tool_name',
          'conversation_id',
          'target_entity_type',
          'target_record_id',
          'side_effects_summary',
          'record_version',
          'attachment_ids',
          'created_by_user_id',
          'status',
          'queue_mode',
          'created_at',
          'expires_at',
          'resolved_at',
          'resolved_by_user_id',
          'channel',
          'api_key_id',
        ],
        allowNestedPaths: {
          execution_result: [...AI_PENDING_ACTION_EXECUTION_RESULT_ALLOWED_PATHS],
        },
      },
      'ai_assistant:ai_token_usage_event': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'agent_id',
          'module_id',
          'session_id',
          'turn_id',
          'step_index',
          'provider_id',
          'model_id',
          'input_tokens',
          'output_tokens',
          'cached_input_tokens',
          'reasoning_tokens',
          'finish_reason',
          'loop_abort_reason',
          'created_at',
          'updated_at',
        ],
      },
      'ai_assistant:ai_token_usage_daily': {
        allowFields: [
          'id',
          'organization_id',
          'day',
          'agent_id',
          'model_id',
          'provider_id',
          'input_tokens',
          'output_tokens',
          'cached_input_tokens',
          'reasoning_tokens',
          'step_count',
          'turn_count',
          'session_count',
          'created_at',
          'updated_at',
        ],
      },
      'ai_assistant:ai_moderation_flag': {
        allowFields: [
          'id',
          'organization_id',
          'agent_id',
          'user_id',
          'provider_id',
          'model_id',
          'created_at',
        ],
      },
      'ai_assistant:ai_agent_run': {
        allowFields: [
          'id',
          'organization_id',
          'user_id',
          'api_key_id',
          'agent_id',
          'module_id',
          'agent_version',
          'agent_definition_hash',
          'prompt_override_id',
          'prompt_override_version',
          'execution_mode',
          'channel',
          'conversation_id',
          'turn_id',
          'provider_id',
          'model_id',
          'base_url_host',
          'effective_mutation_policy',
          'tool_names',
          'status',
          'stop_reason',
          'finish_reason',
          'input_tokens',
          'output_tokens',
          'cached_input_tokens',
          'reasoning_tokens',
          'step_count',
          'tool_call_count',
          'duration_ms',
          'started_at',
          'completed_at',
          'input_text',
          'output_text',
          'content_truncated',
          'system_prompt_hash',
          'error_code',
          'capture_level',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
        allowNestedPaths: {
          model_params: [...AI_AGENT_RUN_MODEL_PARAMS_ALLOWED_PATHS],
        },
      },
      'ai_assistant:ai_agent_run_step': {
        allowFields: [
          'id',
          'organization_id',
          'run_id',
          'step_index',
          'model_id',
          'finish_reason',
          'input_tokens',
          'output_tokens',
          'text',
          'text_truncated',
          'ended_at',
          'duration_ms',
          'created_at',
          'updated_at',
        ],
      },
      'ai_assistant:ai_agent_run_tool_call': {
        allowFields: [
          'id',
          'organization_id',
          'run_id',
          'step_index',
          'call_index',
          'tool_call_id',
          'tool_name',
          'is_mutation',
          'pending_action_id',
          'arg_keys',
          'args_truncated',
          'result_truncated',
          'result_bytes',
          'error_code',
          'duration_ms',
          'created_at',
          'updated_at',
        ],
      },
    },
  },
}

export default dataExit
