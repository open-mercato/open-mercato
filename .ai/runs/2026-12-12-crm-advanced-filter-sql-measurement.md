# CRM advanced-filter SQL measurement

Source doc: .ai/specs/2026-12-12-crm-advanced-filter-sql-measurement.md (design PR #12360)
Issue: #12231
Status: complete

## Goal and scope

Measure actual request SQL for the People, Companies and Deals list handlers before and after #12218. Add only a PostgreSQL-backed verification harness and reproducible evidence; preserve production contracts and behavior. Use existing disposable PostgreSQL/Jest patterns. No browser, new dependency or production migration is required.

## Implementation Plan

1. Add the self-contained handler integration harness with real ORM/query engines and deterministic fixtures, paging and encrypted exclusion.
2. Run identical baseline/fixed measurements and publish SQL counts with content/total parity and all harness limits.
3. Run focused validation and obtain independent final review on the implementation head.

## Risks

Fixture/setup SQL must be excluded from measurement. Cache state must be comparable. Handler integration excludes dispatcher/network overhead. Full monorepo validation is outside the user-requested lean gate; run only relevant tests and scoped type validation.

## Progress

PR: #12361

- [x] Step 1: PostgreSQL handler integration measurement.
- [x] Step 2: Baseline/fixed evidence and fixture parity.
- [x] Step 3: Focused validation and independent final review.

## Verification evidence

- Runner: local. New PostgreSQL suite passed three tests on the implementation checkout, exact baseline `a9780c057ac54d1396e75c2facab682845ed22eb`, and exact fixed `afbd7db7eff1d1236f3bcfcfdc5dfe9de489dc73`.
- All 24 ordered page-ID and total comparisons match; three warm samples per page have identical counts. Full counts and limits: `.ai/qa/performance/2026-12-12-crm-advanced-filter-sql.md`.
- Core package build, lessons catalog and diff whitespace validation passed. Independent reviewer reran the three PostgreSQL cases and approved the corrected implementation at `00bfa0f58e2b3498d4f722b390c2f3513bc51fe5`.
- Scoped Core typecheck was attempted and failed on existing workspace-resolution/generated-declaration gaps (for example `@open-mercato/shared/lib/db/runtime` and `#generated/entities.ids.generated`); this branch changes no production TypeScript. The test-only source is excluded by the Core runtime tsconfig. No full-repository checks were run under the lean policy.
- Historical comparison prose corrected to match recorded samples: Companies 7→3, People 8→4, Deals 9→5. A later Company relationship-type decoration makes the current-branch count 4; it is explicitly separated from the historical comparison.
- Final completion commit updates this tracking record only; executable test and historical measurement JSON remain unchanged. No merge or hosted-CI success is claimed.
