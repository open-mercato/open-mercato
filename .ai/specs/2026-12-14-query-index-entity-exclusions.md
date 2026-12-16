# Query index entity exclusions

## TLDR

Operators can exclude exact entity types from the query index and its PostgreSQL search tokens. The setting is optional and empty by default.

## Overview

This design originated in [PR #12516](https://github.com/open-mercato/open-mercato/pull/12516), for [issue #5583](https://github.com/open-mercato/open-mercato/issues/5583). Runtime implementation merged through [PR #12518](https://github.com/open-mercato/open-mercato/pull/12518) at `0920ce4f5a2e5a421788962c11de02c5bf6b00dc` on 2026-12-14. This document preserves the design and reconciles it with current code; it introduces no runtime changes. Deployment has not been verified, so it remains outside `implemented/`.

## Problem statement

Before this option, an operator could exclude individual fields from tokenization, but a rebuild could still copy an entity's full row into `entity_indexes.doc`. Deployments that already query a payload-bearing entity through its owner module need a way to avoid storing that extra projection. [Issue #5583](https://github.com/open-mercato/open-mercato/issues/5583)

## Proposed solution

`OM_QUERY_INDEX_ENTITY_BLOCKLIST` accepts a comma-separated list of exact `module:entity` identifiers. The query index skips these entities during new projection writes, single and bulk rebuilds, and token replacement. When ordinary index maintenance revisits a blocked record, the existing missing-document path removes its projection and requests token cleanup in the record's resolved scope. Scope resolution still uses source metadata/rows when necessary; exclusion does not permit unscoped deletion. Token maintenance can fail or be deferred, so revisiting a record is not proof that all derived data has been erased.

## Architecture

- Keep the predicate in the query-index module. Reuse it before projection assembly and batch persistence, before CLI and worker rebuilds read source records, and in the token writer's existing excluded-type branch.
- Log a blocked rebuild once per entity per process. Preserve existing job boundaries and keep explicit scoped purge available for existing projections.
- Out of scope are schema changes, new commands, changes to full-text or vector strategies, and automatic removal of pre-existing index rows for records that are never revisited.

## Data models and API contracts

The existing projection and token tables, public route schemas, and event scopes stay in place. The setting controls derived index writes. It leaves the source records and their authorization unchanged.

## Migration & Backward Compatibility

Set the same value wherever query-index work runs. An empty value preserves existing behavior. Token search for a blocked type may return fewer matches. Use the existing scoped `mercato query_index purge --entity <entityId> --tenant <tenantId> --org <organizationId>` operation for old projection rows where needed. For organization-scoped entities, run it once per organization: omitting `--org` targets null-organization rows, not every organization. That purge removes projections, not search tokens. Historical tokens need successful per-record maintenance; the configuration itself does not scan or clear stored rows. Removing an ID from the setting and using existing rebuild commands restores indexing.

## Risks & Impact Review

| Risk | Mitigation |
| --- | --- |
| A broad or mistyped setting hides an unintended entity | Match exact identifiers and default to an empty list. |
| Different processes disagree about an exclusion | Document that the application, workers, and CLI must use the same setting. |
| Historical derived rows survive a configuration change | Document the difference between stopping writes and cleaning stored rows. Use the established scoped deletion path for revisited records. |

## Resolved assumptions (autonomous defaults)

- Leave the opt-in list empty by default so existing deployments retain their current search behavior.
- Retain the platform's separate unconditional reserved-entity safeguards.
- Keep full-text and vector behavior outside this option because this issue concerns the query-index projection and its tokens.

## Implementation Plan (historical)

These steps describe the design delivered by #12518, not new implementation work for this documentation change.

1. Add the exact-match configuration predicate and use the existing scoped delete path when normal writes encounter a blocked type.
2. Skip blocked types at the reindex and rebuild entry points and in batch persistence. Extend the token writer's existing exclusion rule.
3. Test exact matching, the default path, skipped scans, and scoped removal for an ordinary write. Exercise real query-index entry points against disposable PostgreSQL using synthetic entities and cleanup. Document the option and its cleanup limits.

## Final Compliance Report

No schema, public route, event, ACL, CLI or runtime contract is changed by this documentation replacement. Runtime code and tests already exist on main; documentary review does not establish a fresh runtime test pass or deployment.

## Changelog

- 2026-12-14 — Proposed query-index entity exclusions.
- 2026-12-16 — Reconciled merged implementation status, historical plan and scoped cleanup limits; retained the original design path.
