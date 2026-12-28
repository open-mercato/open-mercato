# Query index cleanup after hard deletes

## TLDR

Provide a scoped, transaction-aware cleanup helper for known deleted records and rebuild missing coverage snapshots from stored records.

## Overview

Retention code that deletes rows directly can use the IDs and scope returned by its database mutation. The query index owns cleanup of the corresponding projections and search tokens. Issue #8635 tracks the change.

## Problem statement

A caller that already deleted source rows needs an exact-scope cleanup operation that does not resolve scope from those rows. Separately, a coverage delta is a change to an existing baseline. Using it to create a snapshot can produce a fresh, apparently complete count for a partially indexed scope.

## Proposed solution

- Delete projections and tokens for the supplied entity type, IDs, tenant, and organization. Use strict NULL matching for projection and token scope. Duplicate IDs and retries are safe. Empty input does no database work.
- Invalidate coverage for active and inclusive rows in the exact scope and its enclosing aggregate scopes. Both legacy NULL organization rows and placeholder rows count as organization-wide snapshots.
- Preserve atomic increments and legacy snapshot handling for existing coverage. Recount a missing baseline on the same executor, using the existing source and projection count logic without applying the triggering delta again.

## Architecture

Reuse Kysely transactions and the active search-token provider, including during shadow storage. Join an explicit or ambient transaction. Open a transaction when a caller invokes cleanup independently. Delete projections before tokens to preserve the index write lock order. Callers should run cleanup after the source delete inside the same transaction.

## Data models

The existing projection, token and coverage tables support the change. The cleanup uses the IDs and exact scope supplied by the caller.

## API contracts

Add server-side `purgeIndexedRecords(em, { entityType, recordIds, tenantId, organizationId, trx? })` through a dedicated core query-index import. Callers must supply both scope keys explicitly. Either can be NULL for an actual NULL scope. The helper is for trusted server-side code with scope established before deletion.

## Migration & Backward Compatibility

Existing exports, events, HTTP routes, jobs, subscriptions, configuration, tables and CLI signatures are preserved. No migration or dependency installation is required for consumers. Callers opt in to the helper. Normal mutation paths continue to use their existing index lifecycle.

## Risks & Impact Review

| Risk | Severity | Mitigation |
| --- | --- | --- |
| Removing derived rows from a different scope | High | Apply the entity-type, ID, tenant and organization predicates to every derived row deletion. |
| Partial cleanup or token provider failure | High | Use a shared transaction and propagate failures so callers can roll back and retry. |
| Coverage overstates progress after a missing baseline | Medium | Recount source and projection rows using the same executor and preserve the existing reader fallback while snapshots are absent. |
| Caller has only IDs without trustworthy scope | Medium | Require explicit scope. The caller must pass the scope recorded by the deletion. |

## Resolved assumptions (autonomous defaults)

The cleanup targets the query index projection and token stores. Callers own source changes and the lifecycle of other derived systems. Coverage is reconstructed on demand after invalidation. An already-running reindex uses the existing index lifecycle and reconciliation.

## Implementation Plan

1. Add the scoped helper and reuse the query-index token deletion and coverage primitives.
2. Replace missing-snapshot seeding with a recount, preserving existing stored-row adjustment behavior.
3. Validate cleanup scope, rollback, idempotency, and authoritative coverage with isolated PostgreSQL fixtures and the relevant query-index tests.

## Integration coverage

Exercise the exported helper with a synthetic entity in an isolated database. Check matching projections and orphan tokens, unrelated records and scopes, both coverage variants, rollback and retries. Exercise coverage initialization with known source and projection totals, and retain the existing accumulation and coverage diagnostic regressions. The change adds no HTTP or UI paths.

## Final Compliance Report

The design is additive, server-side, single-module and uses the existing storage and transaction primitives. The implementation PR records the validation results.

## Changelog

- 2026-12-18 — Specify known-record cleanup and missing coverage recounts for #8635.
