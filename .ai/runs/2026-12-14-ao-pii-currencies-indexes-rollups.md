# Execution Plan: Fix `agent_orchestrator` PII Encryption, Currencies, Rollups, Milestones, and DB Indexes

- **Slug:** `ao-pii-currencies-indexes-rollups`
- **Branch:** `fix/ao-pii-currencies-indexes-rollups`
- **Base branch:** `main`
- **Status:** complete

## Goal

Close PII encryption gaps, eliminate currency data corruption and money column type mismatches, fix broken demo cleanup over encrypted inputs, eliminate OOM/unbounded scans and mixed-currency sums in metric rollups, fix JSONB read-modify-write races in milestone recording, and harden unique constraints and indexes in `packages/enterprise/src/modules/agent_orchestrator/`.

## Scope

1. **PII encryption (`encryption.ts` + reader audit):**
   - Encrypt `agent_correction` (`proposed_value`, `corrected_value`, `reason`), `agent_run_session` (`outcome`), `agent_run` (`error_message`), and `agent_tool_call` (`error_message`).
   - Audit readers/writers and ensure `DbAgentRunSessionStore.readOutcome` decrypts and parses decrypted JSONB values cleanly.
2. **Currency separation & money column typing:**
   - Superseded for `process_instances`: the split into `subject_currency` / `cost_currency` and the mixed-currency null total were dropped in favour of the model #12280 landed on `main` (`currency` + `cost_*` money columns). Only the eval case run changes remain from this item.
   - Replace `ProcessInstance.currency` with explicit `subject_currency` (`subjectCurrency`) and `cost_currency` (`costCurrency`) across entities, `processProjection.ts`, `api/executions/route.ts`, `components/processTypes.ts`, process UI pages, and tests.
   - Change `AgentEvalCaseRun.cost_minor` from `integer` to `bigint` (`BigIntType('number')`), add nullable `currency` (`varchar(3)`), populate it from `AgentRun.currency` in `evalReplayService.ts`, and expose it in eval-run API/UI.
3. **Demo cleanup over encrypted `agent_runs.input` (`cli.ts`):**
   - Stamp demo-seeded `AgentRun` rows with plaintext `external_run_id` (`demo:<id>`) and update `seed-demo --clean` to delete demo runs and dependent rows via `external_run_id` instead of querying encrypted JSONB.
4. **Metric rollups schema & SQL aggregation (`AgentMetricRollup`, `metricRollupService.ts`, `api/metrics/`):**
   - Add `window_key` (`varchar(16)`) and `updated_at` (`timestamptz`), replace non-unique lookup index with unique `(organization_id, agent_id, window_key, window_start)` and add `(organization_id, computed_at)` index.
   - Replace unbounded `em.find(AgentRun, ...)` scans with SQL `SELECT DISTINCT agent_id`, SQL-level aggregates (`COUNT`, `AVG`, `percentile_cont(0.95)`, SQL JOINs for overrides and proposals), per-currency cost aggregation (`costMinorByCurrency` + unambiguous `costMinorTotal` / `currency`), `window_key` lookup in `readFreshRollupsByAgent`, and `ON CONFLICT` upsert.
5. **Atomic milestone recording (`processProjection.ts`):**
   - Replace JS read-modify-write in `recordMilestoneReached` with an atomic conditional Postgres JSONB `UPDATE` and prevent `recomputeProcessInstance` from clobbering `milestones_reached`.
6. **Unique constraints & indexes (one stacked migration + `.snapshot-open-mercato.json`):**
   - Fix 4 unique constraints (`agent_runs_runtime_external_uq`, `agent_eval_assertions_key_uq`, `agent_run_artifacts_run_sha_uq`, `process_instances_idempotency_uq`) to be partial/properly scoped.
   - Add missing high-impact indexes on `agent_proposals`, `agent_runs`, `agent_spans`, `agent_context_bundles`, `agent_eval_cases`, `agent_eval_suite_runs`, `agent_eval_case_runs`, `process_instances`, and `agent_run_sessions`; drop cross-org `agent_runs_agent_def_idx` and duplicate `agent_run_sessions_token_idx`.

## Non-Goals

- No new tables for PRs 3/5 (`agent_eval_set_snapshots`, `agent_trace_exports`, `agent_trace_content_retention_cursors`).
- No column promotion from PR 4 (`run.manifest`, `artifact.capture`, `agent_guardrail_checks`).
- No BC shim removal from PR 6 or dead column removal from PR 7.
- No Pre-GA deprecated aliases, dual-reads, or `upgrade-notes/unreleased/` fragments.
- Never run `yarn db:migrate` locally.

