# Reports: Execution Tiers, Live Preview & Materialised Results

> **Status:** Implemented (2026-12-07). Phases 1-4 on PR #1. QA pass 2026-12-07: TC-REPORTS-001..022 pass on an ephemeral app (Postgres, queue workers); bugs found in the pass were fixed on PR #1 with unit tests, including async run, cancel and materialisation. Phase 4 benchmark run on 2026-12-07 (As-built note 17): materialised read and keyset paging are within budget; 20 concurrent dashboard opens meet the first-tile budget from cache, and miss it by 0.3 s when all 20 viewers bypass the cache at once. Spec 3 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on `2026-12-02-reports-sql-aggregation-engine.md`. Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.
> **Decisions applied:** D4 (no read replica yet), D7 (materialised results in scope now).

## TLDR

- Every report execution runs in a **tier** with a time budget: `interactive` (preview, embeds, tile first paint, 3 s), `run` (Run button, refresh, 15 s), `async` (background, 10 min). Over budget never means a hang: interactive degrades to a sample or a "too heavy" state, run escalates to async.
- A **cost guard** (`EXPLAIN` estimate) decides before a statement starts; **per-tenant and per-user concurrency limits** protect the primary DB; **cancellation** goes from the browser to `pg_cancel_backend`.
- **Live preview** like Salesforce: auto-preview toggle, manual refresh, display-only edits re-render without a query, sample mode on heavy data.
- **Flat lists** use keyset paging; totals above the count cap show "10 000+" with "Count all".
- **Result cache** shared by users with the same data visibility, invalidated by data changes.
- **Materialised results (D7):** reports and dashboard tiles can be marked "materialised"; a worker precomputes them on a refresh policy and reads serve from the stored result in milliseconds with an "as of" stamp.

## Overview

Spec 2 makes a single aggregate fast. This spec decides when and how statements run, so that many users, heavy reports and 1M-row datasets do not hang the UI or the database.

## Problem Statement

- PR #1 preview runs a full scan 500 ms after every edit and cannot be cancelled (no `AbortController`, `req.signal` unused).
- The row-count probe is capped at 10 000 and never triggers async.
- Async runs have no `ProgressJob`, no cancel, no deduplication; results are stored as one jsonb value.
- Flat lists use `OFFSET`; totals are floors shown as exact.
- The result cache is per user, 5 min TTL, never invalidated by data changes, and `meta.cached` is never shown.
- Heavy dashboards recompute every tile for every viewer.

## Proposed Solution

### 1. Tiers

| Tier | Used by | `statement_timeout` | Over budget |
|---|---|---|---|
| `interactive` | builder preview, record embeds, dashboard tile first paint | `OM_REPORTS_INTERACTIVE_TIMEOUT_MS` = 3000 | preview: sample mode, then `too_heavy`; embeds/tiles: `too_heavy` state with "Run in background" |
| `run` | Run button, dashboard refresh, drill-down | `OM_REPORTS_RUN_TIMEOUT_MS` = 15000 | escalate to `async` (202 + `executionId` + `progressJobId`) |
| `async` | exports, schedules, PDF, materialisation refresh, escalated runs | `OM_REPORTS_ASYNC_TIMEOUT_MS` = 600000 | job fails with a reason and a hint (narrow the date range, add a filter) |

The tier is chosen by the route, never by the definition.

### 2. Cost guard

Before `interactive` and `run`, call `runAggregate({ ..., explainOnly: true })` (or the flat-list equivalent). Escalate pre-emptively when:
- planner rows to scan > `OM_REPORTS_INTERACTIVE_MAX_SCAN` (2 000 000) for `interactive`, or > `OM_REPORTS_RUN_MAX_SCAN` (20 000 000) for `run`; or
- the plan has a sequential scan over a table estimated above `OM_REPORTS_SEQSCAN_WARN_ROWS` (5 000 000) for `interactive`, or above `OM_REPORTS_RUN_MAX_SCAN` for `run` (As-built 16).

