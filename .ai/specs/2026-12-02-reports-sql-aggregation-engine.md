# Reports: SQL Aggregation Engine

> **Status:** Implemented (2026-12-07). Phases 1-3 on PR #1. Benchmark gate met on 2026-12-07 (1M orders in one org, 10M in the table, 5M lines): every reference report is within its p95 budget (results in As-built note 17). QA pass 2026-12-07: TC-REPORTS-001..022 pass on an ephemeral app (Postgres, queue workers). Spec 2 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on `2026-12-02-reports-pr1-fix-forward.md`. Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.
> **Decisions applied:** D2 (aggregation lives in the `reports` module for now, shaped for a later upstream `QueryEngine.aggregate()`), D3 (refuse, no in-memory fallback).

## TLDR

- Replace in-memory aggregation (`lib/aggregator.ts` over paged `QueryEngine.query()`) with a reports-local SQL aggregation builder in `reports/lib/sql/` that runs one `GROUP BY` statement in Postgres.
- Supports date bucketing in the report timezone, `ROLLUP` subtotals and grand total, top-N with an "Other" row, `HAVING`, many-to-one joins, custom fields from `entity_indexes`, per-statement timeout, cancellation and an `EXPLAIN` estimate mode.
- Keeps one security contract with the query engine by reusing its exported building blocks (`resolveEntityTableName`, `runBeforeQueryEvent`, `reapplyScopeGuards`, `resolveEncryptedLikeFieldSet`, `collectQuerySubscribers`) and refusing what it cannot guarantee.
- Gate: a 1M-record benchmark must meet the roadmap budgets before this spec is Implemented.

## Overview

The query engine has no aggregation API. The parent spec chose in-memory aggregation as an MVP and planned `QueryEngine.aggregate()` for later. At 1M records the MVP cannot work (roadmap scale analysis). Building `aggregate()` in the platform first would block reports on a platform review; D2 builds it inside `reports` with the same interface, so moving it to `@open-mercato/shared` later is a relocation, not a redesign.

## Problem Statement

- Aggregates over more than 25 000 rows are impossible today and over 10 000 are wrong (fixed only partially by spec 1).
- No date bucketing, no subtotals, no top-N "Other", no executed joins.
- Every aggregate run costs O(rows) memory and O(rows / 100) round trips.

## Proposed Solution

### Design Decisions

| Decision | Rationale |
|---|---|
| Builder in `reports/lib/sql/`, interface = future `QueryEngine.aggregate()` | Ships now (D2), upstreamable without changing callers |
| Kysely, same as the hybrid engine | Parameter binding and identifier quoting already used in core |
| Reuse engine exports for scope, RBAC events, encryption, table names | No second, divergent security boundary |
| Refuse instead of fall back (D3) | A partial or unsafe aggregate is worse than a clear error |
| Money as `numeric` and string transport | No JS float sums |

### Alternatives Considered

| Alternative | Why rejected |
|---|---|
| `QueryEngine.aggregate()` in shared now | Blocks on platform review (D2); planned as the upstream step after this lands |
| Aggregate over `entity_indexes.doc` for all fields | 3-10x slower than base-table columns with real indexes |
| Keep JS aggregation with larger caps | Cannot reach 1M (memory, round trips, `OFFSET` cost) |

## Architecture

### Interface (`reports/lib/sql/aggregate.ts`)

