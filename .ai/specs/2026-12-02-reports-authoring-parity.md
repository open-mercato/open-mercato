# Reports: Authoring Parity with Salesforce

> **Status:** Implemented (2026-12-07). All five phases on PR #1. QA pass 2026-12-07: TC-REPORTS-001..020 ran on an ephemeral app (Postgres, queue workers): 67 passed; 49 bugs found and fixed on PR #1 with unit tests; TC-REPORTS-007 and TC-REPORTS-010 and the builder UI suite TC-REPORTS-011 pass. Drafted 2026-12-02. Spec 7 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on spec 2 (SQL aggregation). Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.

## TLDR

Adds the report-building features that make the module comparable to Salesforce Reports: custom filter logic with OR, relative dates, executed joins (report types), cross filters ("with / without related"), buckets, row-level and summary formulas, subtotals and grand totals with "hide details", conditional formatting and drill-down to records. Everything compiles to SQL through the spec 2 builder; only summary formulas run in JS, over at most `limit` groups.

## Overview

PR #1 supports AND-only filters (OR groups pass validation but throw at runtime), date-range tokens, declared but unexecuted joins, and no formulas, buckets, subtotals or conditional formatting.

## Problem Statement

Users cannot express common business questions: "won or open deals in Q3", "orders placed before today", "revenue by customer segment", "companies without deals this year", "margin % per product", "highlight deals below 10k", "show me the orders behind this bar".

## Proposed Solution

| Feature | Definition shape (additive DSL) | Execution |
|---|---|---|
| Custom filter logic | filters numbered in order; `filterLogic: "1 AND (2 OR 3)"` | parsed to a filter tree (max depth 5, max 20 filters), translated to SQL; `query-translator` gains OR |
| Relative dates | filter kind `relative_date`: `{ field, op: 'before' | 'after' | 'on' | 'within', anchor: 'today' | 'now' | 'start_of_week' | 'start_of_month' | 'start_of_quarter' | 'start_of_year', offset, unit }` | resolved at run time in the report timezone |
| Executed joins (report types) | fields `<joinId>.<field>` from dataset `joins[]` (many-to-one) | `LEFT JOIN` with own scope guard (spec 2) |
| Cross filters | `crossFilters: [{ relation, with: boolean, filters[] }]`; relations declared on datasets (`relations: [{ id, dataset, on }]`, one-to-many) | `EXISTS` / `NOT EXISTS` subquery on the related base table with tenant/org guard and the related dataset's field ACL |
| Buckets | `buckets: [{ alias, field, kind: 'ranges' | 'values', ranges?: [{ upTo, label }], groups?: [{ label, values[] }], otherLabel }]` | `CASE WHEN` expression usable as a dimension or a column |
| Row-level formulas | `formulas: [{ alias, expr, kind: 'number' | 'money' | 'percent' | 'date' | 'text' }]` | expression parsed to an AST; whitelist: `+ - * /`, comparison, `IF`, `ROUND`, `ABS`, `COALESCE`, `DATE_DIFF(unit, a, b)`, `TODAY()`; identifiers = dataset fields; literals bound; compiled to SQL |
| Summary formulas | `summaryFormulas: [{ alias, expr, kind }]` over measure aliases, e.g. `sum_margin / sum_revenue` | evaluated in JS after aggregation (≤ `limit` rows), division by zero -> null |
| Subtotals / grand total | `showSubtotals`, `showGrandTotal` | `ROLLUP` (spec 2) |
| Hide details | `hideDetails` | grouped report renders only group rows |
| Top N | `limit` + `otherBucket` | spec 2 |
| Conditional formatting | `conditionalFormats: [{ column, rules: [{ op, value, tone }] }]`, max 3 rules per column | client-side render with DS status tokens; also applied in PDF and XLSX (cell fill) |
| Drill-down to records | group row action "Show records" | opens a flat list of the same dataset with the group values added as filters (keyset paged) |
| Row count measure | `count` already exists; "Record count" shown by default in grouped reports like Salesforce | n/a |

### Builder UX

- Filters panel: numbered filters, "Add filter logic" input with live validation, relative date picker.
- Fields panel: fields of joined datasets grouped under the join label; "Add bucket", "Add formula" actions with editors that validate on the server (`POST /api/reports/formulas/validate`).
- Cross filters section: "Show <records> with / without <relation>" plus sub-filters.
- Grouped results: subtotal rows collapsible; "Hide details" toggle; "Show records" per group.
- Column menu: conditional formatting rules.

### Validation and ACL

- Every field referenced in formulas, buckets, cross filters and joins goes through the field ACL at builder load, save and run (three-point contract).
- Encrypted fields cannot appear in formulas, buckets or cross-filter conditions (null checks excepted).
- Formula parser: hand-written recursive descent or a small grammar; no `eval`, no SQL passthrough; fuzz tests.

## Data Models

