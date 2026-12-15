# Execution plan — ao-eval-set-snapshots

**Date:** 2026-12-15
**Slug:** ao-eval-set-snapshots
**Branch:** feat/ao-eval-set-snapshots
**Engine:** om-auto-create-pr-loop (`--loop` passed)
**Claim run id:** 73BCDDBE-4747-4334-BD72-7DC82ED5EC05
**Prerequisites verified on origin/main:** #12312 (`2d1c2810f09`) and #12517 (`cf7f7eb7128`) are merged.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Add AgentEvalSetSnapshot entity and clean suite-run columns | inline | done | f41fc6bc781 |
| 1 | 1.2 | Stacked migration and snapshot JSON for eval-set snapshots | inline | done | 7a5aeeaa083 |
| 1 | 1.3 | Encrypt snapshot manifest and suite-run mock summary | inline | done | 9d4cbfc94fc |
| 2 | 2.1 | Content-addressed snapshot store in manifest.ts | inline | done | 1060abfbb70 |
| 2 | 2.2 | Write snapshot id, manifest hash and call settings on suite start | inline | done | 9bafef655d2 |
| 2 | 2.3 | Persist tool, mock and model mode on dedicated columns during replay | inline | done | 7c969ae6cd6 |
| 2 | 2.4 | Stamp agent_version on completion and retire the read-time join | inline | done | aaa93ce5854 |
| 3 | 3.1 | Read eval-run list and detail APIs from columns | inline | done | 77365f19cb9 |
| 3 | 3.2 | Trend and compare read manifest hash and agent version from columns | inline | done | 50189078ff8 |
| 3 | 3.3 | Report, CLI and gate read run settings from columns | inline | done | 54ffe772062 |
| 4 | 4.1 | Update integration specs and docs for the new columns | inline | done | (this commit) |

## Goal

Stop overloading the encrypted `agent_eval_suite_runs.summary` JSONB with the frozen eval-set manifest (`__evalSet`) and run metadata (`__evalRun`): store frozen manifests once per content hash in a new `agent_eval_set_snapshots` table and promote run metadata (snapshot id, manifest hash, agent version, call settings, tool/mock/model mode) to first-class columns, so start, resolution, list and trend paths no longer scan or decrypt multi-MiB summaries.

## Scope

- `data/entities.ts`: new `AgentEvalSetSnapshot` (`agent_eval_set_snapshots`): `id`, `tenant_id`, `organization_id`, `agent_definition_id`, `version` (manifest hash), `label`, `source`, `case_count`, `assertion_count`, `manifest` (jsonb, encrypted), `created_at`; unique `(organization_id, agent_definition_id, version)`; scope index `(tenant_id, organization_id)`. Immutable (content-addressed) → no `updated_at`.
- `AgentEvalSuiteRun` new columns: `eval_set_snapshot_id` (uuid, indexed), `manifest_hash` (varchar(100), indexed `(organization_id, agent_definition_id, manifest_hash)`), `agent_version` (varchar(50)), `call_settings` (jsonb), `tool_summary` (jsonb), `mock_summary` (jsonb, encrypted — carries tool names, mock ids and unmatched-call keys), `model_mode` (varchar(20)), `updated_at` (timestamptz, `onUpdate`). Fix the stale "append-only" docstring.
- New stacked migration + `.snapshot-open-mercato.json` update + `buildEncryptionMapBackfillSql` for the two new encrypted fields; backfill `manifest_hash = eval_set_version` where `eval_set_version like 'sha256:%'` (snapshot-pinned runs, where the pin IS the manifest hash) and `updated_at = coalesce(finished_at, started_at, created_at)`.
- `encryption.ts` + `__tests__/encryption-map-entity-ids.test.ts`.
- `lib/eval/manifest.ts`: `upsertEvalSetSnapshot` (find by unique key → insert → on unique violation re-find), `resolveManifest` = one indexed lookup in the snapshot table (hash re-verified), `loadEvalSetSnapshotMeta` (plain columns only). Delete `EVAL_SET_SUMMARY_KEY`, `EvalSetPointer`, `readEvalSetPointer`, `buildEvalSetPointer`, `findEvalSetCarrier`, `scanSuiteRuns`, `bodyFromCandidates`, `CARRIER_SCAN_LIMIT`, `CARRIER_SCAN_PAGE_SIZE`, `stripEvalSetBody`, `mergeSuiteSummary`.
- `commands/evalRuns.ts`: start writes `evalSetSnapshotId`, `manifestHash`, `callSettings`; `summary` starts null. Complete writes `summary = { ...aggregate, __judgeDeltas }` (assertion/judge metrics only) and stamps `agentVersion`.
- `lib/eval/evalRunSettings.ts`, `lib/eval/toolMocks.ts`, `lib/eval/evalReplayService.ts`: column-based read/write; replay resolves the manifest by `evalSetSnapshotId`; the post-replay write touches only `tool_summary`/`mock_summary`/`model_mode` (no read-modify-write of `summary`). Keep the #12614 baseline exclusion (`errorCount: 0`, `passScore != null`).
- `lib/eval/regression/suiteAgentVersions.ts`: delete; `buildEvalTrend.ts`, `compareSuiteRuns.ts` read `manifestHash`/`agentVersion` columns and load suite runs without decrypting `summary` where they do not need it. API response shape `agentVersions: string[]` is kept (derived from the column).
- `api/eval-runs/route.ts`, `api/eval-runs/[id]/route.ts` (+ OpenAPI text), `components/evalRunTypes.ts`: list reads `manifest_hash` from the column (no `summary` decryption); detail exposes `eval_set` metadata, `manifest_hash`, `agent_version`, `call_settings`, `tool_summary`, `mock_summary`, `model_mode`, `updated_at` and a `summary` that is now only assertion metrics.
- `lib/eval/report/buildEvalReport.ts`, `cli.ts`, `lib/eval/evalGate.ts` docs: read run settings from columns; report contract (`reportSchema.ts`, renderers, golden files) unchanged.
- Unit tests for every changed behavior; integration specs that read `summary.__evalRun` / `__evalSet` updated; `.ai/docs/agent-orchestrator/data-model.md` and `agent-eval-ci.mdx` mentions updated.

