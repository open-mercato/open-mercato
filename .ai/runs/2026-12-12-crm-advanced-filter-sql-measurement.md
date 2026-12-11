# CRM advanced-filter SQL measurement

Source doc: .ai/specs/2026-12-12-crm-advanced-filter-sql-measurement.md (design PR #12360)
Issue: #12231
Status: in-progress

## Goal and scope

Measure actual request SQL for the People, Companies and Deals list handlers before and after #12218. Add only a PostgreSQL-backed verification harness and reproducible evidence; preserve production contracts and behavior. Use existing disposable PostgreSQL/Jest patterns. No browser, new dependency or production migration is required.

## Implementation Plan

1. Add the self-contained handler integration harness with real ORM/query engines and deterministic fixtures, paging and encrypted exclusion.
2. Run identical baseline/fixed measurements and publish SQL counts with content/total parity and all harness limits.
3. Run focused validation and obtain independent final review on the implementation head.

## Risks

Fixture/setup SQL must be excluded from measurement. Cache state must be comparable. Handler integration excludes dispatcher/network overhead. Full monorepo validation is outside the user-requested lean gate; run only relevant tests and scoped type validation.

## Progress

- [ ] Step 1: PostgreSQL handler integration measurement.
- [ ] Step 2: Baseline/fixed evidence and fixture parity.
- [ ] Step 3: Focused validation and independent final review.