```ts
export type DateGranularity = 'day' | 'week' | 'month' | 'quarter' | 'year'
export type AggregateFunction = 'count' | 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'

export type AggregateDimension = {
  field: string                  // dataset field key, 'cf:<key>', or '<joinId>.<field>'
  granularity?: DateGranularity  // date / datetime fields only
  alias: string
}
export type AggregateMeasure = { fn: AggregateFunction; field?: string; alias: string }

export type AggregateRequest = {
  dataset: Dataset
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: readonly string[]
  filters: FilterExpr[]          // already parameter-bound
  dimensions: AggregateDimension[]
  measures: AggregateMeasure[]
  rollup?: boolean
  having?: FilterExpr[]          // on measure aliases
  sort?: { alias: string; dir: 'asc' | 'desc' }[]
  limit?: number                 // groups; hard cap OM_REPORTS_MAX_GROUPS
  otherBucket?: boolean          // additive measures only (count, sum)
  timezone: string               // IANA
  sampleRows?: number            // aggregate over the first N filtered rows (preview sample mode, spec 3)
  timeoutMs: number
  signal?: AbortSignal
  explainOnly?: boolean
}

export type AggregateResponse = {
  rows: Record<string, unknown>[]   // rollup rows carry `_level` (0 = detail, n = subtotal depth, -1 = grand total)
  groupCount: number
  truncatedGroups: boolean
  otherRow?: Record<string, unknown>
  estimate?: { rows: number; cost: number; seqScans: { table: string; rows: number }[] }
  mode: 'full' | 'sample'
}

export async function runAggregate(deps: { em: EntityManager; container: AwilixContainer }, req: AggregateRequest): Promise<AggregateResponse>
```

### SQL shape

```sql
SET LOCAL statement_timeout = :timeoutMs;
WITH src AS (
  SELECT b.placed_at, b.status, b.grand_total_gross_amount, b.currency_code
       , ei.doc AS _doc                                   -- only when a cf:* field is referenced
  FROM sales_orders b
  LEFT JOIN entity_indexes ei
         ON ei.entity_type = :entityType AND ei.entity_id = b.id::text
        AND ei.organization_id = b.organization_id AND ei.deleted_at IS NULL
  LEFT JOIN customer_entities j_customer                  -- many-to-one join, own scope guard
         ON j_customer.id = b.customer_entity_id
        AND j_customer.tenant_id = :t AND j_customer.organization_id = :o
  WHERE b.tenant_id = :t AND b.organization_id = :o AND b.deleted_at IS NULL
    AND <filters, incl. those added by *.querying subscribers>
  -- LIMIT :sampleRows                                    -- sample mode only
)
SELECT date_trunc('month', placed_at AT TIME ZONE :tz) AS d0,
       status                                          AS d1,
       SUM(grand_total_gross_amount)                   AS m0,
       COUNT(*)                                        AS m1,
       COUNT(DISTINCT currency_code)                   AS _ccy_m0,
       GROUPING(date_trunc('month', placed_at AT TIME ZONE :tz), status) AS _grouping
FROM src
GROUP BY ROLLUP (1, 2)
HAVING <having>
ORDER BY <sort>, 1, 2
LIMIT :limit + 1;
```

(Column names are illustrative; the builder resolves them from the dataset and ORM metadata.)

### Security contract

