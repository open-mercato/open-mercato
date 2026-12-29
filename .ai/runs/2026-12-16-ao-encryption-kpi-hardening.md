# Execution plan — AO encryption gaps in process KPIs + small hardening

Source doc: post-cleanup audit of Agent Orchestrator (findings E1, E2, E8, S7, span lengths), PR B of four disjoint PRs.

## Goal

Stop showing ciphertext in process KPI insights, encrypt free-form subject data on process instances, and close three small robustness gaps in `packages/enterprise/src/modules/agent_orchestrator`.

## Scope

- E1 `lib/processes/kpis/snapshotService.ts` `loadCorrectionReasons`: replace the SQL `group by left(trim(reason),140)` over the encrypted `agent_corrections.reason` with a scoped, bounded read (the most recent `CORRECTION_REASON_SAMPLE_CAP` = 500 corrections in the window) through `findWithDecryption`, then trim/truncate/group/sort the top 5 in JS.
- E2 `encryption.ts`: add `subject_facets` to `agent_orchestrator:process_instance`; new backfill migration via `buildEncryptionMapBackfillSql`; `snapshotService.ts` case-facts raw query decrypts `subject_facets` (and the already-encrypted `subject_title`) per row through `decryptEntityPayload`. The projection (ORM `onLoad`) and the executions list (query engine) already decrypt; the list also needs the JSON text parsed (see below).
- E8 `commands/runs.ts`: `runs.complete` / `runs.fail` load the run scoped to `ctx.auth.tenantId` + `ctx.selectedOrganizationId` (same rule as `runs.cancel`).
- S7 `lib/trace/correctionService.ts`: correction insert + `draftEvalCase` + link flush run in one `em.transactional`.
- Span lengths `data/validators.ts`: `traceSpanIngestSchema.externalSpanId` / `name` get `.max(200)` (columns are `varchar(200)`).
- Upgrade note fragment under `upgrade-notes/unreleased/`.
- Outside the brief's file list (minimal, required by E2): `api/executions/route.ts` `transformItem` parses the decrypted facets JSON text via the new `lib/processes/subjectFacets.ts` helper, because query engines return decrypted jsonb as text.

## Non-goals

Span attribute content filtering (E3), retention (R1), settings routes (PR C), write races (PR A), indexes/docs (PR D). No new re-encryption tool: existing plaintext rows are sealed by `mercato entities rotate-encryption-key` (encrypt mode, no old key) or the next write that changes the facets.

## Implementation Plan

### Phase 1: Encryption gaps (E1, E2)

- 1.1 Decrypted, bounded correction reasons (E1) + unit test
- 1.2 Encrypt `process_instances.subject_facets` + backfill migration + decrypting KPI case-facts read (E2) + unit tests

### Phase 2: Hardening (E8, S7, span lengths)

- 2.1 Scope `runs.complete` / `runs.fail` by tenant/org (E8) + unit test
- 2.2 Correction + eval-case draft in one transaction (S7) + unit test
- 2.3 Span `name` / `externalSpanId` max 200 (422 instead of DB 500) + unit test

### Phase 3: Notes

- 3.1 Upgrade note fragment

## Risks

- KPI case-facts read now decrypts per row (≤ 5000 rows per definition/window); DEK and policy are cached per request, same pattern as dashboards label decryption.
- `runs.complete` / `runs.fail` now throw when the command context has no tenant/org. Every runtime caller builds the context with `buildCommandContext`, which always sets both.

## Progress

PR: #12799

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Encryption gaps (E1, E2)

- [x] 1.1 Decrypted, bounded correction reasons (E1) + unit test — e2a5e5e001c
- [x] 1.2 Encrypt `process_instances.subject_facets` + backfill migration + decrypting KPI case-facts read (E2) + unit tests — e2a5e5e001c, 2295fd24057

### Phase 2: Hardening (E8, S7, span lengths)

- [x] 2.1 Scope `runs.complete` / `runs.fail` by tenant/org (E8) + unit test — ef14afae9ff
- [x] 2.2 Correction + eval-case draft in one transaction (S7) + unit test — 31dec650edf
- [x] 2.3 Span `name` / `externalSpanId` max 200 (422 instead of DB 500) + unit test — 1ec16e468d2

### Phase 3: Notes

- [x] 3.1 Upgrade note fragment — 2295fd24057
