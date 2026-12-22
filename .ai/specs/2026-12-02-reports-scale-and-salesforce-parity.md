# Reports at Scale & Salesforce Parity: Roadmap

> **Status:** Implemented (2026-12-07). Umbrella roadmap. All 8 specs implemented on PR #1. QA pass 2026-12-07: TC-REPORTS-001..023 pass on an ephemeral app (Postgres, queue workers); bugs found in the pass were fixed on PR #1 with unit tests. Benchmarks ran on 2026-12-07 (results below). Each phase has its own spec (listed below); this file holds the shared scale analysis, the decisions that apply to all of them, and the dependency order. Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.
> **Parent:** `.ai/specs/2026-05-15-reports-and-analytics-module.md` (Phases 1-6) and PR maciejsimm/open-mercato-core#1 (`feat/reports-analytics-functional-reqs`).
> **Target scale:** 1 000 000+ records per tenant on the primary entity of a dataset, in a shared multi-tenant database (assume 10M+ rows in the same table across tenants).

## TLDR

- The reports engine in PR #1 reads rows through `QueryEngine.query()` 100 at a time and aggregates in JavaScript. At 1M records that is ~10 000 sequential queries and ~1 GB heap per run, so it cannot work; today it is also silently wrong above 10 000 rows because the engine's `OM_LIST_COUNT_CAP` makes `total` a floor.
- The roadmap moves aggregation into Postgres (a reports-local SQL aggregation builder, shaped to be upstreamed later as `QueryEngine.aggregate()`), adds execution tiers with time budgets, cost guard, cancellation, materialised results, streaming exports, PDF, dashboard v2 (incl. "run as specified user"), user-placed record-page embeds and Salesforce-grade authoring features.

## Decisions (2026-12-02)

| # | Question | Decision |
|---|---|---|
| D1 | One spec or one per phase | One spec per phase (this file is the roadmap) |
| D2 | Where SQL aggregation lives | Locally in the `reports` module for now (`reports/lib/sql/`), with an interface shaped like a future `QueryEngine.aggregate()` so it can be upstreamed without changing callers |
| D3 | Dataset that cannot be aggregated in SQL (encrypted group key, row-dropping `*.queried` subscriber) | Refuse with a clear validation error. No in-memory fallback in production |
| D4 | Read replica | Later; protect the primary with tiers, timeouts, cost guard and concurrency limits |
| D5 | PDF renderer | Extract the Chromium renderer from `packages/documents` into a `pdfRenderer` DI service in `@open-mercato/shared` |
| D6 | Dashboard identity | Add Salesforce-style "run as specified user" next to the default "run as viewer" |
| D7 | Materialised results | In scope now, together with execution tiers |
| D8 | Schedule recipients | Run per recipient with the recipient's own ACL; external emails only for `reports.admin` with an explicit "send as owner" flag |

## Specs