## Non-goals

- `lib/eval/scorers.ts`, `lib/eval/registry/*`, `lib/eval/defaultAssertions.ts`, `lib/eval/judgeRubric.ts`, `scripts/deprecation-allowlist.json` (PR 6).
- `lib/trace/contentRetention.ts`, `lib/trace/otel/*`, `api/auto-approval/settings/*` (PR 5).
- `agent_runs` / `agent_guardrail_*` (PR 4); dead `Process*`/`AgentRun` columns (PR 7).
- No legacy `summary.__evalSet` / `__evalRun` read fallbacks, `@deprecated` shims or `upgrade-notes/unreleased/` fragments (Pre-GA, user decision in the brief; overrides the module AGENTS.md fragment line for this PR).
- No change to the eval report JSON/JUnit/Markdown contract or the trend/compare response shapes.
- No UI redesign.

## Risks

- **No backfill of frozen manifests.** `summary` is encrypted at the application layer, so a SQL migration cannot copy old `__evalSet` bodies into `agent_eval_set_snapshots`. Pins of `sha256:` snapshots frozen before this migration stop resolving (404 `eval_set_unresolved`) until an eval run re-freezes them; old runs show no snapshot metadata. Accepted under Pre-GA (brief: no carrier fallbacks).
- **Old detail responses** may still carry legacy `__evalSet`/`__evalRun` keys inside `summary` (now returned verbatim). Pre-GA dev/test data only.
- **Mixed-version suites.** A single `agent_version` column records the version of the suite's most recent agent run; a suite that spans a redeploy reports only that one. Previously the read-time join listed all versions.
- `manifest_hash` is `varchar(100)`, not the brief's `varchar(64)`: the stored hash is `sha256:` + 64 hex chars (71 chars) and must match `eval_set_version` (100).
- Concurrent first freeze of the same manifest: two inserts race on the unique key; the loser re-reads the winner's row.

## External References

None (`--skill-url` not passed).

## Implementation Plan

### Phase 1 — Schema

- **1.1 Add AgentEvalSetSnapshot entity and clean suite-run columns** — entity class + indexes, new suite-run properties, `OptionalProps`, docstring.
- **1.2 Stacked migration and snapshot JSON for eval-set snapshots** — `Migration20261215120000_agent_eval_set_snapshots.ts` (create table, unique + scope index, add columns + indexes, backfills, encryption-map backfill; `down` reverses DDL), `.snapshot-open-mercato.json`, schema test covering the new DDL.
- **1.3 Encrypt snapshot manifest and suite-run mock summary** — `encryption.ts` entries, encryption-map test.

### Phase 2 — Runtime

- **2.1 Content-addressed snapshot store in manifest.ts** — `upsertEvalSetSnapshot`, `resolveManifest` via the snapshot table, `loadEvalSetSnapshotMeta`; delete carrier helpers; unit tests (dedupe, race re-read, hash mismatch rejection, scope).
- **2.2 Write snapshot id, manifest hash and call settings on suite start** — `evalRuns.start` uses the snapshot store and new columns; `evalRuns.complete` writes metrics-only `summary`; tests.
- **2.3 Persist tool, mock and model mode on dedicated columns during replay** — `evalRunSettings.ts`/`toolMocks.ts` helpers drop summary carriers; `evalReplayService.ts` loads manifest by `evalSetSnapshotId`, reads `callSettings` column, writes `toolSummary`/`mockSummary`/`modelMode`; #12614 exclusion test kept green.
- **2.4 Stamp agent_version on completion and retire the read-time join** — complete command derives the version from the suite's agent runs once; delete `suiteAgentVersions.ts`; tests.

### Phase 3 — Read surfaces

- **3.1 Read eval-run list and detail APIs from columns** — list without `summary` decryption; detail fields; OpenAPI text; `evalRunTypes.ts`; route tests.
- **3.2 Trend and compare read manifest hash and agent version from columns** — `buildEvalTrend.ts`, `compareSuiteRuns.ts`, route docs; tests.
- **3.3 Report, CLI and gate read run settings from columns** — `buildEvalReport.ts`, `cli.ts`, `evalGate.ts`; report tests/golden unchanged.

### Phase 4 — Docs and integration specs

- **4.1 Update integration specs and docs for the new columns** — `__integration__` specs reading `summary.__evalRun`/`__evalSet`, `.ai/docs/agent-orchestrator/data-model.md`, `apps/docs/.../agent-eval-ci.mdx`.