## Implementation Plan

### Phase 1: Schema, Entities, and Stacked Migration
- Update `data/entities.ts` and `.ai/docs/agent-orchestrator/data-model.md`.
- Add one clean stacked migration and synchronize `migrations/.snapshot-open-mercato.json`, plus schema and bigint-hydration tests.

### Phase 2: Close PII Encryption Gaps
- Update `encryption.ts`, `lib/runtime/agentRunSessionStore.ts`, `lib/trace/traceIngestionService.ts` (`deletedAt: null` on externalRunId lookup), and encryption tests.

### Phase 3: Fix Currency Corruption & Eval Case Run Cost
- Separate `subjectCurrency` and `costCurrency` on `ProcessInstance`, projection, API, UI, and tests; add `deletedAt: null` to `commands/processes.ts` idempotency lookup.
- Wire `AgentEvalCaseRun` `bigint` `costMinor` and `currency` through `evalReplayService.ts`, `api/eval-runs/[id]/route.ts`, `components/evalRunTypes.ts`, UI, and tests.

### Phase 4: Atomic Milestone Recording & Encrypted-Safe Demo Cleanup
- Make `recordMilestoneReached` atomic via conditional Postgres JSONB `UPDATE` and protect `milestones_reached` during `recomputeProcessInstance`, with concurrency/idempotency unit tests.
- Stamp demo runs with `externalRunId` (`demo:<id>`) and rewrite `seed-demo --clean` to delete by `external_run_id`, with unit tests.

### Phase 5: SQL-Aggregated Metric Rollups & Per-Currency Totals
- Rewrite `metricRollupService.ts` (`writeRollupsForOrg`, `computeAgentMetrics`, `readFreshRollupsByAgent`), update `data/validators.ts` and metrics API routes, and update/expand unit tests.

### Phase 6: Verification, Validation Gate & Review
- Run targeted `@open-mercato/enterprise` tests, full `validation.commands` gate, and `om-auto-review-pr --autofix`.

## Risks

- Existing unit tests use in-memory fake `EntityManager` mocks without `getConnection().execute(...)`; updating `metricRollupService.ts` and `recordMilestoneReached` to use raw SQL requires updating those test harnesses cleanly while keeping them faithful to real Postgres semantics.
- Existing Pre-GA databases may hold `agent_metric_rollups` rows without `window_key`/`updated_at` or with duplicates; the stacked migration must safely backfill and deduplicate before applying `NOT NULL` and the new unique constraint.

## Progress

PR: #12517

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Schema, Entities, and Stacked Migration

- [x] 1.1 Update entities and data-model documentation — b142b99b032
- [x] 1.2 Add stacked migration, update snapshot, and add schema/hydration tests — fc1f5be4b3b

### Phase 2: Close PII Encryption Gaps

- [x] 2.1 Add encryption map fields, update readers for decryption, and add tests — 25c539e0687

### Phase 3: Fix Currency Corruption & Eval Case Run Cost

- [x] 3.1 Separate ProcessInstance subjectCurrency and costCurrency across API, projection, UI, and tests — 58c44fc61c4
- [x] 3.2 Update AgentEvalCaseRun bigint costMinor and currency across replay, API, UI, and tests — 01d5efc1f1d

### Phase 4: Atomic Milestone Recording & Encrypted-Safe Demo Cleanup

- [x] 4.1 Make recordMilestoneReached atomic and guard recomputeProcessInstance with concurrency tests — 6924af66b68
- [x] 4.2 Stamp demo runs with plaintext externalRunId and fix seed-demo --clean with unit tests — 4d493947196

### Phase 5: SQL-Aggregated Metric Rollups & Per-Currency Totals

- [x] 5.1 Rewrite metricRollupService to SQL aggregation, per-currency totals, window_key reads, and ON CONFLICT upsert — 37999f8c96f
- [x] 5.2 Update metrics API routes, validators, and rollup/metrics unit tests — 6a930fb1e4e

### Phase 6: Verification, Validation Gate & Review

- [x] 6.1 Run targeted tests, full validation gate, and om-auto-review-pr --autofix — 0dc42a6184e
- [x] Post-review fix: normalize processProjection currency case/untagged mixing and add tenant_id guard to rollup upsert — 0dc42a6184e
