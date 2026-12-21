# Execution Plan — Promote run-level and guardrail columns (agent_orchestrator PR 4 / P1a)

**Date:** 2026-12-15
**Slug:** ao-promote-run-and-guardrail-columns
**Branch:** feat/ao-promote-run-and-guardrail-columns
**Engine:** om-auto-create-pr-loop (Spec-implementation run; `--loop` forwarded by om-auto-create-pr)
**Base:** origin/main @ 0c067598401
**Prerequisites verified on origin/main:** #12312, #12517, #12659, #12657, #12661 merged; `Migration20261215120000_agent_trace_exports_retention_cursors.ts` and `Migration20261215180000_agent_eval_set_snapshots.ts` present. #12672 (`agent_run_reviews`) is still OPEN — not on main, nothing to preserve yet. #12670 (`evidence_quote`) and #12603 (eval `source` filter) are merged and preserved.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Add promoted columns, indexes and backfill migration | inline | done | 10bab3337d1 |
| 2 | 2.1 | Persist typed guardrail check columns in persistVerdict | inline | done | 892b99c8ccc |
| 2 | 2.2 | Read typed check columns in integrity summary and disposition | inline | done | 930c0cf5235 |
| 2 | 2.3 | Consume typed check fields in trace UI and GuardrailsCard | inline | done | 03d42450ac2 |
| 2 | 2.4 | Discriminate guardrail sets by the kind column | inline | done | b5ec7946397 |
| 3 | 3.1 | Stamp invoker, principal, entry point and capture columns at run creation | inline | done | 74c6dcbf1ce |
| 3 | 3.2 | Stamp integrity outcome and raw output key at run completion | inline | done | 95c0aa6b155 |
| 3 | 3.3 | Replace the artifact.capture span with run columns | inline | done | 98ddd47afab |
| 3 | 3.4 | Stamp promoted run columns from trace ingest | inline | done | fda49aedd3c |
| 4 | 4.1 | Slim the run manifest and read run columns in the run detail API and manifest card | inline | done | ff7ff7a98dc |
| 4 | 4.2 | Read promoted run columns in OTel export | dispatch | done | 9cc155924c2 |
| 4 | 4.3 | Read promoted run columns in run compare | dispatch | done | fbb4097c186 |
| 4 | 4.4 | Authorize raw_output artifacts via run.rawOutputKey | inline | done | 5e8427bfc5b |
| 5 | 5.1 | Filter GET /runs by promoted columns and drop the review-id cap | inline | done | 6b75b2f150a |
| 6 | 6.1 | Update agent orchestrator docs for the promoted columns | dispatch:cheap | done | 042d17b2b92 |
| 6 | 6.2-gate-fix | Seed typed integrity columns in fixtures and keep ruleId on guardrail-check list items | inline | done | eeb3051e881 |
| 7 | 7.1-review-fix | Stamp integrity on the unexpected-error fail path, fill capture level on later ingests, record the agent principal for token and eval runs, harden backfill casts | inline | done | f8bda031342 |
| 7 | 7.2-review-fix | Treat an empty holdsAutoApproval query value as unset | inline | done | af2eb71cdc7 |

## Goal

Retire the zero-DDL stand-ins: run-level attributes stuffed into synthetic `run.manifest` / `artifact.capture` spans and first-class guardrail attributes stuffed into `agent_guardrail_checks.evidence` JSONB become real, indexed columns on `agent_runs`, `agent_guardrail_checks` and `agent_guardrail_sets`, written on every run (also with `OM_AGENT_TRACE_CAPTURE=off`) and read directly by the API, disposition, OTel export, run compare and the trace UI.

## Scope