The estimate replaces the `pageSize: 1` probe. `statement_timeout` remains the hard stop when statistics are stale.

### 3. Concurrency and cancellation

- In-process semaphores: per tenant `OM_REPORTS_TENANT_CONCURRENCY` (4) for `interactive` + `run`; per user 2 for `interactive`. Excess requests wait up to 2 s, then return `429 reports_busy` with `Retry-After`.
- A new preview from the same builder session (`X-Report-Session` header) aborts the previous one server-side.
- Client: every `apiCall` from builder, dashboards and embeds passes an `AbortController.signal`; unmount and new requests abort old ones.
- Server: routes pass `req.signal` to the executor; the SQL builder cancels with `pg_cancel_backend`.
- Async: `POST /api/reports/executions/:id/cancel` sets the `ProgressJob` to cancelling; the worker checks between steps and aborts the running statement; terminal status `cancelled`.

### 4. Live preview

- **Auto-preview toggle** (default on, remembered per user) and a **Refresh** button.
- Only query-shaping changes (dataset, fields, filters, groupings, measures, parameters, limit, joins) re-run. Display-only changes (column formats, chart type, colours, aliases, conditional formats, column order) re-render from the cached rows on the client. The builder computes a `queryShapeHash` to decide.
- Preview always runs in `interactive`. If the cost guard or the timeout trips, it re-runs as **sample mode** (`sampleRows = OM_REPORTS_PREVIEW_SAMPLE_ROWS`, 50 000) and labels the result "Preview based on a sample of 50 000 records". If the sample also times out, it shows `too_heavy` with "Run in background".
- Flat-list preview reads one keyset page of 20 rows.
- Response `meta`: `mode: 'full' | 'sample'`, `durationMs`, `asOf`, `cached`, `estimateRows`.

### 5. Flat lists

- Keyset paging: cursor = base64url of `(sortValues..., id)`; `id` is always the final tiebreaker sort, which also fixes unstable paging without a declared sort. Page size ≤ 100.
- Total: exact below `OM_LIST_COUNT_CAP`, else "10 000+" with **Count all** (runs `COUNT(*)` in the `run` tier).
- Result table moves to `DataTable` with server paging (replaces the plain `<table>` in `ResultView.tsx`).

### 6. Async runs

- `POST /run` with escalation creates a `ProgressJob` and a `reports_executions` row (`tier = 'async'`), enqueues `reports-async-execute`, returns `202 { executionId, progressJobId }`.
- Deduplication: an identical pending/running execution (same report, `paramsHash`, visibility fingerprint, requester) is reused.
- Results: aggregates (≤ 10 000 groups) stored inline in `result_json`; flat lists stored as a compressed NDJSON attachment (`result_attachment_id`), paged through `GET /api/reports/executions/:id/result?cursor=`.
- UI: `ProgressTopBar`; when done, the report page opens the result; notification `reports.execution_ready` links there.

### 7. Result cache

- Key: `(tenantId, organizationId, definitionHash, paramsHash, visibilityFingerprint, mode)`.
- `visibilityFingerprint` = hash of the sorted features relevant to the dataset (dataset + field ACL features) plus `userId` only when the dataset declares `rowScope: 'user'` (its row visibility depends on the user through `*.querying`). Default `rowScope: 'organization'`. Datasets with any `*.querying` subscriber for the entity must declare `rowScope` explicitly (validated at generate time).
- TTL default 5 min, per-report override 1 min to 24 h.
- Invalidation: dataset tag per tenant/org, invalidated by `<entity>.created|updated|deleted` events of the dataset's primary and joined entities, debounced 30 s per tenant.
- `meta.cached` and `meta.asOf` shown everywhere ("As of 10:42 · Refresh").

### 8. Materialised results (D7)

Salesforce answers heavy dashboards with precomputed component data; this is the equivalent.

