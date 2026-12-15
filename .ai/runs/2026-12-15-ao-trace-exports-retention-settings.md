# Execution plan — agent_orchestrator: trace export ledger, retention cursor table, audited auto-approval settings

## Goal

Move the last pieces of mutable operational state that `agent_orchestrator` keeps in core `module_configs` into
dedicated tables (trace content retention cursors, OTel export outcomes), and route the auto-approval settings write
through an audited, optimistic-locked command.

## Context

Under the retired zero-DDL policy (#12312 retired it; #12517 landed the previous stacked migration), three AO
surfaces abused `module_configs`:

1. `lib/trace/contentRetention.ts` keeps per-organization cursors under tenant-scoped keys
   `trace_content_retention_cursor:<organizationId>:<source>`.
2. `lib/trace/otel/exportHealth.ts` keeps one `otel_export_health` row per tenant, updated with a non-atomic
   read-modify-write (concurrent export jobs overwrite each other's `lastSuccessAt` / `lastErrorAt`), and there is no
   per-run delivery record.
3. `api/auto-approval/settings/route.ts` writes `module_configs` directly: no command, no audit log, no undo, no
   optimistic lock.

`agent_orchestrator` is Pre-GA: no fallback readers, no `@deprecated` shims, an upgrade note is still required.

## Scope

- New entities + one stacked migration + snapshot: `AgentTraceContentRetentionCursor`
  (`agent_trace_content_retention_cursors`) and `AgentTraceExport` (`agent_trace_exports`); privacy classification and
  RLS inventory for both tables.
- Retention: DB-backed cursor store with an atomic upsert; drop the module-config store, its config-name helpers, the
  unused `TRACE_CONTENT_RETENTION_WINDOW_DAYS` and its `scripts/deprecation-allowlist.json` entry. The migration copies
  existing well-formed cursors into the new table and deletes the old `module_configs` rows.
- OTel: every recorded export outcome inserts one `agent_trace_exports` row (fail-open); health is derived with
  indexed `ORDER BY created_at DESC LIMIT 1` reads per status, scoped to tenant + organization. Drop the
  `otel_export_health` key (migration deletes old rows) and the unused `OTEL_EXPORT_CONTENT_ERRORS.unavailable`.
- Auto-approval: `agent_orchestrator.autoApprovalPolicy.update` undoable command (zod, tenant check, ACL on replay,
  `enforceCommandOptimisticLock`), GET returns `updatedAt`, PUT dispatches through the command bus, the page sends the
  lock header and surfaces 409 through `surfaceRecordConflict`.

## Decisions

- `agent_trace_exports.agent_run_id` is **nullable**: the settings "Send test span" outcome is recorded with a null run
  id, so a connection test keeps counting as export health exactly as today.
- `destination_id` stores the settings destination kind (`deployment` / `integration`) — never an endpoint URL or
  header.
- Status values written are `ok` and `error`. The brief's `skipped` is not produced by any current path (a run the gate
  filters out was never recorded), so it is not added as a dead enum value.
- Health becomes **organization-scoped** (the organization the settings request resolves to), matching the ledger's
  scope and the per-organization integration destination. No organization → empty health, never a cross-organization
  read.
- The ledger records the same outcomes the old health record did (terminal success / give-up / rejected / destination
  unavailable / unexpected failure). `attempts` = the job's attempt number + 1.
- `web-search/settings` is **not** moved to the command bus: it already enforces optimistic locking (#11785), and the
  command's audit snapshots (`snapshotBefore` / `snapshotAfter`) would copy adapter credentials (ciphertext) into the
  action log, plus the route's partial-merge, secret unmasking and health-cache invalidation would all move with it.
  That is a separate design decision, not a bounded wiring change.

## Non-goals

- `lib/eval/*`, `AgentEvalSuiteRun`, `AgentEvalSetSnapshot` (PR 3 / PR 6).
- `lib/trace/runManifest*.ts`, `lib/trace/genAiAttributes.ts`, `api/runs/[id]/compare/route.ts`, `agent_runs` /
  `agent_guardrail_*` columns (PR 4 / PR 6 / PR 7).
- The other entries in `scripts/deprecation-allowlist.json`.
- Retention / export-ledger pruning of `agent_trace_exports` rows (follow-up if volume matters).

## Implementation Plan

### Phase 1: Schema

- 1.1 Entities, stacked migration (DDL + cursor data copy + old-row cleanup), snapshot, privacy + RLS inventory.

### Phase 2: Retention cursors

- 2.1 DB cursor store in `contentRetention.ts`, remove module-config store and deprecated constant, allowlist entry,
  tests.

### Phase 3: OTel export ledger

- 3.1 `exportHealth.ts` ledger recording + health queries; `exportJob.ts`, test and settings routes; drop unused
  `OTEL_EXPORT_CONTENT_ERRORS.unavailable`; tests.

### Phase 4: Auto-approval command

- 4.1 Command, `updatedAt` on read, route dispatch, i18n audit label, tests.
- 4.2 Settings page sends the optimistic lock header and surfaces 409 conflicts; page test.

### Phase 5: Docs

- 5.1 AO AGENTS/docs + OTel spec notes for the new tables and the command.

## Risks

- Migration data copy from `module_configs` must not fail on malformed rows — guarded with regex/jsonb checks.
- Organization-scoped health shows a different (narrower) view to admins of multi-organization tenants.
- Parallel PR 3 touches `data/entities.ts` and the snapshot — rebase cleanly if it lands first.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

PR: #12657

### Phase 1: Schema

- [x] 1.1 Entities, stacked migration, snapshot, privacy + RLS inventory — 5a6b98985bf

### Phase 2: Retention cursors

- [x] 2.1 DB-backed retention cursor store — 602ed4b3bbb

### Phase 3: OTel export ledger

- [x] 3.1 Export ledger recording and health queries — b36fceec036

### Phase 4: Auto-approval command

- [x] 4.1 Audited auto-approval command and route — 361c46aa285
- [x] 4.2 Auto-approval page optimistic locking — bb335e33161

### Phase 5: Docs

- [x] 5.1 Module docs for the new tables and command — 84fa94005da

### Review follow-ups

- [x] Review fixes: first-save lock (28e46301471), migration skips uncastable cursors and roadmap marked delivered (a8119b0f793), workspace lock guard recognises the upsert header (b9153b3f50d). Atomic lock write and version-checked undo for the three settings commands filed as #12667.