| Order | Spec | Depends on | Summary |
|---|---|---|---|
| 1 | `2026-12-02-reports-pr1-fix-forward.md` | PR #1 | Blockers found in review: schedules never fire, tile ACL leak, `reports.export` not enforced, embed filter drop, recipients ACL, 500s, async UX, FK labels, indexes |
| 2 | `2026-12-02-reports-sql-aggregation-engine.md` | 1 | Reports-local SQL aggregation (GROUP BY, date buckets, ROLLUP, top-N + Other, joins, cancel, timeout, EXPLAIN), 1M benchmark gate |
| 3 | `2026-12-02-reports-execution-tiers-and-preview.md` | 2 | Tiers + cost guard + concurrency, live preview with sample mode, keyset paging, async with `ProgressJob`, result cache, materialised results |
| 4 | `2026-12-02-reports-exports-and-pdf.md` | 2, 3 | Streaming CSV/XLSX to attachments, shared `pdfRenderer`, report and dashboard PDF, schedule attachments |
| 5 | `2026-12-02-reports-dashboards-v2.md` | 3 | Per-tile run, tile kinds, dashboard filters, drill-down, refresh, breakpoints, run as specified user |
| 6 | `2026-12-02-reports-record-page-embeds.md` | 3 | Extension-point spots, in-page placement, visibility rules, lazy batched rendering |
| 7 | `2026-12-02-reports-authoring-parity.md` | 2 | Filter logic, relative dates, joins, cross filters, buckets, formulas, subtotals, conditional formatting, drill-down |
| 8 | `2026-12-02-reports-snapshots-and-alerts.md` | 3, 4 | Historical snapshots, conditional subscriptions (implemented on PR #1; TC-REPORTS-008 passes, UI screenshots open) |

Specs 4-7 can run in parallel once 3 (or 2 for spec 7) is merged.

## Scale analysis: what happens at 1 000 000 records in PR #1

Assume `sales.orders` with 1M rows for one organization in a table with 10M rows across tenants.

| Operation | PR #1 today | Result at 1M | Fixed by |
|---|---|---|---|
| Grouped / pivot / chart / summary run | `readPagesUntilCap` pages `query()` at 100 rows, each with a count probe, aggregates in JS | Stops at 10 000 rows (count-cap floor), totals wrong and not flagged. With the floor fixed: 10 000 sequential `OFFSET` queries, ~1 GB heap | 1 (interim), 2 |
| Row-count probe | `query({ pageSize: 1 }).total` | Always ≤ 10 000, so async dispatch never triggers | 3 (EXPLAIN cost guard) |
| Live preview of an aggregate | Full scan 500 ms after every edit, never aborted | A few edits saturate the DB pool | 3 |
| Flat list | One page of 100; `total` floor; `OFFSET` paging | Deep pages slow; total shows 10 000 | 3 (keyset) |
| Export | Whole file in memory in the request; async result as one encrypted jsonb value; uncompressed XLSX | 1M rows impossible | 4 |
| Dashboard | All tiles in one `Promise.all`, no limit or timeout | N full scans in parallel | 3, 5 |
| Record embed | 2 eager requests per embed; empty binding drops the filter | Tenant-wide scans on record open | 1, 6 |
| Group by date | Groups by raw timestamp | Unusable | 2 |
| Group by FK | Raw UUIDs, joins never executed | Unusable | 1, 2 |
| Schedules | Runner queue never enqueued | Never fire | 1 |

## Shared performance budgets (reference: Postgres 4 vCPU / 16 GB, 1M rows in one org, 10M in table)

| Scenario | Budget | Owning spec |
|---|---|---|
| Grouped by month x status, sum + count | run p95 ≤ 3 s | 2 |
| Pivot owner x quarter (50 cols) | p95 ≤ 5 s | 2 |
| Preview of the same (interactive tier) | ≤ 3 s, else sample mode | 3 |
| Materialised report / tile read | p95 ≤ 200 ms | 3 |
| Flat list page 5 000 (keyset) | ≤ 300 ms | 3 |
| Record embed (company with 20k orders, indexed FK) | ≤ 300 ms | 6 |
| CSV export 1M rows | ≤ 2 min, worker RSS growth ≤ 256 MB | 4 |
| 20 concurrent opens of an 8-tile dashboard | p95 first tile ≤ 1 s, ≤ half of the DB pool used | 5 |

The budgets are targets until the first benchmark run (spec 2, Phase 3) confirms them; results are recorded in each spec's Changelog.

## Cross-cutting rules (apply to every spec)

- Tenant + organization scope on every SQL statement, including joined tables; fail closed when scope cannot be resolved.
- Row-level RBAC: `*.querying` filters are applied; entities with row-dropping `*.queried` subscribers cannot be aggregated (D3).
- Encrypted fields are never dimensions, measures or range filters.
- Every route: `requireFeatures` (never `requireRoles`), `openApi`, and its AI/MCP tool.
- Async work uses `ProgressJob` + `ProgressTopBar` (`packages/core/src/modules/progress/AGENTS.md`).
- Show names, never raw ids.
- All additive: stored report definitions migrate through `lib/definition-migrate.ts`.

## Changelog

### 2026-12-02
- Draft created from the review of PR #1 with a 1M-record scale analysis.
- Decisions D1-D8 recorded; content split into eight phase specs.

### 2026-12-03
- Spec 1 (`2026-12-02-reports-pr1-fix-forward.md`) implemented on PR #1 except F-A14 live verification.
- Spec 2 (`2026-12-02-reports-sql-aggregation-engine.md`) Phases 1–2 implemented on PR #1. Bench tooling shipped; the benchmark run that confirms the shared performance budgets is still open.
- Spec 3 (`2026-12-02-reports-execution-tiers-and-preview.md`) Phases 1–4 implemented on PR #1. Live integration tests and the materialisation benchmark are still open.
- Spec 5 (`2026-12-02-reports-dashboards-v2.md`) Phases 1–4 implemented on PR #1. `TC-REPORTS-005` and UI QA against a live app are still open.
- Spec 6 (`2026-12-02-reports-record-page-embeds.md`) Phases 1–4 implemented on PR #1. `TC-REPORTS-006` and UI QA against a live app are still open.

### 2026-12-04
- Spec 7 (`2026-12-02-reports-authoring-parity.md`) engine, API, exports and AI tool implemented on PR #1; builder UI items tracked in the spec.
- Spec 8 (`2026-12-02-reports-snapshots-and-alerts.md`) Phases 1–3 implemented on PR #1 (snapshots, snapshot datasets, conditional alerts, UI, AI tools). `TC-REPORTS-008` and UI QA are still open.

### 2026-12-07
- QA pass: TC-REPORTS-001..023 pass on an ephemeral app. TC-REPORTS-021, -022 and -023 are new browser tests (report list, builder, run, export, settings, schedules with alerts, snapshots, dashboards, embeds, dashboard run-as with a second user).
- Benchmarks on Postgres 16.16 in Docker on a colima VM (6 vCPU / 12 GB), 1M orders in one org, 10M in the table, 5M lines:

  | Scenario | Result | Budget | Spec |
  |---|---|---|---|
  | Grouped month x status | p95 915 ms | ≤ 3 s | 2 |
  | Pivot | p95 618 ms | ≤ 5 s | 2 |
  | Materialised read | p95 47 ms | ≤ 200 ms | 3 |
  | Flat list deep keyset page | 28-45 ms | ≤ 300 ms | 3 |
  | CSV export 1M rows | 52 s; RSS growth 3 MB on a warm worker (file streamed to storage) | ≤ 2 min, ≤ 256 MB | 4 |
  | 20 concurrent opens, 8 tiles | first tile p95 344 ms (cache), 1.34 s (all bypass cache); max 3 of 20 DB connections | p95 ≤ 1 s, ≤ half the pool | 5 |

  One result is slightly over target: the first tile when all 20 viewers bypass the cache at once. The export RSS target is met since exports stream the file to storage (`attachments` `sourcePath` uploads). Details in each spec's As-built notes.

### 2026-12-08
- Extended QA round: TC-REPORTS-024..035 added (dashboard builder UI, PDF, schedules and alerts, snapshots, limits and tenant isolation, export formats, folders and sharing, embeds UI, builder editors, AI tools, notifications and i18n, engine corner cases). The full suite TC-REPORTS-001..035 passes; TC-REPORTS-028b runs against an app restarted with small limits and S3Mock. 11 bugs fixed on PR #1 with tests (undo, folder cascade, 422 `reason`, scheduler claim window, encrypted join fields, embed reload, list paging, configurator search and its "Display title" label, failure reasons, dictionaries).