- A report (or a dashboard tile) can be marked **materialised** by an author with `reports.materialize`. Settings: refresh policy `interval` (15 min to 24 h) or `on_change` (debounced data-change events, minimum 5 min between refreshes), and the parameter sets to precompute (default parameters only, or listed combinations, max 20).
- The `reports-materialize-refresh` worker runs each due materialisation in the `async` tier and stores the result in `reports_materializations`, one row per `(reportId, paramsHash, visibilityFingerprint)`.
- **Identity.** A materialisation is computed for a visibility fingerprint. Viewers whose fingerprint matches read it; others fall back to a live run (with a hint for the author: "materialised for Sales Rep visibility only"). Dashboards running as a specified user (D6, spec 5) materialise once for that user.
- Reads: `run` and `interactive` check the materialisation first; a hit returns in one indexed read with `meta.materialized = true` and `asOf`. A stale materialisation (older than 2x its interval) is still served, flagged `stale`, and a refresh is enqueued.
- Limits: `OM_REPORTS_MATERIALIZE_MAX_PER_TENANT` (100 materialisations), result size ≤ 10 000 groups or 5 MB.
- Invalidation on definition change: the materialisation is dropped and rebuilt.

## Data Models

### ReportExecution (`reports_executions`), changed
- `tier` text, `progress_job_id` uuid null, `result_attachment_id` uuid null, `cancel_requested_at` timestamptz null, `as_of` timestamptz, `visibility_fingerprint` text.
- Index `(tenant_id, organization_id, requested_by_user_id, created_at desc)` and `(tenant_id, organization_id, report_id, params_hash, status)` for dedupe.

### ReportMaterialization (`reports_materializations`), new
- `id` uuid, `tenant_id`, `organization_id`, `report_id` uuid, `dashboard_tile_id` text null, `params_hash` text, `params_json` jsonb, `visibility_fingerprint` text, `run_as_user_id` uuid null, `refresh_policy` text (`interval` | `on_change`), `interval_minutes` int null, `status` text (`fresh` | `stale` | `refreshing` | `failed`), `result_json` jsonb (encrypted, same map as executions), `row_count` int, `as_of` timestamptz, `next_refresh_at` timestamptz, `last_error` text null, `created_at`, `updated_at`, `deleted_at`.
- Unique `(tenant_id, organization_id, report_id, params_hash, visibility_fingerprint, coalesce(run_as_user_id))`; index `(next_refresh_at) where deleted_at is null`.

