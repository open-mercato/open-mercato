# Query index entity exclusions

## TLDR

Query-index exclusions ship with a built-in default set (`DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES`, 32 verified high-churn join, log, append-only price history, webhook, token, cursor, and `customers:customer_interaction` entities). `OM_QUERY_INDEX_ENTITY_BLOCKLIST` applies **additively** on top of those defaults and supports `-module:entity` opt-out syntax so operators can re-enable individual default-excluded entities without wiping the rest of the default list.

## Overview

This design originated in [PR #12516](https://github.com/open-mercato/open-mercato/pull/12516), for [issue #5583](https://github.com/open-mercato/open-mercato/issues/5583). The initial runtime implementation merged through [PR #12518](https://github.com/open-mercato/open-mercato/pull/12518) at `0920ce4f5a2e5a421788962c11de02c5bf6b00dc` on 2026-12-14, and #13462 ([PR #13467](https://github.com/open-mercato/open-mercato/pull/13467)) added unified exclusion enforcement across status, coverage warmup, subscribers, and `search-tokens:purge --excluded`. [Issue #14330](https://github.com/open-mercato/open-mercato/issues/14330) ([PR #14332](https://github.com/open-mercato/open-mercato/pull/14332)) extends this design by replacing the empty default with a verified `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` set (31 entities, extended to 32 with `catalog:catalog_price_history_entry` in [issue #14359](https://github.com/open-mercato/open-mercato/issues/14359)) and making `OM_QUERY_INDEX_ENTITY_BLOCKLIST` additive with `-module:entity` opt-out syntax. Deployment has not been verified, so it remains outside `implemented/`.

## Problem statement

Before this option, an operator could exclude individual fields from tokenization, but a rebuild could still copy an entity's full row into `entity_indexes.doc`. Deployments that already query a payload-bearing entity through its owner module need a way to avoid storing that extra projection. [Issue #5583](https://github.com/open-mercato/open-mercato/issues/5583)

## Proposed solution

`packages/core/src/modules/query_index/lib/entity-exclusions.ts` defines and exports `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` (32 verified join, log, append-only price history, webhook, token, cursor, and interaction entities, including `customers:customer_interaction` and `catalog:catalog_price_history_entry`). `OM_QUERY_INDEX_ENTITY_BLOCKLIST` accepts a comma-separated list of exact `module:entity` or `-module:entity` entries applied **additively, left-to-right** (last entry wins) on top of a copy of `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES`:

- Plain `module:entity` adds that entity to the active exclusion set without dropping built-in defaults.
- `-module:entity` strips the leading `-`, trims, and deletes that entity from the active exclusion set (opting a default-excluded entity back into indexing).
- Entries are trimmed, empty entries and bare `-` are ignored, and matching uses literal set membership (no wildcard or prefix expansion). A typo is not rejected by this predicate; it can leave the intended entity indexed.
- `RESERVED_SYSTEM_ENTITY_TYPES` remain unconditional and cannot be opted back in via `-module:entity`.

The query index skips excluded entities during new projection writes, single and bulk rebuilds, status listing, coverage warmup/refresh, and token replacement. When ordinary index maintenance revisits a blocked record, the existing missing-document path removes its projection and requests token cleanup in the record's resolved scope. Scope resolution still uses source metadata/rows when necessary; exclusion does not permit unscoped deletion. Token maintenance can fail or be deferred, so revisiting a record is not proof that all derived data has been erased.

## Architecture

- Keep the predicate in the query-index module. Reuse it before projection assembly and batch persistence, before CLI and worker rebuilds read source records, and in the token writer's existing excluded-type branch.
- Log a blocked rebuild once per entity per process. Preserve existing job boundaries and keep explicit scoped purge available for existing projections.
- Out of scope are schema changes, new commands, changes to full-text or vector strategies, and automatic removal of pre-existing index rows for records that are never revisited.

## Data Models

The existing `entity_indexes` projection and PostgreSQL search-token tables stay in place.

## API Contracts

Public route schemas and event scopes stay in place. The setting controls derived index writes. It leaves the source records and their authorization unchanged.

## Migration & Backward Compatibility

Set the same `OM_QUERY_INDEX_ENTITY_BLOCKLIST` value wherever query-index work runs (app, workers, CLI). Leaving the variable unset or empty activates the 32 built-in defaults in `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES`. For queries requesting custom-field or localized data on an excluded entity (notably `customers:customer_interaction`), the existing hybrid query engine treats the entity as having no index rows and uses `BasicQueryEngine` fallback (encrypted `cf:*` `ilike` queries require opting back in). Automatic reindex scheduling is also skipped for blocked types. Token search for a blocked type may return fewer matches.

Operators who rely on indexed `cf:*` queries for a default-excluded entity can opt back in across all processes with `-module:entity` (for example `OM_QUERY_INDEX_ENTITY_BLOCKLIST=-customers:customer_interaction`) and run `mercato query_index rebuild --entity <entityId> --global` to repopulate projections and search tokens. The source records are never deleted by this option.

To reclaim historical space on existing installations without destructive database migrations, run `mercato query_index search-tokens:purge --excluded --include-index --tenant <tenantId>` (or `--all-tenants` in a classified maintenance context), which automatically resolves the effective default + env exclusion set plus reserved `query_index:*` types. Follow with `VACUUM FULL search_tokens; VACUUM FULL entity_indexes;` and plain `VACUUM search_tokens; VACUUM entity_indexes; ANALYZE;` to reclaim physical storage and repopulate PostgreSQL's Visibility Map. The scoped `mercato query_index purge --entity <entityId> --tenant <tenantId> --org <organizationId>` command also remains available for projection-only cleanup (omitting `--org` targets only null-organization rows).

## Risks & Impact Review

| Scenario / severity | Affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Mistyped ID fails to exclude the intended entity (high for sensitive payloads) | Derived projection/token storage | Verify exact registered IDs; the predicate does not validate names or expand wildcards. | A misspelled ID is silently unmatched. |
| Processes disagree about exclusions (high) | App, workers, CLI | Set the same value wherever query-index work runs. | A process with old configuration can continue writing derived rows. |
| Historical rows or failed/deferred token cleanup survive (high) | Existing projections and tokens | Separate scoped projection purge from successful per-record token cleanup; inspect maintenance errors. | Configuration is not erasure, and purge does not clear historical tokens. |
| Blocked token matches decrease or basic fallback costs more (medium) | Search results and query latency | Verify affected list/filter/sort/search paths before operator rollout. | No latency benchmark or runtime rollout is established by this document. |

## Resolved assumptions (autonomous defaults)

- Ship a built-in default exclusion set (`DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES`, 32 verified high-churn join, log, append-only price history, webhook, token, cursor, and `customers:customer_interaction` entities), superseding the original empty-default assumption (#14330, #14359).
- Make `OM_QUERY_INDEX_ENTITY_BLOCKLIST` additive on top of defaults with `-module:entity` opt-out syntax applied left-to-right (last entry wins), so setting an extra exclusion never accidentally drops defaults.
- Retain the platform's separate unconditional reserved-entity safeguards (`RESERVED_SYSTEM_ENTITY_TYPES`) and audit-log token exclusions (`TOKEN_EXCLUDED_ENTITY_TYPES`).
- Keep historical row reclamation as an explicit CLI operation (`search-tokens:purge --excluded --include-index`) rather than destructive deletes inside automatic database migrations.
- Keep full-text and vector behavior outside this option because this issue concerns the query-index projection and its tokens.

## Implementation Plan (historical)

These steps describe the design delivered by #12518, not new implementation work for this documentation change.

1. Add the exact-match configuration predicate and use the existing scoped delete path when normal writes encounter a blocked type.
2. Skip blocked types at the reindex and rebuild entry points and in batch persistence. Extend the token writer's existing exclusion rule.
3. Test exact matching, the default path, skipped scans, and scoped removal for an ordinary write. Exercise real query-index entry points against disposable PostgreSQL using synthetic entities and cleanup. Document the option and its cleanup limits.

## Existing implementation and coverage

The operator reference is [JSONB indexing layer — entity exclusions](../../apps/docs/docs/framework/database/query-index.mdx#exclude-entity-types-from-the-query-index); it owns operational instructions. These references ground this design without duplicating implementation:

| Behavior | Current source | Existing coverage inspected |
| --- | --- | --- |
| 32 built-in defaults; additive env + `-module:entity` opt-out (left-to-right); no source scan for excluded reindex | [Predicate](../../packages/core/src/modules/query_index/lib/entity-exclusions.ts) and [reindexer](../../packages/core/src/modules/query_index/lib/reindexer.ts) | [Exclusion & purge tests](../../packages/core/src/modules/query_index/__tests__/entity-exclusion-and-purge.test.ts) and [Entity guard tests](../../packages/core/src/modules/query_index/__tests__/reindexer-entity-guard.test.ts) |
| Projection/token cleanup stays within entity, record, tenant and organization; blocked batch inserts nothing | [Indexer](../../packages/core/src/modules/query_index/lib/indexer.ts) and [batch writer](../../packages/core/src/modules/query_index/lib/batch.ts) | [PostgreSQL orphan-token tests](../../packages/core/src/modules/query_index/__tests__/stale-orphan-tokens.pg.test.ts) |
| Blocked types report no index rows and do not schedule automatic reindex | [Hybrid engine](../../packages/core/src/modules/query_index/lib/engine.ts) | [Index presence tests](../../packages/core/src/modules/query_index/__tests__/index-any-rows.test.ts) and [auto-reindex tests](../../packages/core/src/modules/query_index/__tests__/auto-reindex-debounce.test.ts) |
| CLI skips blocked rebuild/reindex entries; projection purge remains distinct | [CLI](../../packages/core/src/modules/query_index/cli.ts), [purge subscriber](../../packages/core/src/modules/query_index/subscribers/purge.ts) and [purge helper](../../packages/core/src/modules/query_index/lib/purge.ts) | Static source comparison with the operator reference; no CLI operation executed |

These tests were read for traceability, not rerun by this documentation change. There are no new API/UI paths or executable changes to cover here. Runtime regression/security QA is separate.

## Provenance

- Original design commit: [`641f01dbea2512fbae85ab6abea5c2288341a2ad`](https://github.com/open-mercato/open-mercato/commit/641f01dbea2512fbae85ab6abea5c2288341a2ad), authored by `open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>` on 2026-12-14 at 11:45:08 UTC. Its original author/date and source SHA are preserved in the carried commit; the source has no `Co-authored-by` trailers.
- [pkarw's approval on 2026-12-15](https://github.com/open-mercato/open-mercato/pull/12516#pullrequestreview-6347667006) applies to that exact source head. It is historical review provenance, not approval of this reconciliation or evidence of deployment.
- Issue #5583 and implementation #12518 remain the originating request and delivered-runtime references. This documentation change does not reopen the issue or replay implementation; source PR disposition and independent replacement approval are separate maintainer actions.

## Final Compliance Report

No schema, public route, event, ACL, CLI or runtime contract is changed by this documentation replacement. Runtime code and tests already exist on main; documentary review does not establish a fresh runtime test pass or deployment.

| Rule source | Result for this replacement |
| --- | --- |
| Root/specs AGENTS: scope, naming, lifecycle | One original dated OSS spec plus its own execution plan; no move to `implemented/` without deployment evidence. |
| BACKWARD_COMPATIBILITY.md | No executable surface changes; existing setting, tables, scopes and commands retained. |
| Spec review: correctness, risks, testability | Current code/test/doc links, concrete residual risks and scoped cleanup limits above. |
| QA and approval provenance | Markdown parsing/link checks are documentation QA; existing test inspection and old approval establish neither a new runtime test pass nor independent replacement approval. |
| UI, new entities, money, migrations | No affected surface; no UI prototype or new API/UI integration paths in this replacement. |

## Changelog

- 2026-12-14 — Proposed query-index entity exclusions.
- 2026-12-16 — Reconciled merged implementation status, historical plan, exact-match pitfalls, query fallback, scoped cleanup limits, existing coverage and original author/review provenance; retained the original design path.
- 2026-12-25 — Extended with built-in 31-entity `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES`, additive `OM_QUERY_INDEX_ENTITY_BLOCKLIST` semantics, `-module:entity` opt-out syntax, and `search-tokens:purge --excluded --include-index` reclamation guidance (#14330, PR #14332).
- 2026-12-25 — Added `catalog:catalog_price_history_entry` to `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` (32 built-in defaults) to avoid indexing append-only price history entries (#14359).