### A. `agent_runs` (AgentRun)
- New nullable columns: `invoker_kind varchar(32)`, `invoker_user_id uuid`, `invoker_api_key_id uuid`, `invoker_owner_user_id uuid`, `principal_id uuid`, `principal_user_id uuid`, `on_behalf_of_user_id uuid`, `entry_point varchar(32)`, `channel varchar(32)`, `correlation_id varchar(128)`, `definition_hash`, `capture_level varchar(16)`, `raw_output_key varchar(500)`, `integrity_outcome varchar(32)`, `artifact_capture_failed_count int not null default 0`, `artifact_capture_failure_reason varchar(200)`.
- Partial org-scoped indexes: `(organization_id, correlation_id) WHERE correlation_id IS NOT NULL`, `(organization_id, invoker_user_id, created_at) WHERE invoker_user_id IS NOT NULL`, `(organization_id, entry_point, created_at) WHERE entry_point IS NOT NULL`, `(organization_id, integrity_outcome, created_at) WHERE integrity_outcome IS NOT NULL`.
- Written by `runs.create` (identity/entry/correlation/definition/capture), `runs.complete`/`runs.fail` (integrity outcome, raw output key), the artifact collector (artifact capture columns) and trace ingest — independent of trace capture.
- `run.manifest` keeps only trace/snapshot diagnostics (`om.tool_acl`, `om.prompt.*`, `om.tools.*`, `om.skills`, `om.knowledge`, `om.platform_trace`, model/provider, `om.capture` policy snapshot without `level`, …); the synthetic `artifact.capture` span is retired.

### B. `agent_guardrail_checks` / `agent_guardrail_sets`
- Check columns: `rule_id varchar(100)`, `outcome varchar(32)`, `holds_auto_approval boolean not null default false`, `dropped_count int`, `repaired_count int`, `shadow boolean not null default false`; indexes `(tenant_id, organization_id, kind, result, outcome)` and partial `(tenant_id, organization_id, agent_run_id, holds_auto_approval) WHERE holds_auto_approval = true`.
- `persistVerdict` splits the promoted keys out of the in-memory check evidence into columns; `evidence` keeps only rule-specific pointers/reason codes. Rules keep their in-memory `GuardrailCheck` contract.
- Set column `kind varchar(32) not null default 'grounding'`; unique becomes `(organization_id, kind, capability, version)`.

### C. Readers
- Integrity summary, disposition (`holdsAutoApproval`), run detail, artifact route (`raw_output` via `run.rawOutputKey`), OTel export, run compare, trace UI, `GET /runs` filters (`entryPoint`, `correlationId`, `invokerUserId`, `integrityOutcome`; `needs-review`/`not-applicable` via `integrity_outcome`, no 500-id cap, `#12603` `source` filter kept).

## Non-goals

- Deleting dead columns (`process_definitions.{ui_metadata,outcome_schema}`, `process_instances.{assignee_user_id,team_id}`, `agent_runs.{context_routing,human_confirmed_at}`) or the `filter=overridden` facet — PR 7.
- Any change to `ProcessDefinition`, `ProcessInstance`, `AgentEvalCase`, `AgentEvalSuiteRun`, `AgentEvalSetSnapshot`, `AgentProposal`, `AgentRunSession`, `AgentTraceExport`, `AgentTraceContentRetentionCursor`.
- `@deprecated` shims, dual-read fallbacks for pre-migration spans/evidence, `upgrade-notes/unreleased/` fragments (Pre-GA, user pre-approved). Historic rows are backfilled once by the migration instead.
- New Traces-list UI filter controls (the API gains the filters; UI controls are a follow-up).

## Implementation Plan

### Phase 1: Schema

#### 1.1 Add promoted columns, indexes and backfill migration
- `data/entities.ts`: new properties + `@Index` declarations on `AgentRun`, `AgentGuardrailCheck`, `AgentGuardrailSet` (unique becomes `(organizationId, kind, capability, version)`).
- One stacked migration `Migration20261215200000_agent_promoted_run_guardrail_columns.ts` (scoped SQL, no generator churn) + `.snapshot-open-mercato.json` update; one-time SQL backfill of historic rows from `evidence` / `run.manifest` / `artifact.capture` / set `body->>'kind'`.
- Schema test via `__tests__/helpers/migrations.ts`.

### Phase 2: Guardrail checks and sets

#### 2.1 Persist typed guardrail check columns in persistVerdict
- `lib/guardrails/checkColumns.ts`: split a `GuardrailCheck` into typed columns + residual evidence; `persistVerdict` writes them.

