# Execution plan — agent_orchestrator: drop dead columns, entity hygiene (P2b, PR 7)

## Goal

Remove six verified-dead `agent_orchestrator` fields, fix the stuck "Gated" trace badge, and finish the
entity hygiene items of the P0–P2 cleanup series in one stacked migration.

## Prerequisite check

Verified on `origin/main` (60340bed37b): PR 1–6 merged, including
`Migration20261215200000_agent_promoted_run_guardrail_columns.ts` (#12697).

## Scope

Module: `packages/enterprise/src/modules/agent_orchestrator` (Pre-GA, no deprecation bridges).
[Upgrade and rollback instructions](../../upgrade-notes/unreleased/2026-12-16-agent-orchestrator-entity-hygiene.md).

A. Dead fields
1. `process_definitions.ui_metadata`, `process_definitions.outcome_schema` — column, validator, CRUD route, docs.
2. `process_instances.assignee_user_id`, `process_instances.team_id` — column, executions route + OpenAPI, UI types/fallbacks.
3. `agent_runs.context_routing` — column, `traceIngestSchema.contextRouting`, ingest service, UI types, test stubs.
4. `agent_runs.human_confirmed_at` — column, runs route field/schema, UI types. Fix trace "Gated" badge: derive from pending proposals.
5. `runFilterFacet` `'overridden'` — remove the no-op enum value and stale comment.

B. Hygiene and bug fixes
1. `process_definitions.workflow_mode` (`single_agent | workflow`, default `workflow`, backfilled) replaces the
   `workflowId === 'process_' + id` string match; the create path pre-generates the id so the `workflowId: ''` placeholder write disappears.
2. `process_instances.docs_requested` / `question_open` booleans replace the `subject_facets` flag reads in the projection.
3. `process_instances.triggered_by_kind` / `triggered_by_ref` + composite index; event-trigger debounce becomes one indexed
   `exists` probe instead of a 20-row JS scan.
4. `agent_eval_cases`: `source_type` gains `manual`, `source_id` nullable, new `external_key` + partial index;
   hand-authored cases stop fabricating a `golden_run` UUID; `input_key` computed on POST and PUT; file import matches by `external_key`.
5. `agent_proposals.disposition_by` split into `disposition_by_user_id` (uuid) + `disposition_rule` (varchar 64), backfilled.
6. `agent_run_sessions.expires_at` + partial index; TTL set on open, expiry enforced on lookup, expired rows swept on open.
7. `updated_at` on `agent_eval_case_runs` and `agent_run_artifacts`; fix their "append-only" docstrings; refresh
   the stale "Phase 4 future seam" JSDoc on `AgentDelegationGrant.{issuer,subject,audience}`.
8. `.ai/docs/agent-orchestrator/data-model.md` (and other doc mentions) reflect the final schema.

KEEP (verified used): `agent_proposals.guard_results`, `agent_delegation_grants.{issuer,subject,audience}`,
`agent_eval_suite_runs.release_id`, `process_definitions.created_by`, `agent_runs.flagged_by`,
`agent_eval_assertions.version`, `agent_run_artifacts.source`.

## Non-goals

- Splitting monolith files (`entities.ts`, `validators.ts`, `cli.ts`, caseload page) — P3.
- OpenCode runtime removal — P3.
- `agent_llm_calls` — dropped.
- Re-baselining older migrations.

## Implementation Plan

One migration file, `Migration20261216120000_agent_orchestrator_entity_hygiene.ts`, grows step by step; the
snapshot is updated alongside. Each step changes the entity, its writers/readers, and tests together.

### Phase 1: Drop dead fields

- 1.1 Drop `process_definitions.ui_metadata` / `outcome_schema` (entity, validators, route, migration, snapshot).
- 1.2 Drop `process_instances.assignee_user_id` / `team_id` (entity, executions route, UI types/page).
- 1.3 Drop `agent_runs.context_routing` / `human_confirmed_at`; derive the trace "Gated" badge from pending proposals.
- 1.4 Remove the `'overridden'` run filter facet.

### Phase 2: Entity hygiene and bug fixes

- 2.1 `ProcessDefinition.workflowMode` column; route + definition page read it.
- 2.2 `ProcessInstance.docsRequested` / `questionOpen` columns read by the projection.
- 2.3 `ProcessInstance.triggeredByKind` / `triggeredByRef` + indexed SQL debounce.
- 2.4 `AgentEvalCase` manual source, nullable `sourceId`, `externalKey`, `inputKey` on POST/PUT.
- 2.5 `AgentProposal` disposition split into `dispositionByUserId` + `dispositionRule`.
- 2.6 `AgentRunSession.expiresAt` TTL, lookup enforcement, opportunistic sweep.
- 2.7 `updated_at` on `AgentEvalCaseRun` / `AgentRunArtifact`; docstring and JSDoc cleanup.

### Phase 3: Docs and verification

- 3.1 Sync `data-model.md` and other doc mentions; zero-reference guard test for dropped fields.
- 3.2 Full validation gate.

## Risks

- Event payload `agent_orchestrator.proposal.disposed` changes shape (`dispositionBy` → `dispositionByUserId` + `dispositionRule`); Pre-GA, in-module consumers updated.
- Non-UUID, non-rule legacy `disposition_by` values (demo seed `demo.operator`) backfill to both-null.
- Legacy file-imported eval cases have no recoverable `external_key`; import keeps matching them by their deterministic `source_id` and migrates them on the next write.
- Snapshot is hand-maintained; verified by an offline `yarn db:generate` run that reports `agent_orchestrator: no changes` (unrelated modules' output discarded) and by the snapshot assertions in `entity-hygiene-dropped-fields.test.ts`.
- `process_instances.triggered_by_ref` is `varchar(255)` rather than 200: an event-pattern ref can be 255 characters long.
- `agent_run_sessions` TTL defaults to 120 minutes, the per-run session token lifetime.
- Rolling the migration back gives file-imported eval cases a random `source_id` and drops `external_key`; the pre-migration import code would then re-create those cases. `down()` is a schema rollback, not a lossless one.
- `updated_at` on `agent_eval_case_runs` / `agent_run_artifacts` keeps a `now()` database default so raw-SQL writers (integration fixtures) keep working.

## Progress

PR: #12741

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Drop dead fields

- [x] 1.1 Drop process_definitions ui_metadata and outcome_schema — 5f49a75dfd5
- [x] 1.2 Drop process_instances assignee_user_id and team_id — 8dfdc337ddc
- [x] 1.3 Drop agent_runs context_routing and human_confirmed_at, fix Gated badge — 92add6e919b
- [x] 1.4 Remove the overridden run filter facet — c38e7a006b8

### Phase 2: Entity hygiene and bug fixes

- [x] 2.1 ProcessDefinition workflow_mode column — 077e5f71c66
- [x] 2.2 ProcessInstance docs_requested and question_open columns — 2d22a68aef7
- [x] 2.3 ProcessInstance triggered_by columns and indexed debounce — 16279f24d8a
- [x] 2.4 AgentEvalCase manual source, external_key, input_key on POST and PUT — 7a9e02757f3
- [x] 2.5 AgentProposal disposition_by split — 748a2195dd5
- [x] 2.6 AgentRunSession expires_at TTL — c3f3a2dc038
- [x] 2.7 updated_at on eval case runs and run artifacts, JSDoc cleanup — 132e7a03416

### Phase 3: Docs and verification

- [x] 3.1 Sync data-model docs and add zero-reference guard — ca42996350a
- [x] 3.2 Full validation gate — b49f83640ce
