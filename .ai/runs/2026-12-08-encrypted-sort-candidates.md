# Encrypted sort candidate scans

Issue #11928 is the behavior-preserving first phase of #11486. The existing comparator optimization still leaves repeated field-name work and joins in the candidate scan.

## Scope

Retain the encrypted sort contract, including scope resolution, fallback order, configured limits, and page boundaries. Remove only redundant candidate work. Retain any join that affects filtering, sorting, or candidate cardinality.

## Validation and risks

Run focused encryption and query-engine suites, check equivalence in the supported scoped and unscoped cases, and measure candidate CPU and the relevant PostgreSQL plan on synthetic fixtures. Refer to #11486 for collected production-like numbers.

The PostgreSQL integration suite exercises the full Hybrid query with AES-encrypted rows, a joined custom-field predicate, tenant and organization isolation, and ascending and descending page boundaries with tied and null values.

## Measurements

The 75,253-row PostgreSQL fixture returned the same candidate multiset with both query shapes. In ten alternating warm executions per shape, the median was 456.0 ms with the index joins and 70.3 ms with the unused joins removed. The scoped profile table join remained in both plans.

In seven warmed decrypt batches of 75,000 rows per version, median process CPU was 1,370 ms before and 1,163 ms after. Both versions returned the same plaintext digest. The fixture used a derived test key and request-scoped policy memo, with the existing eight-way candidate concurrency.

## Progress

PR: #11930

### Phase 1: Implementation

- [x] 1.1 Remove redundant encryption field lookups. — a31962eed
- [x] 1.2 Skip unreferenced cardinality-preserving index joins in the candidate scan. — a31962eed

### Phase 2: Validation

- [x] 2.1 Verify parity and record before/after timings.

### Phase 3: Reconcile with main

- [x] 3.1 Adopt #11954's superseding implementation after merging `main`. That change builds the phase-1 candidate scan from the count shape whenever no `cf:` sort is present, which removes every unused index and profile join (a superset of 1.2), and its cached alias lookup and direct no-envelope return cover 1.1. This PR keeps the PostgreSQL integration test and the alias-precedence unit test as coverage of the merged implementation.
