# Encrypted sort candidate scans

Issue #11928 is the behavior-preserving first phase of #11486. The existing comparator optimization still leaves repeated field-name work and joins in the candidate scan.

## Scope

Retain the encrypted sort contract, including scope resolution, fallback order, configured limits, and page boundaries. Remove only redundant candidate work. Retain any join that affects filtering, sorting, or candidate cardinality.

## Validation and risks

Run focused encryption and query-engine suites, check equivalence in the supported scoped and unscoped cases, and measure candidate CPU and the relevant PostgreSQL plan on synthetic fixtures. Refer to #11486 for collected production-like numbers.

## Progress

### Phase 1: Implementation

- [ ] 1.1 Remove redundant encryption field lookups.
- [ ] 1.2 Skip unreferenced cardinality-preserving index joins in the candidate scan.

### Phase 2: Validation

- [ ] 2.1 Verify parity and record before/after timings.
