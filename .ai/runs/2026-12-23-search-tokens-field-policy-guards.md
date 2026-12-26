# Execution Plan: Search Tokens Field Policy & JSON/Numeric Guards

- **Branch:** `fix/search-tokens-field-policy-guards`
- **Owner:** `kmrosiek`
- **Created:** 2026-12-23

## Goal

Prevent `search_tokens` (and `entity_indexes.doc.search_text`) from indexing unwanted encrypted JSONB keys, explicitly excluded token fields, and PostgreSQL `numeric`/`decimal` strings, while preserving full backward compatibility with existing `fieldPolicy.excluded` / `fieldPolicy.searchable` external-provider semantics and adding a fast permanent CI guard.

## Scope

- **`packages/shared`**: Add optional `tokenExcluded?: string[]` and `jsonTokenPaths?: Record<string, readonly string[]>` to `SearchFieldPolicy`; expose them on `ResolvedEntitySearchFieldPolicy` with normalized field matching (`snake_case` + `camelCase` via `fieldNameCandidates` / lowercased exact match) plus reusable helpers for safe JSON object/array detection, path extraction, and decimal-string detection.
- **`packages/core/src/modules/query_index`**:
  - Honor `policy.tokenExcluded` in `search-tokens.ts` for **both** plaintext and encrypted fields (do not add to `isUnconditionallyNonIndexableSearchField` so live updates remove stale compact tokens).
  - Never tokenize raw JSON object strings (e.g. decrypted encrypted JSONB columns); extract only declared `jsonTokenPaths` values from both JSON strings (encryption ON) and JS objects (encryption OFF).
  - Skip pure PostgreSQL decimal strings (`/^[+-]?\d+\.\d+$/`, e.g. `"0.0000"`, `"23.00"`) without affecting document numbers, SKUs, phone numbers, or postal codes.
  - Apply the same exclusion/JSON/decimal guard to `collectAggregateSearchValues` in `document.ts`.
- **`packages/core/src/modules/sales/search.ts` & `packages/core/src/modules/phone_calls/search.ts`**:
  - `sales:sales_order` & `sales:sales_quote`: configure `jsonTokenPaths.customer_snapshot` (both canonical nested `customer.*` / `customer.personProfile.*` / `customer.companyProfile.*` / `contact.*` paths and legacy flat keys) and `tokenExcluded` for `totals_snapshot`, `shipping_method_snapshot`, `payment_method_snapshot`, `delivery_window_snapshot`, `billing_address_snapshot`, `shipping_address_snapshot`, `address_custom_values`, `metadata`.
  - `sales:sales_order_line`, `sales:sales_quote_line`, `sales:sales_invoice_line`, `sales:sales_credit_memo_line`, `sales:sales_document_address`: declare `tokenExcluded` for technical snapshot/config/metadata/custom_values columns.
  - `phone_calls:phone_call`: declare `tokenExcluded` for `raw_snapshot` and `provider_facts`.
- **Docs**: Document `tokenExcluded` and `jsonTokenPaths` in `packages/search/AGENTS.md` (staying within `yarn agents:check-budget`).
- **Tests & CI**:
  - Unit tests in `packages/shared/src/lib/search/__tests__/` for policy resolution, JSON extraction, and decimal detection.
  - Contract/behavioral tests in `packages/core/src/modules/query_index/__tests__/search-tokens-field-policy.test.ts` verifying `tokenExcluded` (plaintext + encrypted), JSON key suppression, `jsonTokenPaths` (encrypted string + unencrypted object), and decimal vs code/phone/postal handling.
  - Fast static repo-wide CI guard in `scripts/__tests__/search-token-policy-audit.test.mjs` (runs unconditionally on every PR in `yarn test:scripts`) verifying that every encrypted structured field (`*_snapshot`, `metadata`, `configuration`, `payload`) on any entity declared in `search.ts` has an explicit `tokenExcluded` or `jsonTokenPaths` decision.

## Non-goals

