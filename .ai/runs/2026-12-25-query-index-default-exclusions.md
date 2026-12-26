# Execution Plan: Default Query-Index Entity Exclusions with Additive Env & Opt-Out

- **Issue:** #14330
- **Branch:** `feat/query-index-default-exclusions`
- **Source doc:** `.ai/specs/2026-12-14-query-index-entity-exclusions.md`
- **Engine:** `om-auto-create-pr (steps: 5, --loop: no)`

## Goal

Add a built-in `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` set (31 verified high-churn join, log, token, cursor, and `customers:customer_interaction` entities) in `query_index` and make `OM_QUERY_INDEX_ENTITY_BLOCKLIST` additive on top of the defaults with `-module:entity` opt-out syntax.

## Scope

- `packages/core/src/modules/query_index/lib/entity-exclusions.ts`: export `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` (31 verified entity IDs grouped by category) and update `resolveExcludedQueryIndexEntitySet()` to start from defaults and apply comma-separated `OM_QUERY_INDEX_ENTITY_BLOCKLIST` entries left-to-right (`-module:entity` deletes, `module:entity` adds), keeping raw-env-string cache invalidation.
- `packages/core/src/modules/query_index/subscribers/reindex.ts`: clarify the `configured-entity-exclusion` refusal message so it reflects both built-in defaults and `OM_QUERY_INDEX_ENTITY_BLOCKLIST`.
- `packages/core/src/modules/query_index/__tests__/`: expand unit tests covering built-in defaults, additive env, `-module:entity` opt-out, left-to-right precedence, cache invalidation, `search-tokens:purge --excluded`, and audit existing tests that assume empty defaults or default indexing of the 31 entities (`reindexer-tenant-scope-guard.test.ts`, `search-field-blocklist.test.ts`, etc.).
- `apps/mercato/.env.example` & `packages/create-app/template/.env.example`: document defaults, additive semantics, and `-module:entity` opt-out; verify with `yarn template:sync`.
- `apps/docs/docs/framework/database/query-index.mdx`, `.ai/specs/2026-12-14-query-index-entity-exclusions.md`, and `upgrade-notes/unreleased/2026-12-25-query-index-default-exclusions.md`: document the 31 defaults, opt-back-in + `rebuild` recovery flow, encrypted custom-field `ilike` caveat on `customers:customer_interaction`, and space reclamation (`search-tokens:purge --excluded --include-index` + `VACUUM FULL` + plain `VACUUM`/`ANALYZE`).

## Non-goals

- Do not implement a dynamic "index only when custom fields / search exist" rule.
- Do not run destructive `DELETE` statements inside automatic database migrations.
- Do not modify `RESERVED_SYSTEM_ENTITY_TYPES` (reserved system tables remain unconditional and cannot be opted back in via `-entity`).
- Do not modify `TOKEN_EXCLUDED_ENTITY_TYPES` (`audit_logs:action_log` and `audit_logs:access_log` remain unconditionally excluded from `search_tokens`).

## Implementation Plan

### Phase 1: Core default exclusions & additive/opt-out parser

- **1.1** Export `DEFAULT_EXCLUDED_QUERY_INDEX_ENTITY_TYPES` (31 verified IDs) and update `resolveExcludedQueryIndexEntitySet()` in `packages/core/src/modules/query_index/lib/entity-exclusions.ts`; update the refusal log text in `packages/core/src/modules/query_index/subscribers/reindex.ts`.

### Phase 2: Unit tests and existing test audits

- **2.1** Add unit tests in `packages/core/src/modules/query_index/__tests__/` covering default exclusions, additive env, `-module:entity` opt-out, left-to-right precedence, cache invalidation, reserved-entity immutability, and `search-tokens:purge --excluded`.
- **2.2** Audit and update existing unit/integration tests that previously assumed empty defaults or default indexing of any of the 31 entities (such as `reindexer-tenant-scope-guard.test.ts` and `search-field-blocklist.test.ts`).

### Phase 3: Documentation, env examples, spec, and upgrade note

- **3.1** Update `apps/mercato/.env.example` and sync `packages/create-app/template/.env.example` via `yarn template:sync:fix`.
- **3.2** Update `apps/docs/docs/framework/database/query-index.mdx`, `.ai/specs/2026-12-14-query-index-entity-exclusions.md`, and add `upgrade-notes/unreleased/2026-12-25-query-index-default-exclusions.md`.

## Risks

- Existing tests in `query_index` or downstream modules may pick one of the 31 entities (e.g., `customers:customer_interaction`, `customers:customer_deal_person_link`) as a fixture expecting query-index or token generation by default — audit and fix affected tests while keeping real functional flows passing without opt-out.
- Existing deployments relying on indexed `cf:*` queries (especially encrypted `cf:*` `ilike`) on `customers:customer_interaction` will fall back to `BasicQueryEngine` unless they opt back in with `OM_QUERY_INDEX_ENTITY_BLOCKLIST=-customers:customer_interaction` + `rebuild`; mitigated via docs and upgrade note.

## Progress
PR: #14332

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core default exclusions & additive/opt-out parser

- [x] 1.1 Add default exclusion set and additive/opt-out parser in entity-exclusions.ts — 8ff7a3461ea

### Phase 2: Unit tests and existing test audits

- [x] 2.1 Add unit tests for default exclusions, additive env, opt-out syntax, and purge resolution — 7138f7533aa
- [x] 2.2 Audit and update existing tests assuming empty defaults or default indexing of excluded entities — 281cb59f086

### Phase 3: Documentation, env examples, spec, and upgrade note

- [x] 3.1 Update .env.example and sync create-app template — c8280306356
- [x] 3.2 Update query-index docs, spec, and add upgrade note fragment — 8dadf05e3ee
- [x] Post-review fix: clarify 31-entity default exclusion count phrasing in spec — 98fa04b8d19
