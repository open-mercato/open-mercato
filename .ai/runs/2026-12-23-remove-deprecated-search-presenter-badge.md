# Execution Plan: Remove Deprecated Search & Vector Presenter `badge`

- **Date:** 2026-12-23
- **Branch:** `feat/remove-deprecated-search-presenter-badge`
- **Base branch:** `main`
- **Source doc:** `.ai/specs/2026-08-28-search-presenter-badge-deprecation.md`
- **Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Remove the deprecated, unrendered `badge` field from `SearchResultPresenter` (`@open-mercato/shared/modules/search`) and `VectorResultPresenter` (`@open-mercato/shared/modules/vector`) (`earliest-removal=0.11.0`, now past release `v0.11.0` on `0.12.0` `main`), clean up all in-repo search/vector presenter producers, utilities, tests, docs, and unused `*.search.badge.*` i18n keys, ensure all affected producers have `search.entityType.*` keys, and add the removal upgrade note in `upgrade-notes/unreleased/`.

## Scope

- **Core contract types:** `packages/shared/src/modules/search.ts` (`SearchResultPresenter`), `packages/shared/src/modules/vector.ts` (`VectorResultPresenter`).
- **Search package:** `packages/search/src/lib/fallback-presenter.ts`, `packages/search/src/strategies/vector.strategy.ts`, `packages/search/src/vector/services/vector-index.service.ts`, `packages/search/src/modules/search/api/openapi.ts`, and `packages/search` unit tests.
- **Module `search.ts` producers & tests:** `attachments`, `catalog`, `customer_accounts`, `customers`, `messages`, `planner`, `resources`, `sales`, `staff`, `wms`, plus `warranty_claims/__tests__/search.test.ts`.
- **i18n:**
  - Add missing `search.entityType.*` keys across all 5 locales (`de`, `en`, `es`, `ko`, `pl`) for the 9 producers whose `badge` is removed (`attachments:attachment_document_section`, `catalog:catalog_service`, `staff:staff_time_{project,task,report,tag,entry}`, `wms:asn`, `wms:putaway_task`).
  - Remove the 8 `*.search.badge.*` keys made unused by removing `badge:` (`attachments.search.badge.section`, `customer_accounts.search.badge.{customerRole,customerUser}`, `customers.search.badge.{activity,company,deal,person}`, `messages.search.badge.message`) across all 5 locales and refresh `scripts/i18n-baseline.json`.
  - Retain `*.search.badge.*` keys still actively used as title fallbacks/prefixes (`catalog`, `documents`, `ecommerce`, `eudr.search.badge.submission`, `planner.search.badge.availabilityRuleSet`, `resources.search.badge.{resource,resourceType}`, `sales`, `staff`, `wms`).
- **Docs, guides, spec, and upgrade note:** `packages/search/AGENTS.md`, `packages/search/agentic/standalone-guide.md`, `packages/create-app/agentic/shared/ai/skills/om-module-scaffold/references/module-surfaces.md`, `packages/create-app/src/lib/context-guidance-contracts.test.ts`, `.ai/specs/2026-08-28-search-presenter-badge-deprecation.md`, and `upgrade-notes/unreleased/2026-12-23-remove-search-presenter-badge.md`.

## Non-goals

- Do NOT drop the `result_badge` database column, vector-store adapter storage plumbing (`packages/vector-store-*`), `VectorIndexEntry.resultBadge`, or encryption/rotation maps (`packages/search/src/modules/search/encryption.ts`, `packages/core/src/modules/entities/lib/rotation-stock-maps.ts`) — DB column retirement requires its own migration assessment per `.ai/specs/2026-08-28-search-presenter-badge-deprecation.md` § Removal plan step 4 and `BACKWARD_COMPATIBILITY.md` § 8.
- Do NOT touch unrelated deprecations handled in parallel PRs (core/telemetry helpers, `scheduler-trigger-*`, `newrelic.js`, `configs`/`ui` upgrade-actions, `workflows` `executionTimeMs`).
- Do NOT touch unrelated pre-existing orphan `*.search.badge.*` keys outside the modules modified here.

## Risks

- Downstream custom modules that still set `presenter.badge` will fail TypeScript typecheck on upgrade to `0.12.0`; mitigated by the `0.9.x`/`0.10.0` deprecation window (`earliest-removal=0.11.0`) and the new removal upgrade-note fragment in `upgrade-notes/unreleased/`.
- `scripts/i18n-baseline.json` must stay synchronized with removed/added i18n keys so `yarn i18n:check-values --baseline` remains green.

## Progress

PR: #14131

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core types and search package

- [x] 1.1 Remove `badge` from `SearchResultPresenter` and `VectorResultPresenter` — ae50fcbd77e
- [x] 1.2 Remove `badge` from `packages/search` runtime utilities, OpenAPI schema, and unit tests — 3b57c4e549e

### Phase 2: Module search configs and i18n

- [x] 2.1 Remove `badge` from module `search.ts` presenters and update module search tests — bad221e4546
- [x] 2.2 Add missing `search.entityType.*` keys, remove newly unused `*.search.badge.*` keys, and update i18n baseline — 7ec689d4bb8

### Phase 3: Docs, spec, and upgrade note

- [x] 3.1 Update docs, agent guides, spec status, and add removal upgrade-note fragment — 220d850f237

### Phase 4: Validation

- [x] 4.1 Run deprecation check, i18n checks, package builds, typecheck, and tests — verified (local mode)