#### 2.2 Read typed check columns in integrity summary and disposition
- `summary.ts` derives the summary/outcome from typed columns (and an in-memory variant for runners); `dispositionService` counts `holdsAutoApproval = true` warn rows directly.

#### 2.3 Consume typed check fields in trace UI and GuardrailsCard
- `components/types.ts` / `guardrailEvidence.ts` / `GuardrailsCard.tsx` read `ruleId`, `outcome`, `holdsAutoApproval`, `droppedCount`, `repairedCount`, `shadow` from the row; keep `#12670` `evidence_quote` rendering and `#12280`/`#12604` UX.

#### 2.4 Discriminate guardrail sets by the kind column
- `integritySets.ts` / `syncGroundingSets.ts` write and filter by `kind`; isolation test.

### Phase 3: Run-level columns

#### 3.1 Stamp invoker, principal, entry point and capture columns at run creation
- `runs.create` accepts the new fields; `createRun` derives them from `AgentRunCtx` (+ `AgentRunAs.agentPrincipalId`); native + OpenCode runners pass `definitionHash` and capture level even when trace capture is off.

#### 3.2 Stamp integrity outcome and raw output key at run completion
- `runs.complete` / `runs.fail` accept `integrityOutcome` + `rawOutputKey`; native + OpenCode runners compute them from the output verdict.

#### 3.3 Replace the artifact.capture span with run columns
- Artifact collector writes `artifact_capture_failed_count` / `artifact_capture_failure_reason`; `GET /runs/[id]/artifacts` reads them; span helpers removed.

#### 3.4 Stamp promoted run columns from trace ingest
- `traceIngestionService` stamps `invoker_kind`, `correlation_id`, `definition_hash`, `capture_level` from the ingest manifest.

### Phase 4: Manifest slimming and readers

#### 4.1 Slim the run manifest and read run columns in the run detail API and manifest card
- Remove promoted fields from `runManifest.ts` / `runManifestView.ts` / ingest manifest; `RunManifestCard` + run detail `manifestUserNames` read run columns.

#### 4.2 Read promoted run columns in OTel export
- `mapAgentRunToOtlp`, `loadRunExportBundle`, `loadRunExportContent`, `exportJob` read entry point / channel / correlation / invoker / definition hash / capture level from the run row.

#### 4.3 Read promoted run columns in run compare
- `runCompare.ts`, compare route, `runCompareView.ts`.

#### 4.4 Authorize raw_output artifacts via run.rawOutputKey
- `api/runs/[id]/artifact/route.ts` compares `run.rawOutputKey === key`; run detail returns `rawOutputKey` from the run.

### Phase 5: List filtering

#### 5.1 Filter GET /runs by promoted columns and drop the review-id cap
- `runListQuerySchema` gains `entryPoint`, `correlationId`, `invokerUserId`, `integrityOutcome`; facets map to `integrity_outcome`; `reviewRequestedRuns.ts` and `REVIEW_REQUESTED_RUN_ID_LIMIT` removed.

### Phase 6: Docs

#### 6.1 Update agent orchestrator docs for the promoted columns
- `.ai/docs/agent-orchestrator/{data-model,trace-otel-and-integrity,identity-and-web-egress}.md`, module `AGENTS.md` lines that describe evidence-held flags, affected `apps/docs` pages.

## Risks

- `definition_hash` stores `sha256:<64 hex>` (71 chars) — the brief's `varchar(64)` cannot hold it; the column is sized `varchar(100)`.
- `needs-review` / `not-applicable` facets switch to the run's derived `integrity_outcome`; a run whose abstention coexists with a flagged rule now lists under the flagged outcome (consistent with its badge).
- `#12672` (open) touches the same facets; whichever merges second rebases.
- Large cross-cutting diff in a Pre-GA module; mitigated by per-step unit tests, gated integration specs updated alongside.

## External References

- None (`--skill-url` not passed).

## Source

- Brief: PR 4 (P1a) from the parent `om-auto-create-pr --loop` invocation (no `.ai/specs` file; design captured above).