- Changing existing `fieldPolicy.excluded` / `fieldPolicy.searchable` behavior (those govern external plaintext providers; changing them would break encrypted searchable columns such as `example:todo.notes`, `warranty_claims`, `eudr`).
- Altering DB schema, token storage tables, or running production reindex/VACUUM.
- Adding dummy `search.ts` entries for internal non-searchable tables (runtime default-deny already blocks raw JSON objects).

## Implementation Plan

### Phase 1: Shared policy contract & helpers
- Extend `SearchFieldPolicy` in `packages/shared/src/modules/search.ts` with `tokenExcluded` and `jsonTokenPaths`.
- Update `packages/shared/src/lib/search/fieldPolicy.ts` to resolve `tokenExcluded` and `jsonTokenPaths` and export helpers (`parseSearchJsonObjectOrArray`, `extractJsonTokenTexts`, `isNumericDecimalTokenValue`, `isTokenExcludedField`, `resolveJsonTokenPathsForField`).
- Add unit tests in `packages/shared/src/lib/search/__tests__/fieldPolicy.test.ts`.

### Phase 2: Query index tokenizer & aggregate guards
- Update `packages/core/src/modules/query_index/lib/search-tokens.ts` (`shouldIndexField`, `collectNormalizedSearchTokens`, `guardedFieldsOf`) to honor `tokenExcluded`, extract `jsonTokenPaths` from both JSON strings and JS objects, suppress unconfigured JSON objects, and skip decimal strings.
- Update `packages/core/src/modules/query_index/lib/document.ts` (`collectAggregateSearchValues`) to mirror the same guards.

### Phase 3: Module search configurations & docs
- Update `packages/core/src/modules/sales/search.ts` and `packages/core/src/modules/phone_calls/search.ts`.
- Update `packages/search/AGENTS.md` (and verify `yarn agents:check-budget`).

### Phase 4: Contract tests & repo-wide CI audit guard
- Add `packages/core/src/modules/query_index/__tests__/search-tokens-field-policy.test.ts`.
- Add `scripts/__tests__/search-token-policy-audit.test.mjs`.

## Risks

- **False positives on free-text fields starting with `{` or `[`**: Mitigated by requiring valid `JSON.parse` yielding a non-null plain object or array; invalid JSON falls back to regular text tokenization.
- **Unencrypted vs encrypted behavior drift**: Mitigated by applying `jsonTokenPaths` extraction to both JSON strings and already-parsed objects in `search-tokens.ts`.
- **Stale tokens on existing databases**: Live record updates delete old tokens because `tokenExcluded` is intentionally kept out of `isUnconditionallyNonIndexableSearchField`; existing bloated rows on Tier M require a one-time reindex/backfill + `VACUUM`.
- **Decimal filter false positives**: Restricted strictly to `/^[+-]?\d+\.\d+$/` (signed/unsigned decimals with one decimal point), preserving document numbers, SKUs, phone numbers, postal codes, and semver strings.

## Progress

PR: #14196

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared policy contract & helpers

- [x] 1.1 Add `tokenExcluded` and `jsonTokenPaths` to `SearchFieldPolicy`, `fieldPolicy.ts`, and unit tests — f180f53a687

### Phase 2: Query index tokenizer & aggregate guards

- [x] 2.1 Enforce `tokenExcluded`, JSON guards + `jsonTokenPaths`, and decimal filtering in `search-tokens.ts` and `document.ts` — f6929230bcd

### Phase 3: Module search configurations & docs

- [x] 3.1 Configure `sales/search.ts` and `phone_calls/search.ts` policies and update `packages/search/AGENTS.md` — 365113adc80

### Phase 4: Contract tests & repo-wide CI audit guard

- [x] 4.1 Add behavioral contract tests in `query_index` and static repo-wide CI guard in `scripts/__tests__/` — 8fed43f5295
- [x] Post-review fix: resolve `E.<module>.<entity>` references in static CI audit guard — 4ec222fcd4f
