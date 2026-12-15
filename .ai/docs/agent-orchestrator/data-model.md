# Agent Orchestrator — Data Model & Migrations

Reference extracted from `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`.

## Migration Policy (Pre-GA)

`agent_orchestrator` is **Pre-GA** and uses standard **stacked MikroORM migrations** (`yarn db:generate` + updating `migrations/.snapshot-open-mercato.json`), following `packages/core/AGENTS.md` → Entity Schema And Migration Workflow.

- The previous `squash-only` and `zero-DDL` restrictions are retired. Do NOT encode new persistent schema fields into JSONB/span/module-config stand-ins solely to avoid DDL.
- Schema tests load all migrations in chronological order through `__tests__/helpers/migrations.ts` (`readAllMigrationsSql()`).
- Do not run `yarn db:migrate` unless the user explicitly asks to apply migrations locally; PRs ship migration files and the updated snapshot.

## Data Model Constraints (`data/entities.ts`)

All rows are scoped by `tenantId` + `organizationId`. Cross-module links are FK ids only (no ORM relations across modules).

- **AgentRun** (`agent_runs`) — immutable audit of ONE AGENT EXECUTION (`running → ok|error`). It answers "what did the agent do", never "what stage is the business process at". MUST carry `agentId`, `resultKind`; `agent_type` records the DECLARED type and is NULLABLE (runs predating the declaration, and agents that make none, have none); `parentRunId` links nested in-process sub-agents; `proposalId` links the disposition. **`(workflowInstanceId, stepId, invocationId)` IS the invocation's identity** and a partial-unique index enforces it — a caller finds the run it caused by naming it, never by asking for the newest run since a timestamp, which cannot tell two concurrent runs of the same agent apart. All three are null together for a Playground or eval run.
- **AgentProposal** (`agent_proposals`) — the proposal envelope: `payload` is `{ options[], rationale? }`, N ranked alternatives of which a disposition selects AT MOST one (`selected_option_id`). MUST track disposition (`pending → auto_approved|approved|edited|rejected`); an EMPTY option set is stamped `none_proposed` at creation and is never operator-settable. `auto_disposition_block` (`near_tie` | `risk` | `guardrail` | `trace_incomplete` | `policy`) records WHICH POLICY GATE held a threshold-clearing auto-approval for a human — never `disposition_reason`, which is the operator's. Applied only via effector command.
- **AgentSpan** (`agent_spans`) / **AgentToolCall** (`agent_tool_calls`) — append-only OTel-GenAI trace tree. Full payloads offload to S3; rows keep redacted summaries.
- **AgentCorrection** (`agent_corrections`) — append-only flywheel entry. MUST record `action` (`edit|reject|override|answer`) + mandatory `reason`.
- **AgentEvalCase** (`agent_eval_cases`) — regression case (`draft → approved → archived`), sourced from a correction or golden run. Editable.
- **AgentEvalAssertion** (`agent_eval_assertions`) — applied per-agent or `*`. An `llm_judge` row may carry `gate`, but it only gates where `judgeMayGate` is true (manual workbench runs); CI and online ingest run with `false`. Eval-set files refuse `gate` on a judge, and export rewrites it to `warn`. Partial unique on `(org, appliesTo, key)` where `deleted_at IS NULL`.
- **AgentEvalResult** (`agent_eval_results`) — append-only verdict of one assertion on one run.
- **AgentMetricRollup** (`agent_metric_rollups`) — precomputed KPI snapshot updated in place via upsert (`updated_at`); unique per `(org, agent, windowKey, windowStart)` and indexed by `(org, computedAt)`.
- **AgentGuardrailCheck** (`agent_guardrail_checks`) — append-only audit of every runtime check; evidence MUST be redacted (never raw PII).
- **AgentGuardrailSet** (`agent_guardrail_sets`) — versioned policy (content-hash version); append-only by version.
- **AgentContextBundle** (`agent_context_bundles`) — immutable per-run TDCR evidence (routed/pruned sources, tokens, redaction).
- **AgentPrincipal** (`agent_principals`) — links an agent to a non-interactive `auth.User` (`kind='agent'`) + scoped `auth.Role`. `credentialMode` ∈ `internal|oauth_client|authmd`; live partial-unique on `(org, agent)`.
- **AgentDelegationGrant** (`agent_delegation_grants`) — external agent's revocable OAuth/ID-JAG grant. Revocation denies every minted token on its NEXT request, not at expiry.
- **AgentRunSession** (`agent_run_sessions`) — DB-backed cross-process correlation (runner ↔ `mcp:serve-http`). An in-process Map does NOT work across processes.
- **AgentTraceContentRetentionCursor** (`agent_trace_content_retention_cursors`) — how far the trace content retention sweep has walked one row family (`llm_span` | `context_bundle`) of one organization. Unique on `(tenant, org, source)`; written ONLY by an atomic upsert (`ON CONFLICT … DO UPDATE`), never read-modify-write.
- **AgentTraceExport** (`agent_trace_exports`) — append-only OTel export outcome ledger: one row per recorded outcome (`ok` | `error`, `error_code`, `attempts`, `destination_id` = destination KIND, never a URL or header). `agent_run_id` is null for a settings test span. Export health is the latest row per status for `(tenant, org)` — never a stored single-slot record. Writes are fail-open.
- **ProcessDefinition** (`process_definitions`) — the AUTHORED business definition: name, `workflow_id` (REQUIRED — a process with no workflow has no engine), `input_schema`/`input_defaults`, `outcome_schema`, `triggers` (jsonb, GIN-indexed), `milestones` (the declared VOCABULARY), `ui_metadata`, `enabled`. User-editable → `updated_at` optimistic locking. It carries NO execution identity: the bound workflow owns `grantedFeatures` and the principal core provisions from it.
- **ProcessInstance** (`process_instances`) — the business-facing READ MODEL of one `WorkflowInstance`, and nothing more. Live partial-unique on `(tenant, org, workflow_instance_id)` — the 1:1 that makes it a projection rather than a second execution record — plus live partial-unique on `(org, process_definition_id, idempotency_key) WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL`, the business-execution lock. `process_definition_id` is NULLABLE: an instance started from the Studio still projects, it simply has no business definition above it. `status` is DERIVED and never independently transitioned. `triggered_by` jsonb `{ kind, ref? }` is the INVOKER, never an ACL identity. `subject_currency` pairs with `subject_value_minor`; `currency` is the AI cost currency of `cost_minor` and the exact `cost_*` money columns. `milestones_reached` is the one field accumulated atomically rather than recomputed, because a milestone is an event that HAPPENED.
