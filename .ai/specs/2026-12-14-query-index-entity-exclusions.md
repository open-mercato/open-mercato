# Query index entity exclusions

## TLDR

Operators can exclude exact entity types from the query index and its PostgreSQL search tokens. The setting is optional and empty by default.

## Problem statement

An operator can currently exclude individual fields from tokenization, but a rebuild can still copy an entity's full row into `entity_indexes.doc`. Deployments that already query a payload-bearing entity through its owner module need a way to avoid storing that extra projection. [Issue #5583](https://github.com/open-mercato/open-mercato/issues/5583)

## Proposed solution

`OM_QUERY_INDEX_ENTITY_BLOCKLIST` accepts a comma-separated list of exact `module:entity` identifiers. The query index skips these entities during new projection writes, single and bulk rebuilds, and token replacement. If an ordinary write revisits a record of a blocked type, the existing missing-document path deletes its projection and tokens in the record's resolved scope. That path continues to resolve scope from the source when necessary.

## Architecture

- Keep the predicate in the query-index module. Reuse it before projection assembly and batch persistence, before CLI and worker rebuilds read source records, and in the token writer's existing excluded-type branch.
- Log a blocked rebuild once per entity per process. Preserve existing job boundaries and keep explicit scoped purge available for existing projections.
- Out of scope are schema changes, new commands, changes to full-text or vector strategies, and automatic removal of pre-existing index rows for records that are never revisited.

## Data models and API contracts

The existing projection and token tables, public route schemas, and event scopes stay in place. The setting controls derived index writes. It leaves the source records and their authorization unchanged.

## Migration & Backward Compatibility

Set the same value wherever query-index work runs. An empty value preserves existing behavior. Choosing a type that backs projected list fields, filters, or token search can reduce those capabilities. Use the existing scoped `query_index purge` operation for old projection rows where needed. Existing token rows for a record are removed through the existing per-record maintenance path when that record is revisited. Removing an ID from the setting and using existing rebuild commands restores indexing.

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

## Implementation Plan

1. Add the exact-match configuration predicate and use the existing scoped delete path when normal writes encounter a blocked type.
2. Skip blocked types at the reindex and rebuild entry points and in batch persistence. Extend the token writer's existing exclusion rule.
3. Test exact matching, the default path, skipped scans, and scoped removal for an ordinary write. Exercise real query-index entry points against disposable PostgreSQL using synthetic entities and cleanup. Document the option and its cleanup limits.

## Final Compliance Report

No schema or public route change is proposed. Implementation readiness requires focused indexer, rebuild, and token coverage with the existing scope checks left in place.

## Changelog

- 2026-12-14 — Proposed query-index entity exclusions.
