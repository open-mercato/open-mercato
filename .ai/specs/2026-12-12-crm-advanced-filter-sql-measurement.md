# CRM advanced-filter SQL measurement

## TLDR

Provide maintainers with reproducible PostgreSQL statement counts before and after the CRM advanced-filter pagination repair in #12218. Exercise the exported People, Companies and Deals list handlers with identical isolated fixtures, multiple pages and encrypted exclusion. This adds verification and evidence, without changing production behavior.

## Problem Statement

Issue #12231 requests actual SQL evidence. The existing route regression measures engine dispatches, which cannot establish database work. The merged fix removes a preliminary unpaginated ID scan; the measurement must distinguish that improvement from fixture setup and warm-cache differences.

## Resolved assumptions (autonomous defaults)

- Use a repository-native PostgreSQL-backed Jest handler integration suite, following existing `customers/api/people/__tests__/*pg.test.ts` patterns. Authentication and request-container creation may be supplied by the harness; route filtering, real ORM, query engines and SQL execution remain real.
- Compare the parent of merge commit `afbd7db7eff1d1236f3bcfcfdc5dfe9de489dc73` with that fixed commit. Copy the same test into each isolated checkout. Record exact revisions and identical fixture definitions.
- Count actual SQL emitted during one handler request using database instrumentation. Exclude schema, fixture insertion, warm-up and teardown. Report counts rather than claiming latency gains.

## Implementation Plan

1. Add an isolated PostgreSQL handler integration measurement for all three lists.
2. Run the identical suite against baseline and fixed revisions; publish reproducible counts and matching contents/totals.
3. Run focused validation and independent review, then open the implementation PR with the evidence linked.

## Proposed Solution

A test-owned PostgreSQL container holds only disposable CRM fixtures. The test invokes the existing GET handlers with a real scoped EntityManager and query engine. PostgreSQL client instrumentation counts submitted database statements in a request-only window. Deterministic record IDs and timestamps let baseline and fixed runs compare exactly despite separate databases.

## Architecture

Reuse MikroORM schema creation, existing CRM entities, query-index entities and PostgreSQL query engines. The harness replaces only framework entry plumbing (authenticated actor, organization scope and DI resolution) and encrypted-field metadata. Synthetic ciphertext-shaped values and real scoped tokens exercise exclusion without a KMS or decryption round trip. It exercises production route predicates, pagination, list transformation, association decoration and token-backed filtering. Report all mocked boundaries and the selected engine/storage mode alongside results.

## Data Models

No production entities or schema changes. The test creates a private database/container, inserts customer entities and profiles, deals, index rows and scoped search tokens, then closes the ORM and stops its container in teardown. Include matching records on multiple pages, a matching excluded term, and encrypted values with missing or wrong-scope token evidence. Fixture values are synthetic.

## API Contracts

Exercise `GET /api/customers/people`, `GET /api/customers/companies` and `GET /api/customers/deals` through their exported route handlers. Use existing serialized advanced-filter trees, deterministic sorting and pageSize at most 100. Assert expected item IDs and totals on each page. This is handler integration, not an end-to-end HTTP server measurement.

## Integration Coverage

Each route receives an ordinary advanced filter and an encrypted exclusion, with at least two result pages and an empty final page. The baseline and fixed runs must return the same ordered IDs and totals. Count SQL independently from the number of query-engine calls. Unit mocks alone do not satisfy this coverage. No UI path changes, so no browser coverage is introduced.

## Edge Cases and Failure Scenarios

Missing PostgreSQL prerequisites produce an explicit unavailable result, never fabricated measurements. A failed assertion invalidates that sample. Unavailable keys, ciphertext or tokens from another tenant/organization must not become positive exclusion matches. Teardown runs even if request validation fails.

## Risks and Impact Review

- Request fixtures or initialization may inflate counts: separate setup, warm-up, measured request and teardown phases.
- Engine caches can differ between revisions: measure the same warm-up policy and publish each sample.
- A lower count could hide changed behavior: assert ordered IDs and totals against deterministic expected results in both revisions.
- Handler integration omits network and dispatcher overhead: document that scope; do not claim end-to-end latency.
- Test containers consume shared resources: run one scoped suite and stop only the container this run owns.

## Migration & Backward Compatibility

No public API, event, entity, CLI, dependency, production configuration or credential policy changes. The measurement harness and report are additive developer verification artifacts. Removing them restores the prior test surface.

## Final Compliance Report

The scope is one measurement capability covering three existing CRM list paths. Fixtures are disposable and tenant/organization scoped. No monetary values are introduced. Existing ORM, query and token helpers remain authoritative. Runtime results and limits will be recorded in the implementation evidence.

## Changelog

- 2026-12-12: Initial autonomous design for #12231; production behavior unchanged.