1. **Scope.** Base table and every joined table get `tenant_id = :t AND organization_id = :o` (or the dataset's declared scope shape) and `deleted_at IS NULL` when the column exists. Scope comes from `reapplyScopeGuards` after events run, so subscribers cannot widen it.
2. **Row-level RBAC.** Call `runBeforeQueryEvent` with `{ entity, mode: 'aggregate', query: { filters } , userId, userFeatures }` and translate the returned `modifiedQuery.filters`. A blocked result (`ok: false`) returns its status/message.
3. **Row-safety check (D3).** `collectQuerySubscribers('<entity>.queried')` and query-level enrichers for the entity: if any exists without `metadata.aggregateSafe: true`, throw `AggregateNotRowSafeError` (HTTP 422 `dataset_not_aggregatable`). The dataset builder marks such datasets "list only" in `GET /api/reports/datasets/:id` so the builder disables aggregated types up front.
4. **Field ACL.** Unchanged three-point enforcement (`lib/field-redact.ts`) runs before the builder; the builder only accepts fields the dataset declares.
5. **Encrypted fields.** `resolveEncryptedLikeFieldSet` for the entity (and joined entities); encrypted fields cannot be dimensions, measures, `having` or range filters (D3). `defineDataset` derives `groupable: false, aggregatable: false` for them; the validator rejects such definitions with `field_not_aggregatable`.
6. **Identifiers and expressions.** Only dataset-declared fields map to SQL identifiers (resolved from ORM metadata, quoted by Kysely). Values are always bound parameters. The safe-identifier and expression helpers in `dashboards/lib/aggregations.ts` are reused, not copied (export them from a shared path inside core).

### Semantics

- **Date buckets** use `date_trunc(unit, col AT TIME ZONE :tz)`; weeks start on Monday (ISO). Labels are formatted on the client with `Intl.DateTimeFormat`.
- **ROLLUP** returns subtotal rows per dimension prefix and one grand-total row; `_level` is derived from `GROUPING()`.
- **Top-N + Other.** With `limit` and `otherBucket`, a second CTE ranks groups by the first sort alias; groups beyond N are summed into one `otherRow` for `count`/`sum`. For `avg`, `min`, `max`, `count_distinct` the "Other" value is omitted (`null`) because it is not derivable from group results.
- **Group cap.** `limit` defaults to `OM_REPORTS_MAX_GROUPS` (10 000); the builder fetches `limit + 1` to set `truncatedGroups`.
- **Money.** `SUM` over `numeric` columns; results transported as strings. Mixed currency: `COUNT(DISTINCT currency)` per money measure; when `> 1` and the currency field is not a dimension, the column goes to `meta.mixedCurrencyColumns` (same contract as PR #1).
- **Custom fields.** Read from `ei.doc` using the same key layout and casts as the hybrid engine's index-doc filters (`buildIndexDocFilterExpression` in `query_index/lib/engine.ts`); numeric casts guarded with `CASE WHEN ... ~ '^-?[0-9.]+$'` to avoid cast errors on bad data.
- **Joins.** Only `cardinality: 'many-to-one'` dataset joins become `LEFT JOIN`s; fields addressed as `<joinId>.<field>`. One-to-many relations are available only as cross filters (`EXISTS`, spec 7).
- **Cancellation.** The builder runs on a dedicated connection from the pool; on `signal.abort` it calls `pg_cancel_backend(pid)` from another connection and throws `ReportCancelledError`.
- **Explain mode.** `EXPLAIN (FORMAT JSON)` of the same statement; returns planner rows, total cost and sequential scans with table row estimates. Used by the cost guard (spec 3).
- **Sample mode.** `LIMIT :sampleRows` inside the source CTE, after filters; response `mode: 'sample'`.

### Executor changes (`lib/execute.ts`)

- `grouped`, `chart`, `summary` map to `runAggregate`; `pivot` runs one aggregate over `rows + cols` dimensions and pivots the (≤ `limit`) groups in JS, with columns capped at `OM_REPORTS_PIVOT_MAX_COLS` (50, rest to "Other").
- `readPagesUntilCap`, `lib/aggregator.ts` and `OM_REPORTS_INMEMORY_CAP` are removed from the run path. `aggregator.ts` stays only if tests still need its measure semantics as a reference oracle.
- FK labels (spec 1, F-A11) resolve over the returned groups only.

### Index guidance

- Datasets may declare `indexedFields` and `large: true`. A definition that groups or range-filters a non-indexed field on a `large` dataset gets a builder warning; the cost guard (spec 3) decides whether it runs interactively.
- Core datasets get indexes that the reference reports need, for example `sales_orders (tenant_id, organization_id, placed_at)` and `(organization_id, customer_entity_id)`; each added index is listed in the owning module's migration and this spec's Changelog.

## Data Models

None in `reports`. Index migrations in modules that own datasets (sales, customers) as found by the benchmark.

## API Contracts

No new routes. `GET /api/reports/datasets/:id` adds `aggregatable: boolean`, per-field `groupable` / `aggregatable`, and `granularities` for date fields. Run/preview/export may return `422 dataset_not_aggregatable` and `400 field_not_aggregatable`.

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `OM_REPORTS_MAX_GROUPS` | 10000 | hard cap on returned groups |
| `OM_REPORTS_PIVOT_MAX_COLS` | 50 | pivot column cap |
| `OM_REPORTS_AGGREGATE_TIMEOUT_MS` | 30000 | per-statement timeout for interactive runs (preview, run, dashboard tiles, CLI `run`) |
| `OM_REPORTS_BACKGROUND_TIMEOUT_MS` | 300000 | per-statement timeout for queue workers (async run, export build, schedules) |

`OM_REPORTS_INMEMORY_CAP` no longer applies to aggregated reports. As built it still caps multi-page flat-list reads (see As-built notes).

## Migration & Compatibility

- Results of existing reports change where they were truncated (now complete).
- Stored definitions: `groupBy` entries accept `{ field, granularity }` in addition to strings (`definition-migrate.ts` bump).
- Datasets whose entity has row-dropping `*.queried` subscribers lose aggregated types (D3); the builder explains why. Module owners can mark subscribers `aggregateSafe: true` when they only enrich.
- Upstream path: move `reports/lib/sql/` to `@open-mercato/shared/lib/query/aggregate.ts`, add `aggregate()` to `QueryEngine`, keep `runAggregate` as a thin adapter. Separate spec when ready.

## Implementation Plan

### Phase 1: Builder core
1. Types + Kysely builder for base-table dimensions/measures, scope guard, filters translation (reuse `query-translator` filter mapping).
2. `*.querying` integration, row-safety check, encrypted-field guard.
3. Unit tests: generated SQL snapshots + bound params per option; scope present on every table; injection attempts rejected.

### Phase 2: Features
1. Date granularity with timezone; ROLLUP with `_level`; having; sort; limit + `truncatedGroups`; `otherBucket`.
2. Custom fields via `entity_indexes`; many-to-one joins with scope guards.
3. Timeout, cancellation, explain mode, sample mode.
4. Executor switch for grouped/chart/summary/pivot; remove in-memory path; FK labels over groups.

### Phase 3: Benchmark gate
1. Seed script `yarn mercato reports bench:seed` (1M orders in one org, 9M in others, 5M lines, realistic skew).
2. Bench runner records p50/p95 for the roadmap reference reports and `EXPLAIN ANALYZE` plans.
3. Add missing indexes found by the plans; record results in the Changelog. Spec is Implemented only when budgets hold.

### Testing Strategy
- Unit: SQL snapshots, ROLLUP level mapping, Other maths, money string transport, mixed currency flag, encrypted guard, `aggregateSafe` enforcement.
- Integration (live DB): two tenants with the same data shape return only their own aggregates; a `*.querying` subscriber narrows aggregates; a row-dropping `*.queried` subscriber blocks aggregation; cancel stops the backend (`pg_stat_activity` check); timeout returns a typed error.

## Risks & Impact Review

#### Divergence from the query engine's scope logic
- **Scenario:** the hybrid engine changes how scope or custom fields are applied; the local builder does not follow.
- **Severity:** High
- **Affected area:** tenant isolation of every aggregate
- **Mitigation:** reuse exported engine helpers; shared integration test that runs the same filter through `query()` (count via paging on small data) and `runAggregate` and asserts equal counts; upstream as `QueryEngine.aggregate()` as the next step.
- **Residual risk:** medium until upstreamed.

#### Aggregates leak rows hidden by JS-side RBAC
- **Scenario:** an entity hides rows in `*.queried`; SQL counts them.
- **Severity:** High
- **Mitigation:** row-safety check (D3) + integration test.
- **Residual risk:** a subscriber wrongly flagged `aggregateSafe`.

#### Bad custom-field data breaks casts
- **Scenario:** a text value in a numeric custom field aborts the statement.
- **Severity:** Medium
- **Mitigation:** guarded casts; non-numeric values count as null.

## Implementation Status

| Phase | Item | Status | Where |
|---|---|---|---|
| 1 | Types + Kysely builder, scope guard, filter translation | Done | `reports/lib/sql/build.ts`, `lib/query-translator.ts` (`translateFilterExprs`) |
| 1 | `*.querying` integration, row-safety check, encrypted guard | Done | `reports/lib/sql/aggregate.ts` (`prepareAggregate`, `collectRowSafetyBlockers`) |
| 1 | Unit tests: SQL snapshots, params, scope on every table, injection | Done | `__tests__/sql-aggregate.test.ts` |
| 2 | Date granularity + timezone, ROLLUP levels, having, sort, limit, Other | Done | `build.ts`, `mapAggregateRows` |
| 2 | Custom fields via `entity_indexes`, many-to-one joins with scope | Done | `build.ts`, `aggregate.ts` |
| 2 | Timeout, cancel (`pg_cancel_backend`), explain, sample | Done | `runAggregate` |
| 2 | Executor switch (grouped/chart/summary/pivot), in-memory path removed | Done | `lib/execute.ts`, `lib/pivot.ts`; every caller passes `aggregateDeps` |
| 2 | Dataset capabilities on `GET /api/reports/datasets/:id` | Done | `api/datasets/[id]/route.ts` (`describeDatasetAggregation`) |
| 3 | `mercato reports bench:seed` | Done (run 2026-12-07: 1M + 9M orders, 5M lines in 353 s) | `reports/cli.ts`, `lib/bench.ts` |
| 3 | `mercato reports bench:run` (p50/p95, `--explain` = `EXPLAIN (ANALYZE, BUFFERS)`) | Done (run 2026-12-07, all within budget) | `reports/cli.ts`, `lib/bench.ts` |
| 3 | Run the benchmark, add indexes from the plans, record results | Done 2026-12-07 | As-built note 17; no index migration was needed |
| - | Live integration tests (two tenants, querying narrows, queried blocks, cancel, timeout) | Done: TC-REPORTS-001..020 pass, engine suite TC-REPORTS-009 and security suites TC-REPORTS-018..019 included (QA run 2026-12-07); tenant isolation of run, count and executions in TC-REPORTS-028, engine corner cases (NOT, OR with unset parameters, value buckets, subtotal drill, 29 February, distinct values) in TC-REPORTS-035 (2026-12-08) | |

Verified in this change: the reports Jest suite (40 suites, 666 tests, including 53 SQL-builder/runtime tests and 13 bench tests), and a targeted `tsc` over `packages/core/src/modules/reports/**` plus the touched bootstrap/enricher files. Not verified: anything that needs Postgres (statement execution, plans, timings, the cancel path against a real backend).

## As-built notes

Deviations from the design above, and choices made where the spec was open:

1. **Granularity storage.** `groupBy` / `rows` / `cols` stay `string[]`, and granularity lives in a sibling map, `granularity: { [field]: DateGranularity }`. `{ field, granularity }` entries are still accepted: `normalizeGroupByEntries` (in `definition-migrate.ts`, also the validator's `z.preprocess`) converts them. This keeps every existing reader of `groupBy` working. Type switches carry granularity for surviving keys only.
2. **`OM_REPORTS_INMEMORY_CAP`** is still read, but only by the flat-list multi-page reader (`readPagesUntilCap`). It never touches aggregation. There is no deprecation warning: the flat-list path still needs a cap until keyset paging lands in spec 3.
3. **`estimateReportRows`** returns 0 for aggregated definitions. The cost guard and tiers belong to spec 3; `runAggregate({ explainOnly })` is the hook it will use.
4. **Rollup, having and otherBucket** exist in the DSL, the validators and the executor, but no builder UI exposes them yet (spec 7). Under `rollup`, measure sorts are ignored (levels stay ordered) and the Other row is not computed. `having` applies to every rollup level.
5. **Count semantics.** `count` is `COUNT(*)`. `count_distinct` ignores nulls, as SQL does. The old in-memory aggregator counted null as one distinct value.
6. **Joins.** `<joinId>.<field>` refs work in the engine and the executor (joined datasets are loaded with their own field ACL). The definition validator and builder UI do not offer them yet (spec 7). A join to an entity with `*.querying` subscribers is refused, because the subscriber cannot narrow a joined table.
7. **Encrypted fields.** A field is treated as encrypted when the dataset marks it `encrypted`, when the tenant encryption map lists it, or when the custom-field definition has `encrypted`. Such fields cannot be grouped, aggregated or range-filtered. `like` / `ilike` filters on encrypted base columns are resolved through the search-token index (`findEntityIdsBySearchTokens`) into an `id in (…)` filter, matching the query engine; when the token index cannot be consulted, the run fails closed. Equality filters (`eq`, `ne`, `in`, `nin` with a non-null value) are refused too (QA 2026-12-04, DASH-05): the stored value is randomized ciphertext, so equality matched nothing and a dashboard filter or drill silently returned 0 rows. Null checks stay allowed. If `tenantEncryptionService` cannot be resolved while encryption is enabled, the run also fails closed. Flat lists that run on the QueryEngine (no SQL engine needed) apply the same rules before the query (`lib/encrypted-filters.ts`, QA SEC-06): value equality and ranges on an encrypted base column answer 400 `field_not_aggregatable`, and a text match whose term yields no search token (e.g. `contains '@'`), or with search switched off, is refused instead of the engine dropping the predicate and returning every row.
8. **Unknown fields from subscribers.** A filter that a `*.querying` subscriber adds on a field the builder cannot resolve fails the run (`query_blocked`) instead of being dropped.
9. **Table resolution** uses the strict `resolveRegisteredEntityTableName`. An entity type with no registered table is refused.
10. **Pivot.** The SQL groups over rows × cols and the pivot is built in JS (`lib/pivot.ts`). Columns beyond `OM_REPORTS_PIVOT_MAX_COLS` fold into `__other__` (label key `reports.pivot.otherColumn`); the columns with the largest absolute totals are the ones kept. Folding uses exact decimal addition for money strings, and only `count` / `sum` fold; other aggregations yield `null`.
11. **Money transport.** Money measures stay exact decimal strings and counts become numbers. Mixed currency is detected per measure from `min(currency)` / `count(distinct currency)`. It is skipped when the currency column is itself a group key.
12. **Index guidance.** Datasets may declare `large: true` and `indexedFields`. Runs on large datasets return `meta.warnings: [{ code: 'non_indexed_field', field }]` for group keys and range filters on non-indexed fields. No core dataset declares `large` yet: index migrations wait for the benchmark plans (Phase 3 step 3).
13. **Row safety.** `aggregateSafe` is an additive flag on subscriber metadata (generator and bootstrap pass it through) and on `EnricherQueryEngineConfig`. The staff query-engine enricher is marked `aggregateSafe`, because it only adds fields.
14. **Errors.** New typed errors: `dataset_not_aggregatable` (422), `field_not_aggregatable` (400), `query_blocked`, `report_timeout` (504) and `report_cancelled` (499). They map through `run-errors.ts` to HTTP responses, through the async and schedule workers to failure codes, and through `widgets/run-result.ts` to translated messages in all five locales.
15. **Bench reference reports.** The seed has no owner column, so the roadmap's "pivot owner × quarter (50 cols)" is benchmarked as status × week. That gives about 104 weekly columns, capped to 50 + Other, and exercises the same column cap. Seeded rows are deterministic (hash-derived), use the `BENCH-` order-number prefix, and are removed with `bench:seed --reset`. `bench:run` exits with code 2 when any p95 exceeds its budget.
16. **Report timezone source (BUILDER-12).** The spec names "the report timezone" without saying where it comes from. As built: run (`POST /api/reports/reports/:id/run`), preview, dashboard run and dashboard tile run take an optional `timeZone` (IANA name, validated with `isValidTimeZone`; an invalid name is a 400). Export already took `timeZone` for date formatting; it now also drives execution (sync export, export jobs, dashboard PDF tiles). The report builder, report view, dashboards and record embeds send the browser zone (`browserTimeZone()` in `lib/report-timezone.ts`). Schedules run in `schedule.timezone`; snapshots keep their own stored zone. Without a zone the default is UTC. The zone is part of the result-cache key and of the async-run dedupe hash (both unchanged for UTC). Materialisations are computed in UTC, so a run or tile in another zone reuses one only when the definition has no date granularity, no relative-date filter and no `TODAY()` formula (`canReuseUtcResult`).

17. **Benchmark results (2026-12-07).** Host: a developer laptop (Apple silicon), Postgres 16.16 in a Docker container in a colima VM with 6 vCPU / 12 GB, close to the 4 vCPU / 16 GB reference but not that host. Data: `bench:seed` defaults (1M orders in the hot org, 9M in 9 other orgs, 5M lines). `bench:run`, 10 runs each:

    | Report | p50 | p95 | Budget |
    |---|---|---|---|
    | Orders month × status (sum + count) | 567 ms | 915 ms | 3 s |
    | Pivot status × week (50 cols + Other) | 558 ms | 618 ms | 5 s |
    | Orders by month, last year | 540 ms | 754 ms | 3 s |
    | Top 20 products + Other (5M lines) | 385 ms | 472 ms | 3 s |
    | Revenue summary | 488 ms | 520 ms | 3 s |

    Over HTTP (`POST /run`, run tier, warm process) the same reports answer in 412-631 ms p50. Two fixes came out of the plans: the mixed-currency check uses `min()` / `max()` instead of `count(distinct)` (which blocked parallel aggregation; top products went from 3.56 s to 0.47 s p95), and list queries that select base columns only no longer join `entity_indexes` (query_index engine). No dataset index migration was needed: the existing `(organization_id, placed_at)` indexes serve every plan.

18. **422 bodies name their reason (QA 2026-12-08).** `classifyRunError` (`lib/run-errors.ts`) answers `{ code: 'dataset_not_aggregatable', message, reason }`, so a client tells `snapshot_unsupported`, `snapshot_too_large` and `encrypted_sort_too_large` apart without parsing the message. Before, `reason` was dropped. Covered by TC-REPORTS-027 and -028b.
19. **Encrypted join fields are not offered (QA 2026-12-08).** `DatasetAggregationInfo.fields[].encrypted` marks fields stored encrypted, and `GET /api/reports/datasets/:id` leaves them out of each join's field list, because the engine refuses to group or filter on them. Before, the picker offered them and the run failed. Covered by TC-REPORTS-032.

## Changelog

### 2026-12-02
- Draft created (decisions D2, D3).

### 2026-12-03
- Phases 1–2 implemented on PR #1: SQL builder and runtime in `reports/lib/sql/`, executor switch, pivot over SQL groups, dataset capability flags, typed errors, `aggregateSafe` flag.
- Phase 3 tooling: `mercato reports bench:seed` / `bench:run`. The benchmark itself has not run yet (no Postgres in the implementation environment), so the spec stays In progress.
- As-built notes 1–15 record the deviations.

### 2026-12-07
- As-built note 16: the report timezone comes from an optional `timeZone` request field (browser zone from the UIs, schedule zone for schedules, UTC by default).
- Benchmark run (As-built note 17): all five reference reports within budget; mixed-currency check rewritten with `min` / `max`; status Implemented.

### 2026-12-08
- Extended QA: `reason` kept in 422 bodies, encrypted join fields hidden from the dataset description (As-built notes 18 and 19). TC-REPORTS-028 (tenant isolation, cache, materialisation, async dedupe) and TC-REPORTS-035 (engine corner cases) added and passing.