No new tables. Report `definition_json` gains the optional fields above; `definition-migrate.ts` bumps `definitionVersion`.

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/formulas/validate` | new; `{ datasetId, expr, scope: 'row' | 'summary', measures? }` -> type or errors; `reports.author` |
| `GET /api/reports/datasets/:id` | adds `joins` with fields, `relations` for cross filters |
| preview / run / export | accept the new definition fields |

AI/MCP tools: dataset description tool returns joins, relations and formula functions so the AI authoring agent (parent spec Phase 7) can use them.

## Implementation Plan

1. Filter logic with OR + relative dates (validator, translator, UI).
2. Executed many-to-one joins in the builder + field picker groups.
3. Cross filters (dataset `relations`, `EXISTS` translation, UI).
4. Buckets and row-level formulas (parser, compiler, validation endpoint, UI).
5. Summary formulas, subtotals/grand total UI, hide details, conditional formatting, drill-down to records.

### Testing Strategy
- Unit: filter-logic parser (precedence, invalid references), relative date resolution across DST, formula parser and compiler (whitelist, injection attempts, division by zero), bucket SQL, cross-filter SQL with scope guards.
- Integration: "companies without deals in 2026" returns correct counts per tenant; formula column sorts and filters; conditional formatting appears in UI, PDF and XLSX.

## Risks & Impact Review

#### Formula injection
- **Severity:** High
- **Mitigation:** AST whitelist, identifiers resolved from dataset metadata only, all literals bound, fuzz tests.

#### Cross filters leak related data
- **Scenario:** `EXISTS` on a related entity the user cannot see.
- **Severity:** High
- **Mitigation:** the related dataset's `requiredFeatures` and field ACL apply; scope guard on the subquery; row-safety rule (spec 2) applies to the related entity.

#### Complex definitions produce slow SQL
- **Severity:** Medium
- **Mitigation:** cost guard and tiers (spec 3); limits on filters, formulas and buckets per report.

## Implementation Status

| Phase | Scope | Status |
|---|---|---|
| 1 | Filter logic with OR (`lib/filter-logic.ts`, validator `requireAll`, translator OR trees, SQL condition tree); relative dates (`lib/relative-dates.ts`, DST-aware, `date` fields as local dates) | Done (engine + API) |
| 2 | Executed many-to-one joins in flat lists (SQL detail paging) and aggregates; `GET /datasets/:id` returns `joins[].fields` | Done (engine + API) |
| 3 | Cross filters: dataset `relations` (customers.entities → deals / activities, sales.orders → lines / invoices / payments / shipments, sales.quotes → lines), `[NOT] EXISTS` with scope guards and optional link table | Done (engine + API) |
| 4 | Buckets, row formulas (`lib/formula.ts`, `lib/sql/formula-sql.ts`), `POST /api/reports/formulas/validate` | Done (engine + API) |
| 5 | Summary formulas, `showSubtotals` / `showGrandTotal` / `hideDetails`, conditional formats (UI tokens + XLSX fills + PDF), "Show records" (`run` with `records: true`) | Done (engine + API + exports) |
| UI | Builder: numbered filters + live-validated filter logic, relative date picker, joined fields grouped under the join label, cross-filter section, bucket / formula editors (server-validated), summary formula editor, Subtotals / Grand total / Hide details toggles, column-menu conditional formats. Results: tone classes, styled collapsible subtotal rows, per-group "Show records" (drill + `records: true`) with Back to groups; record-embed result view applies tones | Done |
| AI | `reports.describe_dataset` tool (fields, many-to-one joins, relations, formula functions) | Done |

Verification: reports jest suite (60 suites / 1008 tests, including `authoring-ui-editors`, `authoring-ui-results`, `authoring-ui-builder`) and a targeted `tsc` of `packages/core` reports + touched modules pass. New unit suites: `authoring-filter-logic`, `authoring-relative-dates` (Europe/Warsaw DST days), `authoring-formula` (parser, checker, injection attempts, fuzz, JS evaluation, SQL compile with bound literals), `authoring-sql` (cross filters with link table and scope guards, OR condition trees, bucket-over-formula dimensions, detail paging), `authoring-helpers` (rollup visibility, summary formulas, "Show records", save-time checks, conditional formats, XLSX tones, metric tiles). Integration: `__integration__/TC-REPORTS-007.spec.ts` (companies without deals, filter logic, formula column + sort + relative date, summary formula, formula validation) passes (QA runs 2026-12-07 and 2026-12-08). Builder editors (formulas, buckets, conditional formats, parameters, chart kinds, delete with Undo) in TC-REPORTS-032; engine corner cases in TC-REPORTS-035.

## As-built notes

- **No `definitionVersion` bump.** The definition has no version field yet; every new field is optional and additive, so old definitions parse unchanged and no migration step is needed.
- **Unreferenced filters are ANDed at run time.** `filterLogic` numbers the saved filters; drill-down and dashboard filters appended at run time are not in the logic string and are ANDed with the logic tree. At save time the logic must reference every filter (`requireAll`).
- **NOT in filter logic** is supported and pushed to the leaves (De Morgan, inverted operators); NOT over a non-invertible operator (e.g. `contains`) is rejected.
- **OR groups and unset parameters:** a child bound to an unset optional parameter makes its whole OR group unconstrained (the group is dropped); AND siblings stay.
- **Relative dates:** `on` = the anchor's natural period shifted by `offset unit`; `before` < target start; `after` ≥ end of the target period; `within` spans anchor → target inclusive. The `now` anchor and `hour` unit work on instants. Unknown timezones fall back to UTC.
- **Flat lists with authoring features** (filter logic/OR, cross filters, joined or computed columns/sorts) page through a SQL detail statement (ids + computed/joined values, offset paging, `b.id` tiebreak); base fields are then hydrated through the QueryEngine by id so decryption and enrichment are unchanged. Plain flat lists keep the QueryEngine path and keyset cursors.
- **Joined columns that are encrypted are denied** (SQL would read ciphertext).
- **Cross filters:** conditions use declared, non-custom-field columns of the related dataset; equality, range and text matches on encrypted columns are denied (ciphertext never matches); null checks are allowed. A related entity with row-level RBAC (`*.querying` subscribers) is refused rather than half-applied. Relations may declare a `through` link table (needed for companies ↔ deals via `customer_deal_companies`); its tenant/org/deleted_at columns are guarded when present.
- **Buckets:** value buckets compare as `::text IN (...)`; ranges use `value <= upTo`, first match wins.
- **Formulas** additionally support `AND` / `OR` / `NOT`; `/` compiles to `nullif(divisor, 0)` (division by zero → null). Encrypted fields and `json` fields cannot be used.
- **Summary formulas** run in JS over aggregated rows as JS numbers (money becomes a number); each may reference measure aliases and earlier summary aliases; `TODAY()` is not allowed. Chart `yFields` may name summary aliases.
- **Subtotals:** explicit `showSubtotals` / `showGrandTotal` override the legacy `rollup` flag; `hideDetails` drops innermost-level rows server-side and only when there are 2+ group keys.
- **Conditional formats** map tones to DS status tokens in the UI and to static hex fills in XLSX and PDF (files cannot read CSS tokens).
- **Metric / gauge tiles** apply the report's filter logic before appending dashboard filters and carry cross filters, buckets and formulas.
- **Builder types:** `lib/definition-migrate.ts` `BuilderFilter` / `BuilderDefinition` do not model `relative_date` or the authoring extras yet; the page uses a local `AuthoringDefinition` type with casts at lib boundaries, and type switches re-attach the extras. Folding them into the lib types is a follow-up.
- **Drill on ROLLUP rows (fix):** `drillFiltersForRow` refused every row with `_level` (detail rows too), so drilling a report with subtotals never worked; detail rows now drill on all keys, subtotal rows on their key prefix, the grand total not at all.
- **Builder load (fix):** loading a grouped / chart report dropped `granularity`, `rollup`, `having` and `otherBucket`, so saving from the builder stripped them; they are now kept.
- **Chart series:** the builder keeps summary-formula aliases as chart Y series (single-series kinds keep one).
- **AI:** `reports.describe_dataset` requires `reports.view` + `reports.author` and returns only fields visible to the caller.
- **Builder QA fixes (2026-12-08):**
  - **Parameter filters in the builder.** "Add parameter filter" binds a declared parameter to a field: only fields with a compatible parameter kind are offered, the operator list leaves out `is_null`, `is_not_null`, `in` and `nin`, and a `date_range` parameter offers only `between`. Removing a parameter that filters use asks first and removes those filters; renaming its key moves them. Saving is refused in the builder while a filter names an undeclared parameter (client check only, `backend/reports/[id]/components/parameter-filters.ts`). Before, a parameter could only be bound through the API.
  - **Parameter labels.** The builder field is "Label"; `parameterDisplayLabel` (`lib/parameter-labels.ts`) shows `t(labelKey, labelKey)` or the key, in the parameter bar, the PDF criteria and run / export errors.
  - **Background run keeps its meta.** The result page of an async run kept only the rows, so money and FK labels lost their formatting; `widgets/run-result.ts` passes `meta` through polling (report page and record embed).
  - **"Show records" links to the record.** `GET /api/reports/datasets/:id` returns the dataset's `recordHref`; records runs always select `id` when the dataset has one, the title column links to the record and the raw id column is hidden unless the author chose it.
  - **FK parameters show names.** An fk parameter bound to a filter is a select filled from `GET /api/reports/datasets/:id/values`. FK fields may declare `labelSource` (`entityType`, `valueField`, `labelField`, `fallbackLabelField`); the deals and entities `owner_user_id` fields resolve to the user's name, falling back to the email.

## Changelog

### 2026-12-04
- Implemented phases 1–5 (engine, API, builder / result UI, exports, AI tool), unit + UI tests and TC-REPORTS-007; fixed ROLLUP drill and builder load stripping aggregation options; status, Implementation Status and As-built notes added.

### 2026-12-02
- Draft created.

### 2026-12-08
- Extended QA: TC-REPORTS-032 (builder editors, 10 tests) and -035 pass. Fixed: delete without Undo (commands are undoable now, fix-forward spec), encrypted join fields offered in the picker (engine spec As-built note 19).
- QA round 2026-12-08: parameter filters in the builder, parameter labels, background-run meta, "Show records" record links, fk parameter and owner names (As-built notes). Covered by TC-REPORTS-036, -038 and `builder-qa-fixes.test.ts`.
