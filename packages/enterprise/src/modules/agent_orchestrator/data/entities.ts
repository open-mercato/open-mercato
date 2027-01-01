import { BigIntType, OptionalProps } from '@mikro-orm/core'
import { Embedded, Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import type {
  AgentType,
  ProcessMilestone,
  ProcessMilestoneReached,
  ProcessRunTriggeredBy,
  ProcessTrigger,
  ProcessWorkflowMode,
} from './validators'

/**
 * `waiting_external`: the run was handed to an external hosted runtime and waits
 * for `agentExternalRunService.complete()` / `fail()` or the expiry sweeper.
 */
export type AgentRunStatus = 'running' | 'waiting_external' | 'ok' | 'error' | 'cancelled'

export const AGENT_RUN_RUNNING_STATUS = 'running' satisfies AgentRunStatus
export const AGENT_RUN_WAITING_EXTERNAL_STATUS = 'waiting_external' satisfies AgentRunStatus

/** Provenance entry stamped on `agent_runs.input_attachments` (encrypted at rest; plain FK id, no ORM relation). */
export type PersistedRunInputAttachment = {
  attachmentId: string
  as?: string | null
  fileName: string
  mimeType: string
  fileSize: number
  sha256: string
  delivery: 'bytes' | 'text'
}

/** Statuses of a run that has not settled yet: still executing, or parked on an external runtime. */
export const AGENT_RUN_ACTIVE_STATUSES = [AGENT_RUN_RUNNING_STATUS, AGENT_RUN_WAITING_EXTERNAL_STATUS] as const

export function isActiveAgentRunStatus(status: string): boolean {
  return (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(status)
}

/** Distinguishes production traffic, eval replays, and draft dry-runs across runs and proposals. */
export type AgentRunSource = 'runtime' | 'eval' | 'draft'

/** Policy family of an `agent_guardrail_sets` row. */
export type AgentGuardrailSetKind = 'grounding' | 'integrity'

/** Who invoked a run, stamped on `agent_runs.invoker_kind`. */
export type AgentRunInvokerKind = 'user' | 'api_key' | 'workflow' | 'agent_token' | 'integration'

/** Span kinds; OTel GenAI semantic conventions are the naming target for span attributes. */
export type AgentSpanKind = 'llm' | 'tool' | 'system'
export type AgentSpanStatus = 'ok' | 'error'
export type AgentToolCallStatus = 'ok' | 'error'

@Entity({ tableName: 'agent_runs' })
@Index({ name: 'agent_runs_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_runs_agent_idx', properties: ['organizationId', 'agentId'] })
@Index({
  name: 'agent_runs_runtime_external_uq',
  expression:
    `create unique index "agent_runs_runtime_external_uq" on "agent_runs" ("organization_id", "runtime", "external_run_id") where "deleted_at" is null and "external_run_id" is not null`,
})
@Index({ name: 'agent_runs_org_agent_source_created_idx', properties: ['organizationId', 'agentId', 'source', 'createdAt'] })
@Index({ name: 'agent_runs_workflow_instance_idx', properties: ['organizationId', 'workflowInstanceId'] })
@Index({ name: 'agent_runs_org_status_created_idx', properties: ['organizationId', 'status', 'createdAt'] })
// External-runtime sweeper (expiry + interrupted settlement) runs system-wide,
// so the index leads with status rather than tenant; partial to external runs.
@Index({
  name: 'agent_runs_external_sweep_idx',
  expression:
    `create index "agent_runs_external_sweep_idx" on "agent_runs" ("status", "external_expires_at") where "external_runner" is not null`,
})
// Redelivery leg of the same sweeper: settled external runs whose workflow step
// resume is still owed, oldest attempt first.
@Index({
  name: 'agent_runs_external_delivery_idx',
  expression:
    `create index "agent_runs_external_delivery_idx" on "agent_runs" ("updated_at") where "external_delivery_pending" = true`,
})
@Index({
  name: 'agent_runs_org_source_created_idx',
  expression:
    `create index "agent_runs_org_source_created_idx" on "agent_runs" ("organization_id", "source", "created_at") where "deleted_at" is null`,
})
@Index({
  name: 'agent_runs_parent_run_idx',
  expression:
    `create index "agent_runs_parent_run_idx" on "agent_runs" ("parent_run_id", "organization_id") where "parent_run_id" is not null`,
})
@Index({
  name: 'agent_runs_eval_failed_idx',
  expression:
    `create index "agent_runs_eval_failed_idx" on "agent_runs" ("organization_id", "created_at") where "eval_passed" = false`,
})
// One run per agent invocation, stated as an identity rather than guessed from
// creation time. Partial so Playground/eval runs — which correlate to nothing —
// are unconstrained.
@Index({
  name: 'agent_runs_invocation_uq',
  expression:
    `create unique index "agent_runs_invocation_uq" on "agent_runs" ("workflow_instance_id", "step_id", "invocation_id") where "workflow_instance_id" is not null and "step_id" is not null and "invocation_id" is not null`,
})
@Index({
  name: 'agent_runs_org_correlation_idx',
  expression:
    `create index "agent_runs_org_correlation_idx" on "agent_runs" ("organization_id", "correlation_id") where "correlation_id" is not null`,
})
@Index({
  name: 'agent_runs_org_invoker_user_created_idx',
  expression:
    `create index "agent_runs_org_invoker_user_created_idx" on "agent_runs" ("organization_id", "invoker_user_id", "created_at") where "invoker_user_id" is not null`,
})
@Index({
  name: 'agent_runs_org_entry_point_created_idx',
  expression:
    `create index "agent_runs_org_entry_point_created_idx" on "agent_runs" ("organization_id", "entry_point", "created_at") where "entry_point" is not null`,
})
@Index({
  name: 'agent_runs_org_integrity_outcome_created_idx',
  expression:
    `create index "agent_runs_org_integrity_outcome_created_idx" on "agent_runs" ("organization_id", "integrity_outcome", "created_at") where "integrity_outcome" is not null`,
})
export class AgentRun {
  [OptionalProps]?:
    | 'source'
    | 'status'
    | 'inputAttachments'
    | 'output'
    | 'resultKind'
    | 'agentType'
    | 'errorMessage'
    | 'parentRunId'
    | 'workflowInstanceId'
    | 'stepId'
    | 'invocationId'
    | 'proposalId'
    | 'agentVersion'
    | 'model'
    | 'runtime'
    | 'externalRunId'
    | 'externalRunner'
    | 'externalExpiresAt'
    | 'externalClaimedAt'
    | 'externalDeliveryPending'
    | 'confidence'
    | 'inputTokens'
    | 'outputTokens'
    | 'costMinor'
    | 'cost'
    | 'pricingVersionId'
    | 'usageDetail'
    | 'costBreakdown'
    | 'currency'
    | 'latencyMs'
    | 'evalScore'
    | 'evalPassed'
    | 'goldenCaseId'
    | 'goldenPassed'
    | 'outputArtifactKey'
    | 'flaggedAt'
    | 'flaggedBy'
    | 'rerunOfRunId'
    | 'invokerKind'
    | 'invokerUserId'
    | 'invokerApiKeyId'
    | 'invokerOwnerUserId'
    | 'principalId'
    | 'principalUserId'
    | 'onBehalfOfUserId'
    | 'entryPoint'
    | 'channel'
    | 'correlationId'
    | 'definitionHash'
    | 'captureLevel'
    | 'rawOutputKey'
    | 'integrityOutcome'
    | 'artifactCaptureFailedCount'
    | 'artifactCaptureFailureReason'
    | 'completedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'agent_id', type: 'varchar', length: 100 })
  agentId!: string

  // ── Invocation facts (stamped at creation, independent of trace capture) ──
  /** Who invoked the run: `user | api_key | workflow | agent_token | integration`. */
  @Property({ name: 'invoker_kind', type: 'varchar', length: 32, nullable: true })
  invokerKind?: AgentRunInvokerKind | null

  /** FK id → auth.users; the interactive user, the workflow's acting user or the agent-token agent user. */
  @Property({ name: 'invoker_user_id', type: 'uuid', nullable: true })
  invokerUserId?: string | null

  /** FK id → api_keys; set for `api_key` invokers. */
  @Property({ name: 'invoker_api_key_id', type: 'uuid', nullable: true })
  invokerApiKeyId?: string | null

  /** FK id → auth.users; the API key owner, or the human an agent token acts for. */
  @Property({ name: 'invoker_owner_user_id', type: 'uuid', nullable: true })
  invokerOwnerUserId?: string | null

  /** FK id → agent_principals; the principal the run executed under. */
  @Property({ name: 'principal_id', type: 'uuid', nullable: true })
  principalId?: string | null

  /** FK id → auth.users; the principal's agent user (actor on every write). */
  @Property({ name: 'principal_user_id', type: 'uuid', nullable: true })
  principalUserId?: string | null

  /** FK id → auth.users; the human the principal acted on behalf of. */
  @Property({ name: 'on_behalf_of_user_id', type: 'uuid', nullable: true })
  onBehalfOfUserId?: string | null

  /** Which door started the run (`run_api`, `workflow`, `eval`, `ai_assistant`, ...). */
  @Property({ name: 'entry_point', type: 'varchar', length: 32, nullable: true })
  entryPoint?: string | null

  /** The ai-assistant channel, recorded only for `ai_assistant` / `tool` entry points. */
  @Property({ name: 'channel', type: 'varchar', length: 32, nullable: true })
  channel?: string | null

  /** Shared correlation id across the run tree and its audit rows. */
  @Property({ name: 'correlation_id', type: 'varchar', length: 128, nullable: true })
  correlationId?: string | null

  /** `sha256:<hex>` hash of the agent definition the run executed. */
  @Property({ name: 'definition_hash', type: 'varchar', length: 100, nullable: true })
  definitionHash?: string | null

  /** Resolved trace content capture level (`off | metadata | full`); null when trace capture is disabled. */
  @Property({ name: 'capture_level', type: 'varchar', length: 16, nullable: true })
  captureLevel?: string | null

  // ── Output integrity and artifact capture (stamped at completion) ──────────
  /** storage key of the encrypted pre-repair model output (`kind=raw_output`); null when integrity left the output unchanged. */
  @Property({ name: 'raw_output_key', type: 'varchar', length: 500, nullable: true })
  rawOutputKey?: string | null

  /** Derived output-integrity outcome (`clean | repaired | flagged | not_applicable | needs_review`); null without integrity rule checks. */
  @Property({ name: 'integrity_outcome', type: 'varchar', length: 32, nullable: true })
  integrityOutcome?: string | null

  /** Agent-produced files that were NOT stored. */
  @Property({ name: 'artifact_capture_failed_count', type: 'integer', default: 0 })
  artifactCaptureFailedCount: number = 0

  /** Why files were not stored (`encryption_unavailable | storage_unavailable`); null when all were stored. */
  @Property({ name: 'artifact_capture_failure_reason', type: 'varchar', length: 200, nullable: true })
  artifactCaptureFailureReason?: string | null

  /**
   * Where this run came from. `eval` marks a replay: a real run with real spans
   * and real cost, but one that must NOT skew the agent's production metrics.
   * Defaults to `runtime`, so every pre-existing row keeps its meaning.
   */
  @Property({ name: 'source', type: 'varchar', length: 20, default: 'runtime' })
  source: AgentRunSource = 'runtime'

  /**
   * Parent run that delegated to this one as a sub-agent (Phase 4 nested trace).
   * Nullable + additive: top-level runs leave it null. Populated for the
   * in-process `delegate_agent` path.
   */
  @Property({ name: 'parent_run_id', type: 'uuid', nullable: true })
  parentRunId?: string | null

  // ── Execution correlation ──────────────────────────────────────────────────
  /**
   * WHICH agent invocation this run is, stated explicitly.
   *
   * `(workflowInstanceId, stepId, invocationId)` is the identity of one agent
   * invocation and the unique key below enforces it. Before this triple existed,
   * a caller found the run it had just caused with "the newest run for this agent
   * created since T" — a temporal lookup that cannot tell two concurrent runs of
   * the same agent apart. Correlation is always an explicit identifier.
   *
   * All three are nullable together: a Playground or eval run belongs to no
   * workflow and correlates to nothing.
   */
  @Property({ name: 'workflow_instance_id', type: 'uuid', nullable: true })
  workflowInstanceId?: string | null

  @Property({ name: 'step_id', type: 'varchar', length: 100, nullable: true })
  stepId?: string | null

  /** The step's attempt id — distinguishes a retry from the run it retried. */
  @Property({ name: 'invocation_id', type: 'varchar', length: 100, nullable: true })
  invocationId?: string | null

  /** FK id → agent_proposals (orchestration). */
  @Property({ name: 'proposal_id', type: 'uuid', nullable: true })
  proposalId?: string | null

  @Property({ name: 'agent_version', type: 'varchar', length: 50, nullable: true })
  agentVersion?: string | null

  @Property({ name: 'model', type: 'varchar', length: 100, nullable: true })
  model?: string | null

  /** Runtime that produced the run; part of the ingestion idempotency key. */
  @Property({ name: 'runtime', type: 'varchar', length: 50, nullable: true })
  runtime?: string | null

  /** Runtime-native run id; part of the ingestion idempotency key. */
  @Property({ name: 'external_run_id', type: 'varchar', length: 200, nullable: true })
  externalRunId?: string | null

  /**
   * Registered runner key (`runtime: 'external'` runs) — the provider the run is
   * handed to; stamped at creation (and again by `runs.wait_external`), kept
   * after settlement. Non-null marks the run as external: its settlement is
   * conditional on the `external_claimed_at` claim token.
   */
  @Property({ name: 'external_runner', type: 'varchar', length: 100, nullable: true })
  externalRunner?: string | null

  /**
   * Deadline of an external run: a safe default from creation, replaced by the
   * runner's deadline at `runs.wait_external`. The expiry sweeper fails a
   * `waiting_external` run with `external_timeout` past this.
   */
  @Property({ name: 'external_expires_at', type: Date, nullable: true })
  externalExpiresAt?: Date | null

  /**
   * When settlement claimed the run (`waiting_external → running`). A run still
   * `running` long after its claim lost its settling process; the sweeper fails
   * it with `external_settlement_interrupted`.
   */
  @Property({ name: 'external_claimed_at', type: Date, nullable: true })
  externalClaimedAt?: Date | null

  /**
   * A settled external run whose workflow step resume is still owed: set in the
   * settling write, cleared once the workflows completion lands (or does not
   * apply). The sweeper redelivers pending runs.
   */
  @Property({ name: 'external_delivery_pending', type: 'boolean', default: false })
  externalDeliveryPending: boolean = false

  @Property({ name: 'confidence', type: 'float', nullable: true })
  confidence?: number | null

  @Property({ name: 'input_tokens', type: 'integer', nullable: true })
  inputTokens?: number | null

  @Property({ name: 'output_tokens', type: 'integer', nullable: true })
  outputTokens?: number | null

  /** Backed by a `bigint` column; hydrate as `number` (safe under Number.MAX_SAFE_INTEGER for minor-unit costs) instead of MikroORM's default JS `bigint`. */
  @Property({ name: 'cost_minor', type: new BigIntType('number'), nullable: true })
  costMinor?: number | null

  /**
   * Exact, sub-cent run cost (`cost_amount`, `cost_currency_code`,
   * `cost_currency_decimal_places`; spec 2026-12-10 cost accounting). Convert
   * with `moneyToColumns` / `moneyFromColumns`. `cost_minor` stays the legacy
   * rounded value.
   */
  @Embedded(() => MoneyColumns, { prefix: 'cost_', nullable: true })
  cost?: MoneyColumns | null

  /** Price schedule version the cost was computed with (`agent_model_price_schedules.id` or a `builtin:` id). */
  @Property({ name: 'pricing_version_id', type: 'varchar', length: 300, nullable: true })
  pricingVersionId?: string | null

  /** Provider-agnostic token usage (`NormalizedUsage`) summed over the run's model calls. */
  @Property({ name: 'usage_detail', type: 'jsonb', nullable: true })
  usageDetail?: Record<string, unknown> | null

  /** Per-meter cost lines (`CostBreakdown`). */
  @Property({ name: 'cost_breakdown', type: 'jsonb', nullable: true })
  costBreakdown?: Record<string, unknown> | null

  @Property({ name: 'currency', type: 'varchar', length: 3, nullable: true })
  currency?: string | null

  @Property({ name: 'latency_ms', type: 'integer', nullable: true })
  latencyMs?: number | null

  @Property({ name: 'eval_score', type: 'float', nullable: true })
  evalScore?: number | null

  @Property({ name: 'eval_passed', type: 'boolean', nullable: true })
  evalPassed?: boolean | null

  /** FK id → agent_eval_cases; the approved golden case whose input this run matched (online golden-match plane); null when no golden matched. */
  @Property({ name: 'golden_case_id', type: 'uuid', nullable: true })
  goldenCaseId?: string | null

  /** Verdict of the matched golden case's gate assertions for this run; null when no golden matched or no gate applied. */
  @Property({ name: 'golden_passed', type: 'boolean', nullable: true })
  goldenPassed?: boolean | null

  /** storage-s3 key for the offloaded, encrypted full output payload. */
  @Property({ name: 'output_artifact_key', type: 'varchar', length: 500, nullable: true })
  outputArtifactKey?: string | null

  /** Operator triage flag (trace inspector); null = unflagged. */
  @Property({ name: 'flagged_at', type: Date, nullable: true })
  flaggedAt?: Date | null

  /** FK id → auth.users; the operator who flagged the run. */
  @Property({ name: 'flagged_by', type: 'uuid', nullable: true })
  flaggedBy?: string | null

  /** FK id → agent_runs; the source run this run is a re-run of (trace inspector "Re-run"). Distinct from `parentRunId` (sub-agent delegation). */
  @Property({ name: 'rerun_of_run_id', type: 'uuid', nullable: true })
  rerunOfRunId?: string | null

  @Property({ name: 'status', type: 'varchar', length: 20, default: 'running' })
  status: AgentRunStatus = 'running'

  /**
   * Forensic completion timestamp: stamped once at the terminal transition
   * (`runs.complete`/`runs.fail`; trace ingest sets it null-only from span end
   * times) and never mutated afterwards — unlike `updatedAt`, which later
   * writes (e.g. flagging) legitimately bump.
   */
  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null

  @Property({ name: 'input', type: 'jsonb' })
  input!: unknown

  /** Encrypted attachment provenance for runs invoked with `__files` (FK ids only; never raw bytes or text). */
  @Property({ name: 'input_attachments', type: 'jsonb', nullable: true })
  inputAttachments?: PersistedRunInputAttachment[] | null

  @Property({ name: 'output', type: 'jsonb', nullable: true })
  output?: unknown | null

  @Property({ name: 'result_kind', type: 'varchar', length: 20, nullable: true })
  resultKind?: 'research' | 'proposal' | 'artifact' | null

  /**
   * The agent's DECLARED type at the time of the run — the authoring fact, stamped so a
   * run record answers "what was this agent for" without re-reading a registry that may
   * have changed since. NULLABLE by design: runs that predate the declaration, and agents
   * that never made one, have none. `resultKind` above stays the runtime fact.
   */
  @Property({ name: 'agent_type', type: 'varchar', length: 20, nullable: true })
  agentType?: AgentType | null

  @Property({ name: 'error_message', type: 'text', nullable: true })
  errorMessage?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * One step in an agent run's execution trace (an LLM call, a tool invocation, or
 * a system step). Append-only telemetry: omits `updated_at`/`deleted_at`. High
 * volume — partitioned by `created_at` and tiered to archive in a later phase.
 * Out-of-order ingestion is tolerated: `sequence` + `parentSpanId` rebuild the
 * tree regardless of arrival order. Other modules referenced by FK id only.
 */
@Entity({ tableName: 'agent_spans' })
@Index({ name: 'agent_spans_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_spans_tenant_org_kind_created_idx', properties: ['tenantId', 'organizationId', 'kind', 'createdAt', 'id'] })
@Index({ name: 'agent_spans_run_idx', properties: ['agentRunId', 'sequence'] })
@Unique({ name: 'agent_spans_run_external_uq', properties: ['agentRunId', 'externalSpanId'] })
export class AgentSpan {
  [OptionalProps]?: 'parentSpanId' | 'endedAt' | 'durationMs' | 'status' | 'attributes' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_runs. */
  @Property({ name: 'agent_run_id', type: 'uuid' })
  agentRunId!: string

  /**
   * Adapter-native span id. The dedupe + parent-link key: re-ingesting the same
   * trace is a no-op (unique per run), and children resolve their `parentSpanId`
   * by matching the parent's `externalSpanId` regardless of arrival order.
   */
  @Property({ name: 'external_span_id', type: 'varchar', length: 200 })
  externalSpanId!: string

  /** FK id → agent_spans (parent step); null for root spans. */
  @Property({ name: 'parent_span_id', type: 'uuid', nullable: true })
  parentSpanId?: string | null

  @Property({ name: 'sequence', type: 'integer' })
  sequence!: number

  @Property({ name: 'name', type: 'varchar', length: 200 })
  name!: string

  @Property({ name: 'kind', type: 'varchar', length: 20 })
  kind!: AgentSpanKind

  @Property({ name: 'started_at', type: Date })
  startedAt!: Date

  @Property({ name: 'ended_at', type: Date, nullable: true })
  endedAt?: Date | null

  @Property({ name: 'duration_ms', type: 'integer', nullable: true })
  durationMs?: number | null

  @Property({ name: 'status', type: 'varchar', length: 20, default: 'ok' })
  status: AgentSpanStatus = 'ok'

  /** OTel GenAI naming target. */
  @Property({ name: 'attributes', type: 'jsonb', nullable: true })
  attributes?: unknown | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * A single tool invocation within a span. Append-only telemetry: omits
 * `updated_at`/`deleted_at`. Request/response summaries are redacted and stored
 * inline; full payloads are offloaded to storage-s3 by key, encrypted at rest.
 * Other modules referenced by FK id only.
 */
@Entity({ tableName: 'agent_tool_calls' })
@Index({ name: 'agent_tool_calls_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_tool_calls_span_idx', properties: ['spanId'] })
@Index({ name: 'agent_tool_calls_run_idx', properties: ['agentRunId'] })
export class AgentToolCall {
  [OptionalProps]?:
    | 'requestSummary' | 'responseSummary' | 'requestArtifactKey' | 'responseArtifactKey'
    | 'status' | 'latencyMs' | 'errorMessage' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_spans. */
  @Property({ name: 'span_id', type: 'uuid' })
  spanId!: string

  /** FK id → agent_runs (denormalized for direct run-scoped queries). */
  @Property({ name: 'agent_run_id', type: 'uuid' })
  agentRunId!: string

  @Property({ name: 'tool_name', type: 'varchar', length: 200 })
  toolName!: string

  @Property({ name: 'request_summary', type: 'jsonb', nullable: true })
  requestSummary?: unknown | null

  @Property({ name: 'response_summary', type: 'jsonb', nullable: true })
  responseSummary?: unknown | null

  @Property({ name: 'request_artifact_key', type: 'varchar', length: 500, nullable: true })
  requestArtifactKey?: string | null

  @Property({ name: 'response_artifact_key', type: 'varchar', length: 500, nullable: true })
  responseArtifactKey?: string | null

  @Property({ name: 'status', type: 'varchar', length: 20, default: 'ok' })
  status: AgentToolCallStatus = 'ok'

  @Property({ name: 'latency_ms', type: 'integer', nullable: true })
  latencyMs?: number | null

  @Property({ name: 'error_message', type: 'text', nullable: true })
  errorMessage?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

export type CorrectionAction = 'edit' | 'reject' | 'override' | 'answer'

/**
 * A human correction of an agent proposal — the flywheel's entry point. Append-only
 * (omits `updated_at`/`deleted_at`): the legal/oversight record must never mutate.
 * `reason` is mandatory and enforced by Zod + the command. Other modules referenced
 * by FK id only.
 */
@Entity({ tableName: 'agent_corrections' })
@Index({ name: 'agent_corrections_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_corrections_run_idx', properties: ['agentRunId'] })
@Index({ name: 'agent_corrections_proposal_idx', properties: ['proposalId'] })
@Index({ name: 'agent_corrections_org_workflow_instance_idx', properties: ['organizationId', 'workflowInstanceId'] })
export class AgentCorrection {
  [OptionalProps]?: 'workflowInstanceId' | 'stepId' | 'agentRunId' | 'correctedValue' | 'evalCaseId' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → workflows instance (no cross-module ORM relation). */
  @Property({ name: 'workflow_instance_id', type: 'uuid', nullable: true })
  workflowInstanceId?: string | null

  @Property({ name: 'step_id', type: 'varchar', length: 100, nullable: true })
  stepId?: string | null

  /** FK id → agent_runs. */
  @Property({ name: 'agent_run_id', type: 'uuid', nullable: true })
  agentRunId?: string | null

  /** FK id → agent_proposals. */
  @Property({ name: 'proposal_id', type: 'uuid' })
  proposalId!: string

  /** FK id → auth user who recorded the correction. */
  @Property({ name: 'corrected_by_user_id', type: 'uuid' })
  correctedByUserId!: string

  @Property({ name: 'action', type: 'varchar', length: 20 })
  action!: CorrectionAction

  /** The agent's original proposal payload. */
  @Property({ name: 'proposed_value', type: 'jsonb' })
  proposedValue!: unknown

  /** Human-supplied corrected payload; null on a plain reject. */
  @Property({ name: 'corrected_value', type: 'jsonb', nullable: true })
  correctedValue?: unknown | null

  /** Mandatory, non-empty — enforced by Zod + command. */
  @Property({ name: 'reason', type: 'text' })
  reason!: string

  /** FK id → agent_eval_cases (the auto-drafted case). */
  @Property({ name: 'eval_case_id', type: 'uuid', nullable: true })
  evalCaseId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

export type AgentEvalCaseSourceType = 'correction' | 'golden_run' | 'file' | 'manual'
export type AgentEvalCaseStatus = 'draft' | 'approved' | 'archived'

/**
 * A regression eval case promoted from a correction or a golden run, imported
 * from an eval-set file, or authored by hand (`manual`, no source row). Editable
 * (carries `updated_at` → optimistic lock); an engineer approves a draft before
 * it is exported to the lifecycle gate. Other modules referenced by FK id only.
 */
@Entity({ tableName: 'agent_eval_cases' })
@Index({ name: 'agent_eval_cases_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_eval_cases_agent_status_idx', properties: ['organizationId', 'agentDefinitionId', 'status'] })
@Index({ name: 'agent_eval_cases_agent_input_key_idx', properties: ['organizationId', 'agentDefinitionId', 'inputKey'] })
@Index({ name: 'agent_eval_cases_source_idx', properties: ['organizationId', 'agentDefinitionId', 'sourceType', 'sourceId'] })
@Index({
  name: 'agent_eval_cases_external_key_idx',
  expression:
    `create index "agent_eval_cases_external_key_idx" on "agent_eval_cases" ("organization_id", "agent_definition_id", "external_key") where "external_key" is not null`,
})
export class AgentEvalCase {
  [OptionalProps]?:
    | 'sourceId' | 'externalKey' | 'name' | 'processType' | 'inputKey' | 'expected' | 'assertions' | 'status'
    | 'approvedByUserId' | 'mocks' | 'mockCount'
    | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'source_type', type: 'varchar', length: 20 })
  sourceType!: AgentEvalCaseSourceType

  /**
   * FK id → agent_corrections (`correction`) or agent_runs (`golden_run`). Null for
   * a `manual` case, which has no source row, and for a `file` case, which is
   * identified by `externalKey`.
   */
  @Property({ name: 'source_id', type: 'uuid', nullable: true })
  sourceId?: string | null

  /** The eval-set file's case key for a `file` case; null for every other source. */
  @Property({ name: 'external_key', type: 'varchar', length: 200, nullable: true })
  externalKey?: string | null

  @Property({ name: 'agent_definition_id', type: 'varchar', length: 100 })
  agentDefinitionId!: string

  /** Human label for the case, shown as the first list column. Plaintext (not PII). */
  @Property({ name: 'name', type: 'varchar', length: 200, nullable: true })
  name?: string | null

  @Property({ name: 'process_type', type: 'varchar', length: 100, nullable: true })
  processType?: string | null

  @Property({ name: 'input', type: 'jsonb' })
  input!: unknown

  /**
   * SHA-256 (hex) of the canonicalized plaintext `input` — the match key used to
   * recognize a live/playground run whose input reproduces this golden case
   * (`canonicalInputKey`). Plaintext by design (must be SQL-queryable); NOT in
   * the encryption map. Nullable for legacy rows.
   */
  @Property({ name: 'input_key', type: 'varchar', length: 64, nullable: true })
  inputKey?: string | null

  /** Expected output (the corrected value); null when sourced from a plain reject. */
  @Property({ name: 'expected', type: 'jsonb', nullable: true })
  expected?: unknown | null

  /** Assertion keys to apply when this case runs. */
  @Property({ name: 'assertions', type: 'jsonb', nullable: true })
  assertions?: unknown | null

  /** Normalized tool mocks (`lib/eval/caseMocks.ts`); null = the case runs with live tools. */
  @Property({ name: 'mocks', type: 'jsonb', nullable: true })
  mocks?: unknown | null

  /** Plaintext mock count, so the list never reads the encrypted `mocks`. */
  @Property({ name: 'mock_count', type: 'integer', default: 0 })
  mockCount: number = 0

  @Property({ name: 'status', type: 'varchar', length: 20, default: 'draft' })
  status: AgentEvalCaseStatus = 'draft'

  @Property({ name: 'approved_by_user_id', type: 'uuid', nullable: true })
  approvedByUserId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AgentEvalAssertionType = 'deterministic' | 'llm_judge'
export type AgentEvalSeverity = 'gate' | 'warn'

/**
 * A configured assertion applied to agent runs during evaluation. Editable
 * (carries `updated_at` → optimistic lock). `key` selects the shared pure-function
 * scorer; `config` parameterizes it. An `llm_judge` row may carry `gate`, honoured
 * only when the run's `judgeMayGate` is true (manual runs, never CI or online).
 */
@Entity({ tableName: 'agent_eval_assertions' })
@Index({ name: 'agent_eval_assertions_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_eval_assertions_applies_idx', properties: ['organizationId', 'appliesTo', 'enabled'] })
@Index({ name: 'agent_eval_assertions_scorer_idx', properties: ['organizationId', 'scorerKey'] })
@Index({
  name: 'agent_eval_assertions_key_uq',
  expression:
    `create unique index "agent_eval_assertions_key_uq" on "agent_eval_assertions" ("organization_id", "applies_to", "key") where "deleted_at" is null`,
})
export class AgentEvalAssertion {
  [OptionalProps]?:
    | 'description' | 'config' | 'version' | 'enabled' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /**
   * Instance slug — unique per (organization, appliesTo). NOT the scorer identity:
   * `agent_eval_assertions_key_uq` allows one row per key, so overloading it with
   * the scorer identity capped the catalog at one assertion per scorer per agent
   * (e.g. two `contains` checks were unrepresentable). See `scorerKey`.
   */
  @Property({ name: 'key', type: 'varchar', length: 100 })
  key!: string

  /**
   * Which registry scorer runs — see `lib/eval/registry`. Backfilled from
   * `COALESCE(config->>'scorer', key)`, which reproduces the pre-column resolution
   * rule exactly, so existing rows keep their behaviour.
   */
  @Property({ name: 'scorer_key', type: 'varchar', length: 100 })
  scorerKey!: string

  @Property({ name: 'title', type: 'varchar', length: 200 })
  title!: string

  @Property({ name: 'description', type: 'text', nullable: true })
  description?: string | null

  /** Target agent definition id, or `'*'` to apply to every agent. */
  @Property({ name: 'applies_to', type: 'varchar', length: 100 })
  appliesTo!: string

  @Property({ name: 'type', type: 'varchar', length: 20 })
  type!: AgentEvalAssertionType

  @Property({ name: 'severity', type: 'varchar', length: 20 })
  severity!: AgentEvalSeverity

  @Property({ name: 'config', type: 'jsonb', nullable: true })
  config?: unknown | null

  @Property({ name: 'version', type: 'integer', default: 1 })
  version: number = 1

  @Property({ name: 'enabled', type: 'boolean', default: true })
  enabled: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * The verdict of one assertion against one run. Append-only (omits
 * `updated_at`/`deleted_at`) — eval results are legal records retained ≥6 years.
 * A failing `gate` result marks the run `evalPassed = false`; `warn` never blocks.
 */
@Entity({ tableName: 'agent_eval_results' })
@Index({ name: 'agent_eval_results_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_eval_results_run_idx', properties: ['agentRunId'] })
@Index({ name: 'agent_eval_results_assertion_idx', properties: ['assertionId'] })
@Index({ name: 'agent_eval_results_case_run_idx', properties: ['evalCaseRunId'] })
@Index({ name: 'agent_eval_results_matched_case_idx', properties: ['matchedEvalCaseId'] })
export class AgentEvalResult {
  [OptionalProps]?: 'evalCaseRunId' | 'matchedEvalCaseId' | 'passed' | 'score' | 'evidence' | 'evaluatedAt' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_runs. */
  @Property({ name: 'agent_run_id', type: 'uuid' })
  agentRunId!: string

  /** FK id → agent_eval_assertions. */
  @Property({ name: 'assertion_id', type: 'uuid' })
  assertionId!: string

  @Property({ name: 'assertion_key', type: 'varchar', length: 100 })
  assertionKey!: string

  /**
   * FK id → agent_eval_case_runs. Null for a result produced by the ONLINE plane
   * (inline at trace ingest, where there is no eval case); set for a result from
   * the eval plane. Nullable keeps every pre-existing row valid.
   */
  @Property({ name: 'eval_case_run_id', type: 'uuid', nullable: true })
  evalCaseRunId?: string | null

  /**
   * FK id → agent_eval_cases. Set (with `evalCaseRunId` null) when this verdict
   * comes from the ONLINE golden-match plane: a live/playground run whose input
   * matched an approved golden case, scored against that case's `expected`. Null
   * for plain online results and for eval-plane (`evalCaseRunId`) results.
   */
  @Property({ name: 'matched_eval_case_id', type: 'uuid', nullable: true })
  matchedEvalCaseId?: string | null

  /**
   * `null` means SKIPPED and is the single source of truth for it — there is no
   * separate flag. Skipped results are excluded from score AND pass aggregation
   * alike: never counted as 0, never counted as failing.
   *
   * Invariant: `score === null` ⟺ `passed === null`.
   */
  @Property({ name: 'passed', type: 'boolean', nullable: true })
  passed?: boolean | null

  @Property({ name: 'score', type: 'float', nullable: true })
  score?: number | null

  @Property({ name: 'severity', type: 'varchar', length: 20 })
  severity!: AgentEvalSeverity

  @Property({ name: 'evidence', type: 'jsonb', nullable: true })
  evidence?: unknown | null

  @Property({ name: 'evaluated_at', type: Date, onCreate: () => new Date() })
  evaluatedAt: Date = new Date()

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

export type RollupWindowKey = '24h' | '7d' | '30d' | '90d'

/**
 * A precomputed per-agent KPI window (F2 metric rollups). Updated in place via
 * upsert per `(organizationId, agentId, windowKey, windowStart)` (carries
 * `updated_at`) so the rollup worker refreshes a fixed `[windowStart, windowEnd)`
 * bucket idempotently and metrics endpoints read fresh rows by `window_key` and
 * `computed_at` instead of scanning historical runs. `metrics` jsonb shape is
 * validated by the Zod schema in data/validators.ts. Other modules referenced by
 * FK id only.
 */
@Entity({ tableName: 'agent_metric_rollups' })
@Index({ name: 'agent_metric_rollups_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Unique({
  name: 'agent_metric_rollups_org_agent_window_uq',
  properties: ['organizationId', 'agentId', 'windowKey', 'windowStart'],
})
@Index({ name: 'agent_metric_rollups_org_computed_idx', properties: ['organizationId', 'computedAt'] })
export class AgentMetricRollup {
  [OptionalProps]?: 'computedAt' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** Agent definition id — mirrors AgentRun.agentId (NOT agentDefinitionId). */
  @Property({ name: 'agent_id', type: 'varchar', length: 100 })
  agentId!: string

  /** Canonical rollup window identifier (`'24h' | '7d' | '30d' | '90d'`). */
  @Property({ name: 'window_key', type: 'varchar', length: 16 })
  windowKey!: RollupWindowKey

  @Property({ name: 'window_start', type: Date })
  windowStart!: Date

  @Property({ name: 'window_end', type: Date })
  windowEnd!: Date

  @Property({ name: 'computed_at', type: Date, onCreate: () => new Date() })
  computedAt: Date = new Date()

  /** override/eval-pass/approve-unchanged/latency/cost/count KPIs (validated by Zod). */
  @Property({ name: 'metrics', type: 'jsonb' })
  metrics!: unknown

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type GuardrailPhase = 'input' | 'output'

export type GuardrailKind =
  | 'prompt_injection'
  | 'pii'
  | 'grounding'
  | 'schema'
  | 'moderation'
  | 'tool_scope'
  | 'evidence_quote'
  | 'reference_exists'
  | 'tool_consulted'
  | 'custom_integrity'
  | 'abstain_or_review'

export type GuardrailResult = 'pass' | 'warn' | 'block'

/**
 * Append-only audit of every runtime guardrail check (omits `updated_at`/
 * `deleted_at`). One row per check per phase; `guardResults` on the AgentProposal
 * carries the same verdict for fast read. `evidence` holds REDACTED data only
 * (pointers/offsets into the encrypted artifact store) — never raw PII. Shape is
 * enforced by the Zod schema in data/validators.ts. Other modules referenced by
 * FK id only (agentRunId, proposalId).
 */
@Entity({ tableName: 'agent_guardrail_checks' })
@Index({ name: 'agent_guardrail_checks_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_guardrail_checks_run_idx', properties: ['agentRunId', 'createdAt'] })
@Index({ name: 'agent_guardrail_checks_proposal_idx', properties: ['proposalId'] })
@Index({
  name: 'agent_guardrail_checks_kind_result_outcome_idx',
  properties: ['tenantId', 'organizationId', 'kind', 'result', 'outcome'],
})
@Index({
  name: 'agent_guardrail_checks_run_holds_idx',
  expression:
    `create index "agent_guardrail_checks_run_holds_idx" on "agent_guardrail_checks" ("tenant_id", "organization_id", "agent_run_id", "holds_auto_approval") where "holds_auto_approval" = true`,
})
export class AgentGuardrailCheck {
  [OptionalProps]?:
    | 'result'
    | 'evidence'
    | 'proposalId'
    | 'ruleId'
    | 'outcome'
    | 'holdsAutoApproval'
    | 'droppedCount'
    | 'repairedCount'
    | 'shadow'
    | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_runs; NOT an ORM relation. */
  @Property({ name: 'agent_run_id', type: 'uuid' })
  agentRunId!: string

  /** FK id → agent_proposals (null for pre-call input checks). */
  @Property({ name: 'proposal_id', type: 'uuid', nullable: true })
  proposalId?: string | null

  /** Which versioned set produced this verdict. */
  @Property({ name: 'guardrail_set_version', type: 'varchar', length: 64 })
  guardrailSetVersion!: string

  @Property({ name: 'capability', type: 'varchar', length: 100 })
  capability!: string

  @Property({ name: 'phase', type: 'varchar', length: 10 })
  phase!: GuardrailPhase

  @Property({ name: 'kind', type: 'varchar', length: 30 })
  kind!: GuardrailKind

  @Property({ name: 'result', type: 'varchar', length: 10, default: 'pass' })
  result: GuardrailResult = 'pass'

  /** The integrity rule that produced the check; null for non-integrity checks. */
  @Property({ name: 'rule_id', type: 'varchar', length: 100, nullable: true })
  ruleId?: string | null

  /** The `abstain_or_review` outcome the check records (`needs_review | not_applicable`), if any. */
  @Property({ name: 'outcome', type: 'varchar', length: 32, nullable: true })
  outcome?: string | null

  /** A `warn` check that asks the disposition gate to hold auto-approval for a human. */
  @Property({ name: 'holds_auto_approval', type: 'boolean', default: false })
  holdsAutoApproval: boolean = false

  /** Items an integrity rule dropped from the output. */
  @Property({ name: 'dropped_count', type: 'integer', nullable: true })
  droppedCount?: number | null

  /** Items an integrity rule repaired in the output. */
  @Property({ name: 'repaired_count', type: 'integer', nullable: true })
  repairedCount?: number | null

  /** Recorded in shadow mode (`OM_AGENT_INTEGRITY=off`): evaluated, never enforced. */
  @Property({ name: 'shadow', type: 'boolean', default: false })
  shadow: boolean = false

  /**
   * Redacted rule-specific evidence ONLY (pointers, reason codes, counts) —
   * never raw PII. First-class attributes live on the typed columns above.
   * Shape enforced by a Zod schema in data/validators.ts.
   */
  @Property({ name: 'evidence', type: 'jsonb', nullable: true })
  evidence?: unknown | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * A versioned guardrail SET for one capability (Wave 3, Phase 4 — grounding).
 * Append-only by version (omits `updated_at`/`deleted_at`): each row pins a
 * capability's policy body under a CONTENT-HASH `version`. The grounding and
 * integrity syncs upsert one row per `(organizationId, kind, capability,
 * version)` — re-syncing an unchanged body is a no-op (idempotent), and editing
 * the body produces a new content-hash → a new append-only version. The
 * `guardrailSetVersion` recorded on every grounding `AgentGuardrailCheck` is this
 * `version`, so a verdict is replayable against the exact policy that produced it.
 * Other modules referenced by FK id only.
 */
@Entity({ tableName: 'agent_guardrail_sets' })
@Index({ name: 'agent_guardrail_sets_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_guardrail_sets_capability_idx', properties: ['organizationId', 'capability'] })
@Unique({ name: 'agent_guardrail_sets_version_uq', properties: ['organizationId', 'kind', 'capability', 'version'] })
export class AgentGuardrailSet {
  [OptionalProps]?: 'kind' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** Which policy family the set belongs to; isolates grounding and integrity versions of one capability. */
  @Property({ name: 'kind', type: 'varchar', length: 32, default: 'grounding' })
  kind: AgentGuardrailSetKind = 'grounding'

  @Property({ name: 'capability', type: 'varchar', length: 100 })
  capability!: string

  /** Content-hash of the canonical set body — the durable version key. */
  @Property({ name: 'version', type: 'varchar', length: 64 })
  version!: string

  /** The set body (`grounding` or `integrity`). Shape enforced by Zod `agentGuardrailSetBodySchema` in data/validators.ts. */
  @Property({ name: 'body', type: 'jsonb' })
  body!: unknown

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * Which authentication path an agent principal uses (agent identity spec).
 * `internal` = in-process `INVOKE_AGENT` step, NO network auth and NO interactive
 * credential. `oauth_client` = OAuth client-credentials via the `/token` server
 * (`lib/identity/agentTokenService.ts`). `authmd` = `auth.md` / ID-JAG
 * self-registration (`lib/identity/agentAuthMdService.ts`).
 */
export type AgentCredentialMode = 'internal' | 'oauth_client' | 'authmd'

/**
 * Links an AI agent to its provisioned non-interactive `auth.User` (`kind='agent'`)
 * and a scoped, least-privilege `auth.Role`, so every agent action is attributed
 * to a concrete user id through the same Command/CRUD/ACL/audit pipeline as a
 * human (agent identity & on-behalf-of spec, Wave 4 Phase 1). Editable (revoke /
 * disable) → carries `updated_at` for optimistic locking. Other modules
 * (`auth.User`, `auth.Role`, the agent definition) are referenced by FK id only —
 * NOT as ORM relations — per the cross-module decoupling rule.
 */
// One LIVE principal per (organization_id, agent_definition_id) is enforced by a
// partial unique index (`agent_principals_org_agent_uq`) over live rows
// (`WHERE deleted_at IS NULL`), created by raw SQL in Migration20260625050000. A
// `@Unique` decorator can't express a partial index (it would block re-provisioning
// after a soft-delete), so it is declared via `@Index({ expression })` — the
// repo's partial-index convention (cf. `agent_runs_eval_failed_idx`) — which
// keeps `db:generate` snapshot-aware of it instead of emitting a drop each run.
@Entity({ tableName: 'agent_principals' })
@Index({ name: 'agent_principals_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_principals_user_idx', properties: ['userId'] })
@Index({
  name: 'agent_principals_org_agent_uq',
  expression:
    `create unique index "agent_principals_org_agent_uq" on "agent_principals" ("organization_id", "agent_definition_id") where "deleted_at" is null`,
})
export class AgentPrincipal {
  [OptionalProps]?: 'credentialMode' | 'enabled' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → auth.User (kind='agent'); NOT an ORM relation. */
  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  /** FK id → the agent definition (the `defineAgent`/file-agent id). */
  @Property({ name: 'agent_definition_id', type: 'varchar', length: 100 })
  agentDefinitionId!: string

  /** FK id → auth.Role (scoped, least privilege); NOT an ORM relation. */
  @Property({ name: 'role_id', type: 'uuid' })
  roleId!: string

  /** Selects the auth path explicitly; only `internal` is provisioned in Phase 1. */
  @Property({ name: 'credential_mode', type: 'varchar', length: 20, default: 'internal' })
  credentialMode: AgentCredentialMode = 'internal'

  @Property({ name: 'enabled', type: 'boolean', default: true })
  enabled: boolean = true

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * An external agent's delegation grant (agent identity & on-behalf-of spec, Wave 4
 * Phase 3). Links an external `AgentPrincipal` (`credentialMode='oauth_client'`)
 * to the human delegator + the scopes it may mint OAuth client-credentials tokens
 * for, and is the per-request REVOCATION spine: the `/token` server refuses to
 * mint while every minted token re-checks `revokedAt`/`expiresAt` on the NEXT
 * write, so revoking stops further agent action immediately rather than at token
 * expiry. The `issuer`/`subject`/`audience` columns carry the ID-JAG identity of an
 * `authmd` grant (`lib/identity/agentAuthMdService.ts` finds-or-creates the grant by
 * `issuer` + `subject`) and stay null for an `oauth_client` grant, so one record
 * serves both paths. Editable (revoke) → carries
 * `updated_at` for optimistic locking. Dual tenancy (tenant_id + organization_id);
 * reads filter by organization_id. Other modules (`auth.User`, the agent
 * principal) are referenced by FK id only — NOT as ORM relations.
 */
@Entity({ tableName: 'agent_delegation_grants' })
@Index({ name: 'agent_delegation_grants_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_delegation_grants_principal_idx', properties: ['organizationId', 'agentPrincipalId'] })
export class AgentDelegationGrant {
  [OptionalProps]?: 'delegatorUserId' | 'expiresAt' | 'revokedAt' | 'revokedByUserId'
    | 'issuer' | 'subject' | 'audience' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_principals (the external principal); NOT an ORM relation. */
  @Property({ name: 'agent_principal_id', type: 'uuid' })
  agentPrincipalId!: string

  /** FK id → the agent principal's `auth.User` (actor on every attributed write). */
  @Property({ name: 'agent_user_id', type: 'uuid' })
  agentUserId!: string

  /** FK id → auth.User — the human delegating authority; null for system grants. */
  @Property({ name: 'delegator_user_id', type: 'uuid', nullable: true })
  delegatorUserId?: string | null

  /** `<capability>:<action>` scopes the minted token may carry. */
  @Property({ name: 'scopes', type: 'jsonb' })
  scopes!: string[]

  /** Optional hard expiry; tokens never outlive this even before revocation. */
  @Property({ name: 'expires_at', type: Date, nullable: true })
  expiresAt?: Date | null

  /** When set, every token bound to this grant is denied on its next request. */
  @Property({ name: 'revoked_at', type: Date, nullable: true })
  revokedAt?: Date | null

  /** FK id → auth.User who revoked the grant. */
  @Property({ name: 'revoked_by_user_id', type: 'uuid', nullable: true })
  revokedByUserId?: string | null

  /** ID-JAG assertion issuer (`iss`) of an `authmd` grant; null for an `oauth_client` grant. */
  @Property({ name: 'issuer', type: 'varchar', length: 500, nullable: true })
  issuer?: string | null

  /** ID-JAG assertion subject (`sub`) of an `authmd` grant; null for an `oauth_client` grant. */
  @Property({ name: 'subject', type: 'varchar', length: 500, nullable: true })
  subject?: string | null

  /** ID-JAG assertion audience (`aud`) of an `authmd` grant; null for an `oauth_client` grant. */
  @Property({ name: 'audience', type: 'varchar', length: 500, nullable: true })
  audience?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

export type AgentProposalDisposition =
  | 'pending' | 'auto_approved' | 'approved' | 'edited' | 'rejected' | 'none_proposed'

/**
 * Why an auto-approval that cleared its threshold was still routed to a human —
 * the gate the policy layer answered `review` on (`lib/disposition/autoApprovalPolicy.ts`).
 * Recorded ONLY when the proposal cleared what it was measured against and was
 * held anyway; a proposal that simply did not clear needs no explanation.
 */
export type AgentProposalAutoDispositionBlock =
  | 'near_tie'
  | 'risk'
  | 'guardrail'
  | 'trace_incomplete'
  | 'policy'

export type AgentProposalSource = 'runtime' | 'eval' | 'draft'

@Entity({ tableName: 'agent_proposals' })
@Index({ name: 'agent_proposals_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_proposals_run_idx', properties: ['organizationId', 'runId'] })
@Index({ name: 'agent_proposals_workflow_instance_idx', properties: ['organizationId', 'workflowInstanceId'] })
@Index({ name: 'agent_proposals_org_disposition_created_idx', properties: ['organizationId', 'disposition', 'createdAt'] })
@Index({
  name: 'agent_proposals_org_agent_source_created_idx',
  expression:
    `create index "agent_proposals_org_agent_source_created_idx" on "agent_proposals" ("organization_id", "agent_id", "source", "created_at") where "deleted_at" is null`,
})
@Index({
  name: 'agent_proposals_org_source_disposition_created_idx',
  properties: ['organizationId', 'source', 'disposition', 'createdAt'],
})
export class AgentProposal {
  [OptionalProps]?: 'source' | 'disposition' | 'dispositionByUserId' | 'dispositionRule' | 'dispositionReason'
    | 'workflowInstanceId' | 'stepId' | 'userTaskId' | 'confidence' | 'guardResults' | 'createdAt'
    | 'updatedAt' | 'deletedAt' | 'selectedOptionId' | 'autoDispositionBlock'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'agent_id', type: 'varchar', length: 100 })
  agentId!: string

  @Property({ name: 'run_id', type: 'uuid' })
  runId!: string

  /** FK id → workflows instance (no cross-module ORM relation). */
  @Property({ name: 'workflow_instance_id', type: 'uuid', nullable: true })
  workflowInstanceId?: string | null

  @Property({ name: 'step_id', type: 'varchar', length: 100, nullable: true })
  stepId?: string | null

  /**
   * The workflows `UserTask` raised for this proposal's human review, when one
   * was raised (spec §7.5 / A7).
   *
   * An FK-by-id to another module's row, never an ORM relation. It exists so a
   * disposition can CLOSE the review task it created: without it the task
   * outlives the decision and sits in the operator's inbox as work that has
   * already been done. Null on every auto-approved proposal (no task is ever
   * raised) and on every row written before this column existed.
   */
  @Property({ name: 'user_task_id', type: 'uuid', nullable: true })
  userTaskId?: string | null

  @Property({ name: 'payload', type: 'jsonb' })
  payload!: unknown

  @Property({ name: 'confidence', type: 'float', nullable: true })
  confidence?: number | null

  /**
   * The guardrail verdict's `checks` array attached at proposal creation (output
   * phase). Append-only audit lives in `agent_guardrail_checks`; this is the fast
   * read carried on the proposal. Validated by the Zod schema in data/validators.ts.
   */
  @Property({ name: 'guard_results', type: 'jsonb', nullable: true })
  guardResults?: unknown | null

  /**
   * Where this proposal came from. `eval` marks a proposal produced by an eval
   * replay: it is a real record of what the agent proposed, but it must never
   * reach the operator caseload and must never be disposed. Defaults to `runtime`
   * so every pre-existing row keeps its current meaning.
   */
  @Property({ name: 'source', type: 'varchar', length: 20, default: 'runtime' })
  source: AgentProposalSource = 'runtime'

  @Property({ name: 'disposition', type: 'varchar', length: 20, default: 'pending' })
  disposition: AgentProposalDisposition = 'pending'

  /** The user who disposed the proposal; null for a rule verdict or while pending. */
  @Property({ name: 'disposition_by_user_id', type: 'uuid', nullable: true })
  dispositionByUserId?: string | null

  /** The rule that disposed the proposal (e.g. `threshold`); null for a human verdict or while pending. */
  @Property({ name: 'disposition_rule', type: 'varchar', length: 64, nullable: true })
  dispositionRule?: string | null

  @Property({ name: 'disposition_reason', type: 'text', nullable: true })
  dispositionReason?: string | null

  /**
   * Which of `payload.options` the disposition selected. Set on approve/edit (and on
   * the rule-driven auto-approve, which selects the leader); null on reject, on a
   * pending proposal, and on every row written before the envelope existed.
   */
  @Property({ name: 'selected_option_id', type: 'varchar', length: 100, nullable: true })
  selectedOptionId?: string | null

  /**
   * Why an auto-approval that cleared its threshold was still held for a human.
   * Distinct from `dispositionReason`, which carries the OPERATOR's words.
   */
  @Property({ name: 'auto_disposition_block', type: 'varchar', length: 20, nullable: true })
  autoDispositionBlock?: AgentProposalAutoDispositionBlock | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * The single durable artifact of a Task-Driven Context Routing (TDCR) assembly —
 * the evidence record of *what an agent saw* for one `INVOKE_AGENT` run. Append-only
 * (omits `updated_at`/`deleted_at`) per conventions §3.2: it is immutable evidence
 * read by the trace inspector (routed vs. pruned + token usage), the guardrails
 * grounding check (cited snippets), and compliance lineage (fact → evidence).
 *
 * `routedSources`/`prunedSources`/`sources`/`redactionApplied` jsonb shapes are
 * enforced by Zod in data/validators.ts (`contextBundleRoutedSourcesSchema` etc.).
 * Other modules referenced by FK id only (agentRunId, workflowInstanceId).
 */
@Entity({ tableName: 'agent_context_bundles' })
@Index({ name: 'agent_context_bundles_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_context_bundles_run_idx', properties: ['agentRunId'] })
@Index({
  name: 'agent_context_bundles_payload_ref_idx',
  expression:
    `create index "agent_context_bundles_payload_ref_idx" on "agent_context_bundles" ("tenant_id", "organization_id", "created_at", "id") where "payload_ref" is not null`,
})
export class AgentContextBundle {
  [OptionalProps]?: 'workflowInstanceId' | 'stepId' | 'prunedSources' | 'redactionApplied' | 'payloadRef' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_runs; NOT an ORM relation. */
  @Property({ name: 'agent_run_id', type: 'uuid' })
  agentRunId!: string

  /** FK id → workflows process instance (null for standalone runs). */
  /** FK id → workflows instance (no cross-module ORM relation). */
  @Property({ name: 'workflow_instance_id', type: 'uuid', nullable: true })
  workflowInstanceId?: string | null

  @Property({ name: 'step_id', type: 'varchar', length: 100, nullable: true })
  stepId?: string | null

  @Property({ name: 'capability', type: 'varchar', length: 100 })
  capability!: string

  /**
   * Selected & packed sources: `{ kind, ref, locator?, tokens, score? }[]`. The
   * mandatory floor is always present here. Shape enforced by Zod.
   */
  @Property({ name: 'routed_sources', type: 'jsonb' })
  routedSources!: unknown

  /**
   * Excluded candidates with a reason (over budget / out of scope):
   * `{ kind, ref, reason }[]`. Records the optional-fill variance for audit.
   */
  @Property({ name: 'pruned_sources', type: 'jsonb', nullable: true })
  prunedSources?: unknown | null

  /** Provenance: `{ factId, sourceKind, sourceRef, locator? }[]` (→ lineage). */
  @Property({ name: 'sources', type: 'jsonb' })
  sources!: unknown

  @Property({ name: 'token_budget', type: 'integer' })
  tokenBudget!: number

  @Property({ name: 'tokens_used', type: 'integer' })
  tokensUsed!: number

  /** `{ field, rule }[]` redacted before the agent saw it (P4 populates richer rules). */
  @Property({ name: 'redaction_applied', type: 'jsonb', nullable: true })
  redactionApplied?: unknown | null

  /** storage-s3 ref to the packed context payload (P4 offloads the full payload). */
  @Property({ name: 'payload_ref', type: 'varchar', length: 500, nullable: true })
  payloadRef?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * The AUTHORED business definition of a process (business-process ↔ workflow
 * unification spec, 2026-09-06): what the process is FOR. It POINTS AT a
 * `workflows` definition and never restates its execution semantics — sequence,
 * retry, timers, waits, signals, branches and failure handling all belong to the
 * workflow, which is the single lifecycle owner of every execution.
 *
 * There is deliberately no agent target. A single-agent process materializes a
 * real `START → INVOKE_AGENT → END` workflow definition instead
 * (`lib/processes/materializeAgentWorkflow.ts`), so one engine runs everything
 * and the user can grow the process by editing it in the Studio.
 *
 * Execution identity is likewise NOT here: the bound `WorkflowDefinition` owns
 * `grantedFeatures` and the least-privilege `auth` principal core provisions from
 * it. `ProcessInstance.triggeredBy` records the INVOKER, which is provenance and
 * never an ACL identity — permission to start a process is not the permission set
 * the process runs with.
 *
 * User-editable → carries `updated_at` for optimistic locking (default ON).
 */
@Entity({ tableName: 'process_definitions' })
@Index({ name: 'process_definitions_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'process_definitions_workflow_idx', properties: ['organizationId', 'workflowId'] })
// The event dispatcher's lookup is a containment probe over this jsonb
// (`triggers @> '[{"kind":"event","eventPattern":"claims.claim.reported"}]'`).
// `jsonb_path_ops` is the smaller, faster opclass and supports exactly the `@>`
// operator that probe uses. Declared via `@Index({ expression })` so
// `db:generate` stays aware of it.
@Index({
  name: 'process_definitions_triggers_gin',
  expression:
    `create index "process_definitions_triggers_gin" on "process_definitions" using gin ("triggers" jsonb_path_ops)`,
})
export class ProcessDefinition {
  [OptionalProps]?:
    | 'goal'
    | 'kpis'
    | 'valueModel'
    | 'description'
    | 'inputDefaults'
    | 'inputSchema'
    | 'workflowMode'
    | 'triggers'
    | 'milestones'
    | 'enabled'
    | 'createdBy'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'name', type: 'varchar', length: 255 })
  name!: string

  @Property({ name: 'description', type: 'text', nullable: true })
  description?: string | null

  /**
   * `WorkflowDefinition.workflowId` — FK id only, never an ORM relation. REQUIRED:
   * a business process with no workflow has no execution engine, which is the
   * exact split this model removes.
   */
  @Property({ name: 'workflow_id', type: 'varchar', length: 150 })
  workflowId!: string

  /**
   * How the bound workflow is authored: `single_agent` when this definition
   * generated it (`generatedWorkflowId(id)`), `workflow` when it binds a
   * hand-authored one. Stored, never inferred from the workflow id's shape.
   */
  @Property({ name: 'workflow_mode', type: 'varchar', length: 20, default: 'workflow' })
  workflowMode: ProcessWorkflowMode = 'workflow'

  /** Default input merged under the run-time input; encrypted (encryption.ts). */
  @Property({ name: 'input_defaults', type: 'jsonb', nullable: true })
  inputDefaults?: unknown | null

  /** Optional JSON-Schema (OUTCOME-compatible subset) validating start input. */
  @Property({ name: 'input_schema', type: 'jsonb', nullable: true })
  inputSchema?: unknown | null

  /**
   * The declared entry points (`ProcessTrigger[]`, `.max(20)`): `schedule`,
   * `event` and `manual` — which makes hand-starting a declared capability rather
   * than an undocumented one. A definition with no `manual` trigger 403s on the
   * start route. Every kind converges on ONE command that starts a workflow.
   */
  @Property({ name: 'triggers', type: 'jsonb', nullable: true, default: '[]' })
  triggers?: ProcessTrigger[] | null

  /**
   * The declared milestone VOCABULARY (`ProcessMilestone[]`, `.max(50)`):
   * `{ key, label, order }`. A milestone is a business EVENT the workflow emits
   * (a step declares `milestone: '<key>'` in its advanced config), NOT an alias
   * for a step — so a stage can be reached after a parallel join, after a retry,
   * or after ten steps, and the business reader never learns there were branches.
   * A declared key no step emits is a WARNING, never an error: a definition
   * mid-edit must stay saveable.
   */
  @Property({ name: 'milestones', type: 'jsonb', nullable: true, default: '[]' })
  milestones?: ProcessMilestone[] | null

  /** The business goal this process serves, in the owner's words. */
  @Property({ name: 'goal', type: 'text', nullable: true })
  goal?: string | null

  /** Monitored KPIs (`ProcessKpiDefinition[]`), each an indicator from the KPI catalog with a target. */
  @Property({ name: 'kpis', type: 'jsonb', nullable: true, default: '[]' })
  kpis?: Array<Record<string, unknown>> | null

  /** How the business value of one case is derived (`ProcessValueModel`); null = no value tracking. */
  @Property({ name: 'value_model', type: 'jsonb', nullable: true })
  valueModel?: Record<string, unknown> | null

  @Property({ name: 'enabled', type: 'boolean', default: true })
  enabled: boolean = true

  /** FK id → auth.users; the admin who created the definition. */
  @Property({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/** Derived display status of a `ProcessInstance` (first match wins — see `deriveProcessStatus`). */
export type ProcessInstanceStatus =
  | 'running'
  | 'waiting_on_you'
  | 'question_open'
  | 'docs_requested'
  | 'fraud_hold'
  | 'auto_completing'
  | 'auto_completed'
  | 'completed'
  | 'failed'
  | 'cancelled'

/**
 * The business-facing READ MODEL of one execution — ONE row per
 * `WorkflowInstance`. It is a PROJECTION and decides nothing: the workflow
 * instance is the single lifecycle owner, and every field here is recomputed
 * from that instance, this module's own run/proposal rows and the milestone
 * events, by an idempotent recompute-from-source service
 * (`lib/processes/processProjection.ts`, rebuildable via the
 * `rebuild-processes` CLI).
 *
 * `status` is DERIVED. There is deliberately no second status column in the
 * system: the predecessor model kept one here and another on the deleted
 * `agent_process_runs` ledger, and the two could disagree on redelivery, on a
 * crash between the writes, or while an instance parked at a USER_TASK.
 *
 * The row is created BEFORE the instance exists (the start command writes it,
 * then the worker starts the workflow and stamps `workflow_instance_id`), which
 * is what lets the business-execution idempotency key live here: the partial
 * unique index below is the lock that makes one key produce exactly one
 * `WorkflowInstance`, no matter how many callers race.
 *
 * Filter-driving subject facets (`subject_type`/`subject_value_minor`/
 * `subject_fraud`) are deliberately PLAINTEXT typed columns (SQL-filterable);
 * only the free-text `subject_title` and the `input`/`failure_reason` pair are
 * encrypted (encryption.ts). Other modules are referenced by FK id only.
 */
@Entity({ tableName: 'process_instances' })
@Index({ name: 'process_instances_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'process_instances_status_idx', properties: ['organizationId', 'status', 'lastActivityAt'] })
@Index({ name: 'process_instances_value_idx', properties: ['organizationId', 'subjectValueMinor'] })
@Index({ name: 'process_instances_subject_type_idx', properties: ['organizationId', 'subjectType'] })
@Index({ name: 'process_instances_definition_idx', properties: ['processDefinitionId', 'createdAt'] })
@Index({ name: 'process_instances_source_idx', properties: ['sourceEntityType', 'sourceEntityId'] })
// The event-trigger debounce probe: "did this definition start from this trigger
// within the window?" answered by one index range scan, however many other
// executions the window holds.
@Index({
  name: 'process_instances_trigger_debounce_idx',
  expression:
    `create index "process_instances_trigger_debounce_idx" on "process_instances" ("organization_id", "process_definition_id", "triggered_by_kind", "triggered_by_ref", "created_at" desc)`,
})
@Index({
  name: 'process_instances_waiting_since_idx',
  expression:
    `create index "process_instances_waiting_since_idx" on "process_instances" ("organization_id", "waiting_since") where "waiting_since" is not null`,
})
@Index({
  name: 'process_instances_subject_fraud_idx',
  expression:
    `create index "process_instances_subject_fraud_idx" on "process_instances" ("organization_id", "subject_fraud") where "subject_fraud" = true`,
})
@Index({
  name: 'process_instances_start_publication_due_idx',
  expression:
    `create index "process_instances_start_publication_due_idx" on "process_instances" ("start_publish_after", "id") where "start_publish_after" is not null and "deleted_at" is null and "status" = 'running'`,
})
// One LIVE projection per (tenant, org, workflow instance) — the 1:1 that makes
// this a projection rather than a second execution record.
@Index({
  name: 'process_instances_workflow_instance_uq',
  expression:
    `create unique index "process_instances_workflow_instance_uq" on "process_instances" ("tenant_id", "organization_id", "workflow_instance_id") where "deleted_at" is null and "workflow_instance_id" is not null`,
})
// The BUSINESS-EXECUTION idempotency lock: one (definition, key) can never
// produce two live executions, and therefore never two workflow instances.
@Index({
  name: 'process_instances_idempotency_uq',
  expression:
    `create unique index "process_instances_idempotency_uq" on "process_instances" ("organization_id", "process_definition_id", "idempotency_key") where "idempotency_key" is not null and "deleted_at" is null`,
})
export class ProcessInstance {
  [OptionalProps]?: 'processDefinitionId' | 'workflowInstanceId' | 'workflowId' | 'workflowVersion'
    | 'startPublishAfter' | 'startEventPublishedAt' | 'starterEnqueuedAt'
    | 'triggeredBy' | 'triggeredByKind' | 'triggeredByRef' | 'idempotencyKey' | 'input'
    | 'sourceEntityType' | 'sourceEntityId' | 'subjectType' | 'subjectId' | 'subjectLabel' | 'subjectTitle' | 'subjectFacets'
    | 'subjectValueMinor' | 'subjectCurrency' | 'subjectFraud' | 'docsRequested' | 'questionOpen'
    | 'status' | 'currentStage' | 'milestonesReached' | 'agentIds' | 'costMinor' | 'cost' | 'currency'
    | 'runCount' | 'pendingProposalCount'
    | 'outcomeType' | 'outcomeId' | 'outcomeLabel' | 'failureReason'
    | 'waitingSince' | 'lastActivityAt' | 'completedAt'
    | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /**
   * FK id → `workflows` instance; NOT an ORM relation. Nullable only for the
   * window between the start command's insert and the worker stamping the
   * started instance — never null for an execution that is actually running.
   */
  @Property({ name: 'workflow_instance_id', type: 'uuid', nullable: true })
  workflowInstanceId?: string | null

  /**
   * FK id → process_definitions. NULLABLE BY DESIGN: an instance started
   * directly from the workflow Studio still projects here, it simply has no
   * business definition above it.
   */
  @Property({ name: 'process_definition_id', type: 'uuid', nullable: true })
  processDefinitionId?: string | null

  /** Denormalized workflow identity, so history survives a definition edit. */
  @Property({ name: 'workflow_id', type: 'varchar', length: 200, nullable: true })
  workflowId?: string | null

  @Property({ name: 'workflow_version', type: 'varchar', length: 50, nullable: true })
  workflowVersion?: string | null

  /**
   * WHICH declared trigger started it: `{ kind: 'schedule' }`, `{ kind: 'event',
   * ref: <eventPattern> }`, `{ kind: 'manual', ref: <userId> }`. The INVOKER
   * identity — provenance only, NEVER an ACL identity. The execution identity is
   * the bound workflow definition's own least-privilege principal.
   */
  @Property({ name: 'triggered_by', type: 'jsonb', nullable: true })
  triggeredBy?: ProcessRunTriggeredBy | null

  /** `triggeredBy.kind`, as a column so the event-trigger debounce is an index probe. */
  @Property({ name: 'triggered_by_kind', type: 'varchar', length: 32, nullable: true })
  triggeredByKind?: ProcessRunTriggeredBy['kind'] | null

  /** `triggeredBy.ref` (the event pattern for an event trigger), as a column for the same probe. */
  @Property({ name: 'triggered_by_ref', type: 'varchar', length: 255, nullable: true })
  triggeredByRef?: string | null

  /** Business-execution idempotency key; unique per (org, definition) — see the index above. */
  @Property({ name: 'idempotency_key', type: 'varchar', length: 200, nullable: true })
  idempotencyKey?: string | null

  @Property({ name: 'start_publish_after', type: Date, nullable: true })
  startPublishAfter?: Date | null

  @Property({ name: 'start_event_published_at', type: Date, nullable: true })
  startEventPublishedAt?: Date | null

  @Property({ name: 'starter_enqueued_at', type: Date, nullable: true })
  starterEnqueuedAt?: Date | null

  /** The resolved start input (defaults merged under the caller's); encrypted (encryption.ts). */
  @Property({ name: 'input', type: 'jsonb', nullable: true })
  input?: unknown | null

  /** Correlates to the triggering business record for cross-module launches. */
  @Property({ name: 'source_entity_type', type: 'varchar', length: 100, nullable: true })
  sourceEntityType?: string | null

  @Property({ name: 'source_entity_id', type: 'uuid', nullable: true })
  sourceEntityId?: string | null

  // ── Subject (the business record this process is about) ────────────────────
  /** e.g. 'Motor' — TYPE column + filter. Plaintext: must be SQL-queryable. */
  @Property({ name: 'subject_type', type: 'varchar', length: 100, nullable: true })
  subjectType?: string | null

  /** Business record id (opaque; FK by value only). */
  @Property({ name: 'subject_id', type: 'varchar', length: 200, nullable: true })
  subjectId?: string | null

  /** e.g. 'CASE-2026-04417' — low-sensitivity ref kept plaintext for `q` search. */
  @Property({ name: 'subject_label', type: 'varchar', length: 200, nullable: true })
  subjectLabel?: string | null

  /**
   * Free-text, person-readable subject — encrypted (encryption.ts →
   * `agent_orchestrator:process_instance`). Never SQL-filtered.
   */
  @Property({ name: 'subject_title', type: 'varchar', length: 300, nullable: true })
  subjectTitle?: string | null

  /** Claim value in minor units — High-value filter / value sort. Plaintext by design. Backed by a `bigint` column; hydrate as `number`, not MikroORM's default JS `bigint`. */
  @Property({ name: 'subject_value_minor', type: new BigIntType('number'), nullable: true })
  subjectValueMinor?: number | null

  /** Currency of `subjectValueMinor` — independent of `currency`, which is the AI cost currency. */
  @Property({ name: 'subject_currency', type: 'varchar', length: 3, nullable: true })
  subjectCurrency?: string | null

  /** Fraud signal — Fraud-flagged filter. Plaintext by design. */
  @Property({ name: 'subject_fraud', type: 'boolean', nullable: true })
  subjectFraud?: boolean | null

  /** Non-filterable display extras only (never queried in SQL, never read for status). Zod-validated. */
  @Property({ name: 'subject_facets', type: 'jsonb', nullable: true })
  subjectFacets?: unknown | null

  /** The subject declared it waits on documents; with a pending proposal the status is `docs_requested`. */
  @Property({ name: 'docs_requested', type: 'boolean', default: false })
  docsRequested: boolean = false

  /** The subject declared an open question; with a pending proposal the status is `question_open`. */
  @Property({ name: 'question_open', type: 'boolean', default: false })
  questionOpen: boolean = false

  // ── Derived display + aggregates ────────────────────────────────────────────
  @Property({ name: 'status', type: 'varchar', length: 30, default: 'running' })
  status: ProcessInstanceStatus = 'running'

  @Property({ name: 'current_stage', type: 'varchar', length: 100, nullable: true })
  currentStage?: string | null

  /**
   * The business milestones this execution has reached, in emission order
   * (`ProcessMilestoneReached[]`). Appended from the workflow's
   * `milestone_reached` events, idempotent per key — the business narrative,
   * carrying no step ids at all.
   */
  @Property({ name: 'milestones_reached', type: 'jsonb', nullable: true, default: '[]' })
  milestonesReached?: ProcessMilestoneReached[] | null

  /** Distinct agent ids that have run under this execution (AGENTS column). */
  @Property({ name: 'agent_ids', type: 'jsonb', nullable: true })
  agentIds?: string[] | null

  /** Backed by a `bigint` column; hydrate as `number`, not MikroORM's default JS `bigint`. */
  @Property({ name: 'cost_minor', type: new BigIntType('number'), nullable: true })
  costMinor?: number | null

  /** Exact sum of the execution's run costs (sub-cent precise). */
  @Embedded(() => MoneyColumns, { prefix: 'cost_', nullable: true })
  cost?: MoneyColumns | null

  @Property({ name: 'currency', type: 'varchar', length: 3, nullable: true })
  currency?: string | null

  @Property({ name: 'run_count', type: 'integer', default: 0 })
  runCount: number = 0

  @Property({ name: 'pending_proposal_count', type: 'integer', default: 0 })
  pendingProposalCount: number = 0

  // ── Outcome (what the BUSINESS execution produced) ──────────────────────────
  /**
   * Written when the workflow instance terminates, from the outcome the
   * terminating source DECLARED under its context `outcome` key. Nothing derives
   * one.
   *
   * Nullable BY DECISION, not by omission: a research or monitoring process
   * produces nothing and stays a valid completion, so an absent outcome is
   * NEVER a missing write.
   *
   * FK-id + snapshot per `packages/core/AGENTS.md` § Cross-Module Coupling —
   * `outcome_label` keeps the reference readable when the module that owns the
   * record is absent, and this is NEVER a cross-module ORM relation. Read
   * through `lib/tasks/outcome.ts`, never by touching the columns by hand.
   * Plaintext, like `subject_label`: a record reference, not free text.
   */
  @Property({ name: 'outcome_type', type: 'varchar', length: 150, nullable: true })
  outcomeType?: string | null

  @Property({ name: 'outcome_id', type: 'varchar', length: 200, nullable: true })
  outcomeId?: string | null

  @Property({ name: 'outcome_label', type: 'varchar', length: 200, nullable: true })
  outcomeLabel?: string | null

  /** May echo malformed input on validation failure; encrypted (encryption.ts). */
  @Property({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason?: string | null

  // ── SLA ─────────────────────────────────────────────────────────────────────
  /** When the execution entered a human-waiting state (Stuck >24h filter). */
  @Property({ name: 'waiting_since', type: Date, nullable: true })
  waitingSince?: Date | null

  /** When the execution was entered (AGE column). */
  @Property({ name: 'opened_at', type: Date })
  openedAt!: Date

  @Property({ name: 'completed_at', type: Date, nullable: true })
  completedAt?: Date | null

  @Property({ name: 'last_activity_at', type: Date, onCreate: () => new Date() })
  lastActivityAt: Date = new Date()

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * Per-(tenant, organization) presentation settings for an agent DEFINITION.
 * Agent definitions themselves are code/file-authored (see `defineAgent`), so
 * they are global and carry no per-tenant state — this table holds the tenant's
 * editable overrides for how an agent is presented in the cockpit. Today it
 * carries a single `icon` (a lucide icon name from `data/agentIcons.ts`) that
 * replaces the auto-generated initials avatar across the agent presentation
 * surfaces (agents list, overview "Agent trust" card, agent detail). Seeded
 * with sensible defaults in `setup.ts` → `seedDefaults`, idempotently.
 *
 * Editable → carries `updated_at` for optimistic locking. Keyed by the agent
 * definition id (a string like `deals.health_check`), referenced by id only —
 * NOT an ORM relation — per the cross-module decoupling rule.
 */
@Entity({ tableName: 'agent_settings' })
@Index({ name: 'agent_settings_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Unique({ name: 'agent_settings_org_agent_uq', properties: ['tenantId', 'organizationId', 'agentId'] })
export class AgentSetting {
  [OptionalProps]?: 'icon' | 'tags' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** Agent DEFINITION id (e.g. `deals.health_check`). Not an FK — decoupled. */
  @Property({ name: 'agent_id', type: 'varchar', length: 100 })
  agentId!: string

  /** Lucide icon name from `AGENT_ICON_NAMES` (data/agentIcons.ts). Null = fall back to type glyph / initials. */
  @Property({ name: 'icon', type: 'varchar', length: 64, nullable: true })
  icon?: string | null

  /**
   * Free-form operator labels, normalized and deduped on write. Because the row
   * is keyed by agent id and not by an FK, tags survive an agent that is not in
   * the live registry (module uninstalled, agent renamed or turned off) and come
   * back with it.
   */
  @Property({ name: 'tags', type: 'jsonb', nullable: true })
  tags?: string[] | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

// ── File plane: agent-produced artifacts (attachments-in / artifacts-out) ─────

/** Where a captured artifact came from. `tool_output` is reserved for a future tool-file channel. */
export type AgentRunArtifactSource = 'agent_output' | 'tool_output'

/**
 * One file an agent produced in a run (hashed and uploaded encrypted to
 * configured storage). The captured
 * file facts never change, but the row is updated when the effector promotes it
 * (`promotedAttachmentId`) and when DSAR/erasure soft-deletes it (`deleted_at`), so
 * it carries `updated_at`.
 * The file BYTES live in `storage-s3` (referenced by `storageKey`, encrypted at rest);
 * this row is inert metadata until an `attachments.attach_artifact` proposal is
 * approved and the effector materializes a durable `Attachment` (`promotedAttachmentId`).
 * Referenced by FK ids only (`runId`, `promotedAttachmentId`) — never an ORM relation.
 */
@Entity({ tableName: 'agent_run_artifacts' })
@Index({ name: 'agent_run_artifacts_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_run_artifacts_run_idx', properties: ['organizationId', 'runId'] })
@Index({
  name: 'agent_run_artifacts_run_sha_uq',
  expression:
    `create unique index "agent_run_artifacts_run_sha_uq" on "agent_run_artifacts" ("run_id", "sha256", "file_name") where "deleted_at" is null`,
})
export class AgentRunArtifact {
  [OptionalProps]?: 'source' | 'caption' | 'promotedAttachmentId' | 'createdAt' | 'updatedAt' | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_runs; NOT an ORM relation. */
  @Property({ name: 'run_id', type: 'uuid' })
  runId!: string

  /** Sanitized basename produced by the agent (no path segments). Non-sensitive metadata. */
  @Property({ name: 'file_name', type: 'varchar', length: 255 })
  fileName!: string

  @Property({ name: 'mime_type', type: 'varchar', length: 150 })
  mimeType!: string

  @Property({ name: 'file_size', type: 'integer' })
  fileSize!: number

  @Property({ name: 'sha256', type: 'varchar', length: 64 })
  sha256!: string

  /** storage-s3 object key; bytes encrypted at rest. */
  @Property({ name: 'storage_key', type: 'varchar', length: 500 })
  storageKey!: string

  /** Agent-supplied description; encrypted (encryption.ts → `agent_orchestrator:agent_run_artifact`). */
  @Property({ name: 'caption', type: 'text', nullable: true })
  caption?: string | null

  @Property({ name: 'source', type: 'varchar', length: 20, default: 'agent_output' })
  source: AgentRunArtifactSource = 'agent_output'

  /** Set when an `attachments.attach_artifact` proposal is approved and the effector runs. */
  @Property({ name: 'promoted_attachment_id', type: 'uuid', nullable: true })
  promotedAttachmentId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

// ── Eval plane: suite runs and case runs ────────────────────────────────────

export type EvalSuiteTrigger = 'manual' | 'ci' | 'scheduled'
export type EvalSuiteStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type EvalSuiteOutcome = 'passed' | 'failed' | 'advisory'
export type EvalSetSnapshotSource = 'db' | 'file'
export type EvalSuiteModelMode = 'live' | 'scripted' | 'mixed'

/**
 * One frozen eval-set manifest, stored once per (organization, agent, content
 * hash). Suite runs reference it by `eval_set_snapshot_id`, so a manifest is
 * written on its first freeze and every later run of the same content reuses the
 * row. Immutable: the version IS the content hash, so a changed manifest is a new
 * row, never an update. `manifest` is encrypted — it carries decrypted case inputs.
 * `case_ids` stays plain (opaque case UUIDs) so erasing a case finds every
 * snapshot that froze it without decrypting any manifest.
 */
@Entity({ tableName: 'agent_eval_set_snapshots' })
@Index({ name: 'agent_eval_set_snapshots_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_eval_set_snapshots_case_ids_idx', properties: ['caseIds'], type: 'gin' })
@Unique({
  name: 'agent_eval_set_snapshots_version_uq',
  properties: ['organizationId', 'agentDefinitionId', 'version'],
})
export class AgentEvalSetSnapshot {
  [OptionalProps]?: 'label' | 'source' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'agent_definition_id', type: 'varchar', length: 100 })
  agentDefinitionId!: string

  /** `sha256:<hex>` hash of the normalized manifest. */
  @Property({ name: 'version', type: 'varchar', length: 100 })
  version!: string

  @Property({ name: 'label', type: 'varchar', length: 100, nullable: true })
  label?: string | null

  @Property({ name: 'source', type: 'varchar', length: 20, nullable: true })
  source?: EvalSetSnapshotSource | null

  @Property({ name: 'case_count', type: 'integer' })
  caseCount!: number

  @Property({ name: 'assertion_count', type: 'integer' })
  assertionCount!: number

  @Property({ name: 'case_ids', type: 'text[]' })
  caseIds!: string[]

  @Property({ name: 'manifest', type: 'jsonb' })
  manifest!: unknown

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/**
 * One execution of an evaluation over a set of cases, retained >=6 years:
 * gate-run summaries are legal records, not CI-log ephemera. Never deleted, but
 * not append-only either — the replay worker and the complete/cancel commands
 * move `status`, `outcome`, scores, `summary` and the run-metadata columns, so
 * `updated_at` tracks the last write.
 *
 * `releaseId` is nullable so ONE entity serves both planes — an ad-hoc workbench
 * run has no release and pins no dataset snapshot, while a CI gate run has both.
 * Other modules referenced by FK id only.
 */
@Entity({ tableName: 'agent_eval_suite_runs' })
@Index({ name: 'agent_eval_suite_runs_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_eval_suite_runs_agent_idx', properties: ['organizationId', 'agentDefinitionId', 'createdAt'] })
@Index({
  name: 'agent_eval_suite_runs_agent_version_idx',
  properties: ['organizationId', 'agentDefinitionId', 'evalSetVersion', 'createdAt'],
})
@Index({
  name: 'agent_eval_suite_runs_manifest_hash_idx',
  properties: ['organizationId', 'agentDefinitionId', 'manifestHash'],
})
@Index({ name: 'agent_eval_suite_runs_snapshot_idx', properties: ['evalSetSnapshotId'] })
@Index({ name: 'agent_eval_suite_runs_release_idx', properties: ['releaseId', 'createdAt'] })
export class AgentEvalSuiteRun {
  [OptionalProps]?:
    | 'releaseId' | 'outcome' | 'evalSetVersion' | 'passScore' | 'minPassScore' | 'scoreVariance'
    | 'safetyRegressions' | 'baselineSuiteRunId' | 'summary' | 'triggeredBy'
    | 'startedAt' | 'finishedAt' | 'errorCount' | 'createdAt' | 'updatedAt'
    | 'evalSetSnapshotId' | 'manifestHash' | 'agentVersion' | 'callSettings'
    | 'toolSummary' | 'mockSummary' | 'modelMode'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** The subject under test — the only field both planes always have. */
  @Property({ name: 'agent_definition_id', type: 'varchar', length: 100 })
  agentDefinitionId!: string

  /** FK id -> agent_releases (lifecycle spec). Null for ad-hoc workbench runs. */
  @Property({ name: 'release_id', type: 'uuid', nullable: true })
  releaseId?: string | null

  @Property({ name: 'trigger', type: 'varchar', length: 20 })
  trigger!: EvalSuiteTrigger

  @Property({ name: 'status', type: 'varchar', length: 20, default: 'queued' })
  status: EvalSuiteStatus = 'queued'

  @Property({ name: 'outcome', type: 'varchar', length: 12, nullable: true })
  outcome?: EvalSuiteOutcome | null

  /** Records the gate policy in force, so a stored result is self-describing. */
  @Property({ name: 'judge_may_gate', type: 'boolean' })
  judgeMayGate!: boolean

  @Property({ name: 'repeat_count', type: 'integer', default: 1 })
  repeatCount: number = 1

  @Property({ name: 'case_count', type: 'integer' })
  caseCount!: number

  /** Errored != failed: excluded from passScore and reported separately. */
  @Property({ name: 'error_count', type: 'integer', default: 0 })
  errorCount: number = 0

  /** Pinned dataset snapshot; null for ad-hoc runs. */
  @Property({ name: 'eval_set_version', type: 'varchar', length: 100, nullable: true })
  evalSetVersion?: string | null

  /** Mean over non-errored, non-skipped case runs. Null when nothing was measurable. */
  @Property({ name: 'pass_score', type: 'float', nullable: true })
  passScore?: number | null

  /** Optional minimum pass score threshold (0..1); null disables threshold gating. */
  @Property({ name: 'min_pass_score', type: 'float', nullable: true })
  minPassScore?: number | null

  /** Null when repeatCount = 1 — variance is only meaningful across trials. */
  @Property({ name: 'score_variance', type: 'float', nullable: true })
  scoreVariance?: number | null

  /** Assertion keys that regressed vs the baseline; non-empty => the caller blocks. */
  @Property({ name: 'safety_regressions', type: 'jsonb', nullable: true })
  safetyRegressions?: unknown | null

  @Property({ name: 'baseline_suite_run_id', type: 'uuid', nullable: true })
  baselineSuiteRunId?: string | null

  /** FK id -> agent_eval_set_snapshots: the frozen manifest this run replays. */
  @Property({ name: 'eval_set_snapshot_id', type: 'uuid', nullable: true })
  evalSetSnapshotId?: string | null

  /**
   * Content hash of the manifest this run actually replayed. Unlike
   * `evalSetVersion` (the pin the caller asked for, possibly a free label) it is
   * set for every run that froze a manifest.
   */
  @Property({ name: 'manifest_hash', type: 'varchar', length: 100, nullable: true })
  manifestHash?: string | null

  /** Agent version the suite measured, stamped on completion from its agent runs. */
  @Property({ name: 'agent_version', type: 'varchar', length: 50, nullable: true })
  agentVersion?: string | null

  /** Eval-run model call overrides (temperature, seed); null keeps the agent's own settings. */
  @Property({ name: 'call_settings', type: 'jsonb', nullable: true })
  callSettings?: unknown | null

  /** Record/replay tool-mode counts (`EvalRunToolSummary`); null for live-tool runs. */
  @Property({ name: 'tool_summary', type: 'jsonb', nullable: true })
  toolSummary?: unknown | null

  /** Per-case tool-mock usage (`EvalRunMockSummary`). Encrypted: names tools and unmatched calls. */
  @Property({ name: 'mock_summary', type: 'jsonb', nullable: true })
  mockSummary?: unknown | null

  @Property({ name: 'model_mode', type: 'varchar', length: 20, nullable: true })
  modelMode?: EvalSuiteModelMode | null

  /** Per-assertion pass/fail plus judge counts and deltas. Encrypted: may quote agent output. */
  @Property({ name: 'summary', type: 'jsonb', nullable: true })
  summary?: unknown | null

  /** `'ci'` or the invoking userId. */
  @Property({ name: 'triggered_by', type: 'varchar', length: 100, nullable: true })
  triggeredBy?: string | null

  @Property({ name: 'started_at', type: Date, nullable: true })
  startedAt?: Date | null

  @Property({ name: 'finished_at', type: Date, nullable: true })
  finishedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type EvalCaseRunStatus = 'pending' | 'running' | 'passed' | 'failed' | 'error' | 'skipped'

/**
 * One case, executed once, inside a suite run. One row per execution (never
 * reused for a re-run), updated in place as the execution moves from `pending`
 * through `running` to its verdict, so it carries `updated_at`.
 *
 * `agentRunId` is the load-bearing link: every case run points at a REAL AgentRun
 * with real spans, tool calls, tokens and cost, so the existing trace inspector
 * works on eval runs with no new UI. It is null only when the run never started
 * (admission refused, agent unresolved), and such a case run produces no
 * AgentEvalResult rows — which is why AgentEvalResult.agent_run_id stays NOT NULL.
 */
@Entity({ tableName: 'agent_eval_case_runs' })
@Index({ name: 'agent_eval_case_runs_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Index({ name: 'agent_eval_case_runs_suite_idx', properties: ['suiteRunId', 'createdAt'] })
@Index({ name: 'agent_eval_case_runs_case_idx', properties: ['evalCaseId', 'createdAt'] })
@Index({ name: 'agent_eval_case_runs_run_idx', properties: ['agentRunId'] })
export class AgentEvalCaseRun {
  [OptionalProps]?:
    | 'agentRunId' | 'trialIndex' | 'status' | 'score' | 'passed'
    | 'latencyMs' | 'costMinor' | 'currency' | 'errorMessage' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id -> agent_eval_suite_runs. */
  @Property({ name: 'suite_run_id', type: 'uuid' })
  suiteRunId!: string

  /** FK id -> agent_eval_cases. */
  @Property({ name: 'eval_case_id', type: 'uuid' })
  evalCaseId!: string

  /** FK id -> agent_runs. Null when the run never started. */
  @Property({ name: 'agent_run_id', type: 'uuid', nullable: true })
  agentRunId?: string | null

  /** 0-based trial index when the suite runs each case more than once. */
  @Property({ name: 'trial_index', type: 'integer', default: 0 })
  trialIndex: number = 0

  @Property({ name: 'status', type: 'varchar', length: 20, default: 'pending' })
  status: EvalCaseRunStatus = 'pending'

  @Property({ name: 'score', type: 'float', nullable: true })
  score?: number | null

  /** Null means SKIPPED — excluded from both score and pass aggregation. */
  @Property({ name: 'passed', type: 'boolean', nullable: true })
  passed?: boolean | null

  @Property({ name: 'latency_ms', type: 'integer', nullable: true })
  latencyMs?: number | null

  /** Backed by a `bigint` column; hydrate as `number`, matching `AgentRun.costMinor`. */
  @Property({ name: 'cost_minor', type: new BigIntType('number'), nullable: true })
  costMinor?: number | null

  /** ISO 4217 currency code propagated from the underlying `AgentRun.currency`. */
  @Property({ name: 'currency', type: 'varchar', length: 3, nullable: true })
  currency?: string | null

  /** Encrypted: a failure message can quote model output. */
  @Property({ name: 'error_message', type: 'text', nullable: true })
  errorMessage?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, defaultRaw: 'now()', onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

// ── Model pricing catalog (spec 2026-12-10 cost accounting) ───────────────────

/**
 * One immutable version of a model's price list. Rows are NEVER updated: a
 * price change is a new row with a later `effective_from`, so a stored run cost
 * can always be reproduced from `agent_runs.pricing_version_id`.
 *
 * `tenant_id` null = global reference data written by the pricing sync
 * (`litellm` / `models_dev`); a tenant row (`override`) is that tenant's
 * negotiated / regional / early price and wins over every global row.
 * Retiring an override sets `deleted_at`. Not tenant business data — no PII.
 */
@Entity({ tableName: 'agent_model_price_schedules' })
@Index({ name: 'agent_model_price_schedules_model_idx', properties: ['model', 'effectiveFrom'] })
@Index({ name: 'agent_model_price_schedules_tenant_idx', properties: ['tenantId', 'model'] })
export class AgentModelPriceSchedule {
  [OptionalProps]?:
    | 'tenantId'
    | 'organizationId'
    | 'currency'
    | 'contextWindow'
    | 'notes'
    | 'contentHash'
    | 'createdBy'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'provider', type: 'varchar', length: 64 })
  provider!: string

  @Property({ name: 'model', type: 'varchar', length: 256 })
  model!: string

  /** `litellm` | `models_dev` | `override`. */
  @Property({ name: 'source', type: 'varchar', length: 20 })
  source!: string

  @Property({ name: 'effective_from', type: Date })
  effectiveFrom!: Date

  @Property({ name: 'currency', type: 'varchar', length: 3, default: 'USD' })
  currency: string = 'USD'

  /** `PriceRule[]` — meters with decimal-string per-1M prices and conditions. */
  @Property({ name: 'rules', type: 'jsonb' })
  rules!: Array<Record<string, unknown>>

  @Property({ name: 'context_window', type: 'integer', nullable: true })
  contextWindow?: number | null

  @Property({ name: 'notes', type: 'text', nullable: true })
  notes?: string | null

  /** Order-independent hash of `rules`; the sync inserts a new version only when it changes. */
  @Property({ name: 'content_hash', type: 'text', nullable: true })
  contentHash?: string | null

  @Property({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

/**
 * A price meter on which the primary (LiteLLM) and check (models.dev) catalogs
 * disagree beyond the configured threshold — queued for a human to accept the
 * primary value, pin an override, or dismiss. Global reference data.
 */
@Entity({ tableName: 'agent_pricing_discrepancies' })
@Index({ name: 'agent_pricing_discrepancies_status_idx', properties: ['status', 'detectedAt'] })
@Unique({ name: 'agent_pricing_discrepancies_key_uq', properties: ['provider', 'model', 'meter', 'primaryValue', 'checkValue'] })
export class AgentPricingDiscrepancy {
  [OptionalProps]?: 'status' | 'resolvedBy' | 'resolvedAt' | 'detectedAt' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'provider', type: 'varchar', length: 64 })
  provider!: string

  @Property({ name: 'model', type: 'varchar', length: 256 })
  model!: string

  @Property({ name: 'meter', type: 'varchar', length: 30 })
  meter!: string

  @Property({ name: 'primary_source', type: 'varchar', length: 20 })
  primarySource!: string

  @Property({ name: 'primary_value', type: 'varchar', length: 40 })
  primaryValue!: string

  @Property({ name: 'check_source', type: 'varchar', length: 20 })
  checkSource!: string

  @Property({ name: 'check_value', type: 'varchar', length: 40 })
  checkValue!: string

  @Property({ name: 'diff_pct', type: 'float' })
  diffPct!: number

  /** `open` | `accepted` | `dismissed`. */
  @Property({ name: 'status', type: 'varchar', length: 20, default: 'open' })
  status: string = 'open'

  @Property({ name: 'detected_at', type: Date, onCreate: () => new Date() })
  detectedAt: Date = new Date()

  @Property({ name: 'resolved_by', type: 'uuid', nullable: true })
  resolvedBy?: string | null

  @Property({ name: 'resolved_at', type: Date, nullable: true })
  resolvedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

/**
 * A model the organization keeps an eye on in the price catalog. The default
 * "Tracked" view joins these with used, overridden and agent-configured models,
 * so it never has to load the whole multi-source catalog.
 */
@Entity({ tableName: 'agent_pricing_watched_models' })
@Unique({ name: 'agent_pricing_watched_models_key_uq', properties: ['tenantId', 'organizationId', 'provider', 'model'] })
export class AgentPricingWatchedModel {
  [OptionalProps]?: 'createdBy' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'provider', type: 'varchar', length: 64 })
  provider!: string

  @Property({ name: 'model', type: 'varchar', length: 256 })
  model!: string

  @Property({ name: 'created_by', type: 'uuid', nullable: true })
  createdBy?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

/**
 * One organization's review of a global price discrepancy. The discrepancy row
 * itself is system-managed by the sync (`open` / `outdated`); each tenant keeps
 * its own accept/dismiss decision here, and that decision overrides the global
 * status in the tenant's view. No row means the tenant has not reviewed it.
 */
@Entity({ tableName: 'agent_pricing_discrepancy_reviews' })
@Index({ name: 'agent_pricing_discrepancy_reviews_scope_idx', properties: ['tenantId', 'organizationId'] })
@Unique({ name: 'agent_pricing_discrepancy_reviews_key_uq', properties: ['tenantId', 'organizationId', 'discrepancyId'] })
export class AgentPricingDiscrepancyReview {
  [OptionalProps]?: 'resolvedBy' | 'resolvedAt' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'discrepancy_id', type: 'uuid' })
  discrepancyId!: string

  /** `accepted` | `dismissed`. */
  @Property({ name: 'status', type: 'varchar', length: 20 })
  status!: string

  @Property({ name: 'resolved_by', type: 'uuid', nullable: true })
  resolvedBy?: string | null

  @Property({ name: 'resolved_at', type: Date, nullable: true })
  resolvedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type AgentRunReviewDisposition = 'acknowledged' | 'escalated' | 'false_positive'

/**
 * Append-only human review acknowledgement for a trace run in the `needs-review`
 * or `not-applicable` queues. Kept separate from `agent_runs` so terminal run
 * telemetry stays immutable and encrypted reviewer notes (`note`) are isolated
 * from high-volume run list reads. At most one acknowledgement per run within
 * `(tenant_id, organization_id)`.
 */
@Entity({ tableName: 'agent_run_reviews' })
@Index({ name: 'agent_run_reviews_tenant_org_idx', properties: ['tenantId', 'organizationId'] })
@Unique({ name: 'agent_run_reviews_run_uq', properties: ['tenantId', 'organizationId', 'agentRunId'] })
export class AgentRunReview {
  [OptionalProps]?: 'note' | 'reviewedAt' | 'createdAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  /** FK id → agent_runs; NOT an ORM relation. */
  @Property({ name: 'agent_run_id', type: 'uuid' })
  agentRunId!: string

  /** `acknowledged` | `escalated` | `false_positive`. */
  @Property({ name: 'disposition', type: 'varchar', length: 30 })
  disposition!: AgentRunReviewDisposition

  /** Optional reviewer note; encrypted at rest via `encryption.ts`. */
  @Property({ name: 'note', type: 'text', nullable: true })
  note?: string | null

  /** FK id → auth.users; the reviewer who acknowledged the run. */
  @Property({ name: 'reviewed_by', type: 'uuid' })
  reviewedBy!: string

  @Property({ name: 'reviewed_at', type: Date, onCreate: () => new Date() })
  reviewedAt: Date = new Date()

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

/** The row family a trace content retention cursor walks. */
export type AgentTraceContentRetentionSource = 'llm_span' | 'context_bundle'

/**
 * How far the trace content retention sweep has walked one row family of one
 * organization, in `(created_at, id)` order. One row per
 * `(tenant, organization, source)`, written with an atomic upsert; a missing
 * row means the sweep starts from the beginning.
 */
@Entity({ tableName: 'agent_trace_content_retention_cursors' })
@Unique({
  name: 'agent_trace_content_retention_cursors_scope_uq',
  properties: ['tenantId', 'organizationId', 'source'],
})
export class AgentTraceContentRetentionCursor {
  [OptionalProps]?: 'cursorCreatedAt' | 'cursorRowId' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'source', type: 'varchar', length: 32 })
  source!: AgentTraceContentRetentionSource

  @Property({ name: 'cursor_created_at', type: Date, nullable: true })
  cursorCreatedAt?: Date | null

  @Property({ name: 'cursor_row_id', type: 'uuid', nullable: true })
  cursorRowId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type AgentTraceExportStatus = 'ok' | 'error'

/**
 * One recorded OTel export outcome: a run's export job reaching success or
 * giving up, or a settings test span (`agentRunId` null). Append-only; export
 * health is read from the latest row per status, so concurrent jobs never
 * overwrite each other. `destinationId` names the destination kind
 * (`deployment` / `integration`), never an endpoint URL or header.
 */
@Entity({ tableName: 'agent_trace_exports' })
@Index({
  name: 'agent_trace_exports_scope_created_idx',
  expression:
    `create index "agent_trace_exports_scope_created_idx" on "agent_trace_exports" ("tenant_id", "organization_id", "created_at" desc)`,
})
@Index({
  name: 'agent_trace_exports_org_run_created_idx',
  expression:
    `create index "agent_trace_exports_org_run_created_idx" on "agent_trace_exports" ("organization_id", "agent_run_id", "created_at" desc)`,
})
@Index({
  name: 'agent_trace_exports_scope_status_created_idx',
  expression:
    `create index "agent_trace_exports_scope_status_created_idx" on "agent_trace_exports" ("tenant_id", "organization_id", "status", "created_at" desc)`,
})
export class AgentTraceExport {
  [OptionalProps]?: 'agentRunId' | 'destinationId' | 'errorCode' | 'attempts' | 'exportedAt' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'agent_run_id', type: 'uuid', nullable: true })
  agentRunId?: string | null

  @Property({ name: 'destination_id', type: 'varchar', length: 200, nullable: true })
  destinationId?: string | null

  @Property({ name: 'status', type: 'varchar', length: 20 })
  status!: AgentTraceExportStatus

  @Property({ name: 'error_code', type: 'varchar', length: 100, nullable: true })
  errorCode?: string | null

  @Property({ name: 'attempts', type: 'int', default: 1 })
  attempts: number = 1

  @Property({ name: 'exported_at', type: Date, nullable: true })
  exportedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

export type AgentDefinitionLifecycle = 'draft' | 'published' | 'archived'
export type AgentDefinitionResultKind = 'research' | 'proposal'

/**
 * Versioned organization-scoped UI-defined agent definition (`custom.<slug>`).
 * Supports coexisting `published` and `draft` versions plus historical `archived`
 * rows per `(tenant_id, organization_id, agent_id)`. Sensitive authoring fields
 * (`instructions`, `sample_input`) are encrypted at rest via `encryption.ts`.
 */
@Entity({ tableName: 'agent_definitions' })
@Unique({
  name: 'agent_definitions_scope_agent_version_uq',
  properties: ['tenantId', 'organizationId', 'agentId', 'version'],
})
@Index({
  name: 'agent_definitions_one_published_uq',
  expression:
    `create unique index "agent_definitions_one_published_uq" on "agent_definitions" ("tenant_id", "organization_id", "agent_id") where "lifecycle" = 'published' and "deleted_at" is null`,
})
@Index({
  name: 'agent_definitions_one_draft_uq',
  expression:
    `create unique index "agent_definitions_one_draft_uq" on "agent_definitions" ("tenant_id", "organization_id", "agent_id") where "lifecycle" = 'draft' and "deleted_at" is null`,
})
@Index({
  name: 'agent_definitions_org_lifecycle_idx',
  expression:
    `create index "agent_definitions_org_lifecycle_idx" on "agent_definitions" ("tenant_id", "organization_id", "lifecycle", "updated_at" desc) where "deleted_at" is null`,
})
export class AgentDefinition {
  [OptionalProps]?:
    | 'lifecycle'
    | 'tools'
    | 'skills'
    | 'allowedActions'
    | 'facts'
    | 'defaultProvider'
    | 'defaultModel'
    | 'modelSettings'
    | 'maxSteps'
    | 'sampleInput'
    | 'requiredFeatures'
    | 'acceptedMediaTypes'
    | 'attachmentLimits'
    | 'createdByUserId'
    | 'publishedByUserId'
    | 'publishedAt'
    | 'createdAt'
    | 'updatedAt'
    | 'deletedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid' })
  organizationId!: string

  @Property({ name: 'agent_id', type: 'varchar', length: 120 })
  agentId!: string

  @Property({ name: 'slug', type: 'varchar', length: 64 })
  slug!: string

  @Property({ name: 'version', type: 'int' })
  version!: number

  @Property({ name: 'lifecycle', type: 'varchar', length: 20, default: 'draft' })
  lifecycle: AgentDefinitionLifecycle = 'draft'

  @Property({ name: 'definition_hash', type: 'varchar', length: 80 })
  definitionHash!: string

  @Property({ name: 'label', type: 'varchar', length: 160 })
  label!: string

  @Property({ name: 'description', type: 'text' })
  description!: string

  @Property({ name: 'agent_type', type: 'varchar', length: 32 })
  agentType!: AgentType

  @Property({ name: 'result_kind', type: 'varchar', length: 20 })
  resultKind!: AgentDefinitionResultKind

  @Property({ name: 'instructions', type: 'text' })
  instructions!: string

  @Property({ name: 'tools', type: 'jsonb' })
  tools: string[] = []

  @Property({ name: 'skills', type: 'jsonb' })
  skills: string[] = []

  @Property({ name: 'allowed_actions', type: 'jsonb', nullable: true })
  allowedActions?: string[] | null

  @Property({ name: 'facts', type: 'jsonb', nullable: true })
  facts?: unknown[] | null

  @Property({ name: 'outcome_schema', type: 'jsonb' })
  outcomeSchema!: Record<string, unknown>

  @Property({ name: 'default_provider', type: 'varchar', length: 64, nullable: true })
  defaultProvider?: string | null

  @Property({ name: 'default_model', type: 'varchar', length: 160, nullable: true })
  defaultModel?: string | null

  @Property({ name: 'model_settings', type: 'jsonb', nullable: true })
  modelSettings?: Record<string, unknown> | null

  @Property({ name: 'max_steps', type: 'int', nullable: true })
  maxSteps?: number | null

  @Property({ name: 'sample_input', type: 'jsonb', nullable: true })
  sampleInput?: unknown | null

  @Property({ name: 'required_features', type: 'jsonb' })
  requiredFeatures: string[] = ['agent_orchestrator.agents.run']

  @Property({ name: 'accepted_media_types', type: 'jsonb', nullable: true })
  acceptedMediaTypes?: string[] | null

  @Property({ name: 'attachment_limits', type: 'jsonb', nullable: true })
  attachmentLimits?: Record<string, number> | null

  @Property({ name: 'created_by_user_id', type: 'uuid', nullable: true })
  createdByUserId?: string | null

  @Property({ name: 'published_by_user_id', type: 'uuid', nullable: true })
  publishedByUserId?: string | null

  @Property({ name: 'published_at', type: Date, nullable: true })
  publishedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({
    name: 'updated_at',
    type: Date,
    onCreate: () => new Date(),
    onUpdate: (def: AgentDefinition) =>
      new Date(Math.max(Date.now(), (def.updatedAt instanceof Date ? def.updatedAt.getTime() : 0) + 1)),
  })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}