### Report (`reports_reports`), changed
- `materialization_json` jsonb null (policy, intervals, parameter sets), `cache_ttl_seconds` int null.

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/preview` | `X-Report-Session` header; response `status: 'ok' | 'too_heavy'`, `meta.mode`, `meta.asOf`, `meta.cached`; honours `req.signal`; `429 reports_busy` |
| `POST /api/reports/reports/:id/run` | body `{ params, cursor?, pageSize? }`; 200 or 202 `{ executionId, progressJobId }`; `meta.materialized`, `meta.stale` |
| `POST /api/reports/reports/:id/count` | new: exact count for flat lists (`run` tier) |
| `GET /api/reports/executions/:id` | status only (never decrypts results) |
| `POST /api/reports/executions/:id/cancel` | new; requester or `reports.admin` |
| `GET /api/reports/executions/:id/result` | new; paged results |
| `PUT /api/reports/reports/:id/materialization` | new; `reports.materialize`; policy + parameter sets |
| `POST /api/reports/reports/:id/materialization/refresh` | new; enqueue a refresh |

All with `openApi`, `requireFeatures` and AI/MCP tools (`reports.run_report`, `reports.get_execution`, `reports.cancel_execution`).

## ACL

- New feature `reports.materialize` (granted to `reports.admin` role defaults).

## UI/UX

- Builder header: Auto-preview switch, Refresh button, mode badge (Full / Sample), "As of" + cached indicator.
- Too-heavy state: `Alert` with estimate ("~3.2M records") and "Run in background".
- Report settings: Cache TTL and Materialisation section (policy, parameter sets, last refresh, status).
- Result table: `DataTable`, "10 000+" total with Count all.

## Configuration

| Env | Default |
|---|---|
| `OM_REPORTS_INTERACTIVE_TIMEOUT_MS` | 3000 |
| `OM_REPORTS_RUN_TIMEOUT_MS` | 15000 |
| `OM_REPORTS_ASYNC_TIMEOUT_MS` | 600000 |
| `OM_REPORTS_INTERACTIVE_MAX_SCAN` | 2000000 |
| `OM_REPORTS_RUN_MAX_SCAN` | 20000000 |
| `OM_REPORTS_SEQSCAN_WARN_ROWS` | 5000000 |
| `OM_REPORTS_PREVIEW_SAMPLE_ROWS` | 50000 |
| `OM_REPORTS_TENANT_CONCURRENCY` | 4 |
| `OM_REPORTS_MATERIALIZE_MAX_PER_TENANT` | 100 |

## Implementation Plan

### Phase 1: Tiers and safety
1. Tier resolver + `statement_timeout` per tier; cost guard; semaphores; `429`.
2. Cancellation: client signals, `req.signal`, `pg_cancel_backend`, session-based abort of previous preview.

### Phase 2: Preview and flat lists
1. Auto-preview toggle, `queryShapeHash`, local re-render for display-only changes.
2. Sample mode + too-heavy state.
3. Keyset paging, Count all, `DataTable`.

### Phase 3: Async and cache
1. `ProgressJob` integration, dedupe, cancel endpoint, paged results, attachment storage for flat lists.
2. Cache key by visibility fingerprint, `rowScope` declaration + generator validation, tag invalidation with debounce, UI "As of".

### Phase 4: Materialised results
1. Entity + migration + encryption map entry.
2. Refresh worker (interval + on_change), scheduler registration, limits.
3. Read path with stale serving; settings UI; feature `reports.materialize`.
4. Benchmark: materialised tile read p95 ≤ 200 ms; 20 concurrent dashboard opens.

### Testing Strategy
- Unit: tier resolution, cost-guard thresholds, fingerprint (same features + `rowScope: organization` -> same key; `rowScope: user` -> different), cursor encode/decode, `queryShapeHash` ignores display-only fields, materialisation due-time maths.
- Integration: cancel a running preview (backend gone in `pg_stat_activity`), escalation to async, async cancel, cache invalidation after an order update, materialisation served with `asOf` and refreshed after data change.

## Implementation Status

| Phase | Item | Status | Where |
|---|---|---|---|
| 1 | Tier config (env), per-tier `statement_timeout` | Done | `reports/lib/tiers.ts`, `lib/tiered-run.ts` (`runInTier`) |
| 1 | Cost guard (`EXPLAIN` scan rows + large seq scans) | Done (aggregates) | `lib/tiers.ts` (`evaluateCostGuard`), `lib/sql/aggregate.ts` (`scanRows`), `lib/execute.ts` (`estimateReportCost`) |
| 1 | Tenant / per-user semaphores, `429 reports_busy` + `Retry-After` | Done | `lib/concurrency.ts`, `lib/run-errors.ts` |
| 1 | Cancellation: `req.signal`, client `AbortController`, preview session abort, `pg_cancel_backend` | Done | `api/preview/route.ts`, `lib/concurrency.ts` (`beginPreviewSession`), builder/dashboard/embed clients |
| 2 | Auto-preview toggle (remembered per user), Refresh, `queryShapeHash` gating | Done | `lib/query-shape.ts`, `backend/reports/[id]/page.tsx` |
| 2 | Sample mode, too-heavy state with "Run in background" | Done | `lib/tiered-run.ts`, `widgets/RunTierStatus.tsx` |
| 2 | Keyset paging, "10 000+" floor total, Count all | Done | `lib/keyset.ts`, `lib/execute.ts`, `api/reports/[id]/count/route.ts`, builder Load more / Count all |
| 3 | Async runs: `ProgressJob`, dedupe, cancel (command + route), paged result | Done | `lib/async-run.ts`, `workers/reports-async-execute.ts`, `commands/execution.ts`, `api/executions/[id]/{cancel,result}/route.ts` |
| 3 | Attachment storage for large async flat lists | **Deferred** to spec 4 | column `result_attachment_id` reserved |
| 3 | Visibility-fingerprint cache key, `rowScope`, per-report TTL, debounced data-change invalidation, "As of" | Done | `lib/visibility.ts`, `lib/result-cache.ts`, `subscribers/data-change-invalidate.ts`, `lib/data-invalidation.ts` |
| 3 | Generator validation of `rowScope` | **Not done** | runtime fail-safe instead (As-built 4) |
| 4 | `ReportMaterialization` entity, migration, snapshot, encryption map | Done | `data/entities.ts`, `migrations/Migration20261204120000.ts`, `encryption.ts` |
| 4 | Refresh worker (interval + on_change), scheduler tick, per-tenant limit, size limits | Done | `workers/reports-materialize-refresh.ts`, `lib/materialize.ts`, `setup.ts` |
| 4 | Read path with stale serving, settings UI, `reports.materialize` | Done | run + dashboard routes, `api/reports/[id]/materialization/**`, `backend/reports/[id]/components/PerformanceSettings.tsx`, `acl.ts` |
| 4 | Benchmark (materialised read p95 ≤ 200 ms, 20 concurrent dashboard opens) | Done (2026-12-07), results in As-built note 17 | `bench:seed` data, HTTP bench against the app |
| — | AI tools `reports.run_report`, `reports.get_execution`, `reports.cancel_execution` | Done | `reports/ai-tools.ts` |
| - | Integration tests (cancel visible in `pg_stat_activity`, escalation, async cancel, invalidation after order update, materialisation refresh) | Done: TC-REPORTS-003, -016 and -020 pass (QA run 2026-12-07); UI flows in TC-REPORTS-021 (run, Load more, sort, cache TTL). 2026-12-08: TC-REPORTS-028 (time zone validation, cache served and dropped after a deal update, materialisation states, async dedupe by time zone) and TC-REPORTS-028b against an app with small limits (202 escalation, sample preview, drilled `too_heavy`, count 504 with no statement left in `pg_stat_activity`, 429 `reports_busy` with `Retry-After`, 422 `encrypted_sort_too_large`) | |

Verified in this change: the reports Jest suite (45 suites, 745 tests, including tier/guard/semaphore/session, keyset/shape-hash/fingerprint, materialisation maths, debounce, AI tool and tier-UI tests) and a targeted `tsc` over `packages/core/src/modules/reports/**`. Not verified: anything that needs Postgres or a browser (real `EXPLAIN` numbers, `statement_timeout`, `pg_cancel_backend`, the refresh worker against a database, UI screenshots). `yarn generate` was not run here, so the new `ai-tools.ts` and worker/subscriber files are picked up at the next generate.

## As-built notes

Deviations from the design above, and choices made where the spec was open:

1. **Flat lists skip the `EXPLAIN` cost guard.** They run on the QueryEngine, which has no `statement_timeout` or abort signal. A keyset page is bounded by design, and the tier budget is a soft timeout (`withSoftTimeout`): the request answers in time, but the DB statement is not cancelled. Aggregates use the hard `statement_timeout` and `pg_cancel_backend` from spec 2.
2. **Keyset fallback.** When a sort value of the last row is `null`, a sort field is a custom field (`cf:*`), a cursor does not match the sort, or a cursor value does not fit its column kind (a non-date for a date, a non-uuid `id`: cursors are client input), paging falls back to offset (the cursor carries the offset). `id` is always the final tiebreaker.
3. **Count all** runs a SQL `count(*)` through `runAggregate` in the `run` tier, so a dataset that cannot be aggregated answers 422 there.
4. **`rowScope` default.** Undeclared datasets count as `'user'` (fail-safe, as kept from spec 1), not `'organization'`. That keeps the shared cache safe without generator validation; datasets opt in to org-level sharing with `rowScope: 'organization'`. Generator validation was not added.
5. **Async flat-list results** stay inline in the encrypted `result_json` and are paged by `GET /api/reports/executions/:id/result` (offset cursors, `pageSize` ≤ 100). Attachment storage moves to spec 4 (exports); `result_attachment_id` is reserved.
6. **`GET /api/reports/executions/:id`** is status-only. `?include=rows` still works but is deprecated in favour of `/result`.
7. **`queryShapeHash`** treats measure aliases as query-shaping (conservative), and ignores flat-list column order. The builder renders the current column order from the cached rows.
8. **Materialisation scope.** Only aggregated report types can be materialised (flat lists answer 422). Rows are computed with the configuring user's visibility (run-as = that user, live ACL at refresh time), and served only to viewers with the same visibility fingerprint; a fingerprint change marks the row failed. Dashboard-tile materialisation (`dashboard_tile_id`) is reserved for spec 5; tiles read the report's materialisation.
9. **`on_change` policy** adds a 24 h safety refresh; data changes make rows due at least 5 min after the last refresh. A `refreshing` row older than 15 min is treated as abandoned.
10. **Refresh endpoint** (`POST /materialization/refresh`) requires `reports.materialize`. Viewers refresh their own view with `run { refresh: true }`, which bypasses cache and materialisation.
11. **Data-change invalidation** matches datasets by module and entity name (over-invalidation is safe). The 30 s debounce is per process (in memory) and keyed by tenant and dataset set.
12. **Dashboards** run tiles 2 at a time. First paint uses `interactive`; the Refresh button uses `run` with `refresh: true`. A tile over budget shows the too-heavy notice; tile-level background runs belong to spec 5.
13. **Result table.** The builder keeps the existing `ResultTable` (column-format editing, FK labels) and adds server-paged Load more and Count all, instead of switching to `DataTable`.
14. **`OM_REPORTS_BACKGROUND_TIMEOUT_MS`** (spec 1) still overrides the async tier timeout when set.
15. **Run as async from the builder** ("Run in background" on a too-heavy preview) runs the saved version, after a confirm when there are unsaved edits.
16. **Sequential scans are charged at the table size against the tier budget.** `OM_REPORTS_SEQSCAN_WARN_ROWS` applies to `interactive` only; `run` escalates a sequential scan when its table is estimated above `OM_REPORTS_RUN_MAX_SCAN` (never below the warn threshold). The flat 5M threshold escalated a 0.7 s top-products aggregate over 5M order lines to async in the `run` tier (QA PERF-05). `statement_timeout` stays the hard stop.

17. **Benchmark (2026-12-07).** Host: Postgres 16.16 in Docker on a colima VM (6 vCPU / 12 GB), app and workers on the same laptop. Data: `bench:seed` (1M orders in the hot org, 10M in the table, 5M lines). HTTP calls against the running app:

    | Scenario | Result | Budget |
    |---|---|---|
    | Flat list keyset page 51 (`run` route, cursor) | 28-45 ms | ≤ 300 ms |
    | Count all over 1M rows | 140 ms | (none) |
    | Materialised report read | p50 33 ms, p95 47 ms | p95 ≤ 200 ms |
    | 20 viewers open an 8-tile dashboard, warm cache | first tile p50 319 ms, p95 344 ms; all tiles p95 1.4 s; max 2 active DB connections | first tile p95 ≤ 1 s, ≤ half the pool (20) |
    | Same, every viewer presses Refresh at once (cache bypassed) | first tile p50 1.33 s, p95 1.34 s; all tiles p95 3.6 s; max 3 active DB connections; 0 failed tiles | as above |

    The refresh case is the worst case: the first tile is two 1M-row aggregates in parallel, and one of them alone takes about 0.56 s on this host. The first-tile p95 was 12.8 s before the fixes in notes 18 and 19. A materialised tile meets the budget in every case.
18. **Single flight.** The result cache shares one computation per cache key: a second caller with the same key awaits the run in flight instead of starting its own (`lib/result-cache.ts`). `runInTier` takes a `shareKey` (tier + result cache key, `tieredRunShareKey`), so concurrent callers share the whole tiered run, including the `EXPLAIN` guard and the concurrency slot. A follower whose shared run fails or is aborted runs on its own. The run route and the dashboard tile runner pass it.
19. **Refresh still joins a run in flight.** `refresh: true` skips the stored result but awaits an identical run that is already computing (`peekReportCache` with `refresh`), and stores its own result, so 20 simultaneous Refresh clicks cost one query per tile.
20. **Keyset pages bound the leading sort key.** With two or more sort keys the cursor predicate is an `OR` chain, which Postgres cannot use as an index range: a deep page in the 1M export scanned the org (1062 ms per page). `buildKeysetFilters` now adds `lead <= value` (desc) or `lead >= value` (asc) in front of the `OR` chain, which gives an index range (1.1 ms).

21. **Flat lists sorted by an encrypted field are bounded.** The stored value is ciphertext, so the QueryEngine sorts such a list in memory: it decrypts the sort column of every matching row, once per page. `executeFlatList` counts the matching rows first and answers 422 `dataset_not_aggregatable` (reason `encrypted_sort_too_large`) above `OM_REPORTS_ENCRYPTED_SORT_MAX_ROWS` (default 10 000), with the message "Add filters or sort by another field". Below the cap the order is alphabetical and reading all pages takes one query. Product decision (2026-12-08): keep the cap and its message. Hiding encrypted fields from the sort picker would also block small lists, and a higher default costs every page more memory and time.

## Risks & Impact Review

#### Shared cache or materialisation leaks rows
- **Scenario:** a dataset narrows rows per user through `*.querying` but is cached at organization level.
- **Severity:** High
- **Mitigation:** datasets on entities with `*.querying` subscribers must declare `rowScope`; generator fails otherwise; integration test with a per-user subscriber.
- **Residual risk:** a wrong `rowScope: 'organization'` declaration; code review rule.

#### Materialisation refresh load
- **Scenario:** many `on_change` materialisations refresh during a bulk import.
- **Severity:** Medium
- **Mitigation:** 5 min minimum interval, per-tenant limit, async queue concurrency 2, debounce.

#### Stale data shown as current
- **Severity:** Medium
- **Mitigation:** `asOf` always visible; stale flag; refresh button.

## Changelog

### 2026-12-02
- Draft created (decisions D4, D7).

### 2026-12-03
- Phases 1–4 implemented on PR #1 (tiers, cost guard, concurrency, cancellation, live preview, keyset paging, async runs with ProgressJob, visibility-fingerprint cache, materialised results, AI tools). Implementation Status and As-built notes 1–15 added. Integration tests and the Phase 4 benchmark remain open.

### 2026-12-07
- QA pass: TC-REPORTS-001..022 pass on an ephemeral app; TC-REPORTS-021 adds the builder UI flows (run, Load more, sort, cache TTL).
- Phase 4 benchmark run (As-built note 17). Single flight for cached and tiered runs, refresh joining a run in flight and the keyset leading bound added (notes 18 to 20). Status Implemented.

### 2026-12-08
- As-built note 21: the encrypted-sort cap for flat lists (added in the QA round of 2026-12-07) is kept as the product decision.
- Extended QA: TC-REPORTS-028 and -028b cover the cost guard, timeouts, concurrency limits, cache invalidation, materialisation and async dedupe live; all pass.
