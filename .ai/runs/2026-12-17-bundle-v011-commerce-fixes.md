# Execution Plan: Bundle v0.11.x Commerce Fixes

- **Goal:** Bundle 6 open `backport release/v0.11.x` commerce bug-fix PRs (`#12892`, `#12895`, `#12897`, `#12903`, `#12912`, `#12942`) onto `main`, fixing all outstanding review defects (including `#12942`'s major & minor findings and `#12892`'s stale spec changelog), skipping `#12902` which already merged on `origin/main` (`8a4c9e4c9d`).
- **Branch:** `fix/bundle-v011-commerce-fixes`
- **Base:** `main`
- **Required backport labels:** `backport release/v0.11.x`
- **QA port:** `3103`

## Scope

Included PRs (6):
1. `#12892` — `fix(catalog): keep Omnibus history scoped to each price kind` (`Closes #12691`; verify `3325506bc5` fix for `catalogOmnibusService.ts:608` blocker and sync stale spec changelog line)
2. `#12895` — `fix(promotions): consume distinct vouchers from the same batch` (`Closes #11499`; verify `30a1f056f7` fix for `code-service.ts:435` blocker)
3. `#12897` — `fix(catalog): keep variant price inputs inside their columns` (`Closes #11807`)
4. `#12903` — `fix(promotions): accept typed tags in list filters` (`Closes #11806`; verify comma-tag guard and live integration test)
5. `#12912` — `fix(sales): isolate quote CC edits from document updates` (`Closes #11002`)
6. `#12942` — `fix(payment_gateways): surface manual operations requiring reconciliation` (`Closes #8276`; fix `@haxiorz` major on `gateway-service.ts:384` by exposing durable reconciliation operations in scoped transaction detail + UI alert, and minor on `gateway-service.ts:389` by localizing `payment_gateways.manual_result_not_applied` in Gateway logs across all 5 locales)

Skipped PRs (1):
- `#12902` (`Closes #11001`) — already merged into `main` at `8a4c9e4c9d` (`2026-12-17T13:05:37Z`).

Non-goals:
- No changes to design-system governance files.
- No unrelated refactors outside the 6 PRs and their review defect fixes.

## Risks

- `packages/ui/src/backend/FilterOverlay.tsx` (`#12903`) adds an opt-in `allowCustomValues?: boolean` prop (additive-only, defaults to `false`).
- `packages/core/src/modules/payment_gateways/` (`#12942`) touches payment settlement reconciliation; must preserve strict tenant/organization scoping, never expose private `__*` operation metadata keys, and keep API changes additive-only (`reconciliationOperations`).

## Implementation Plan

### Phase 1: Catalog & Promotions Fixes
- 1.1 Port `#12892` (Omnibus preview scoped per price kind) and align spec changelog wording
- 1.2 Port `#12897` (variant price input column containment)
- 1.3 Port `#12895` (distinct dynamic voucher replay identity)
- 1.4 Port `#12903` (typed tag filter in promotions + FilterOverlay opt-in)

### Phase 2: Sales & Payment Gateways Fixes
- 2.1 Port `#12912` (isolate quote CC edits in QuoteSendDialog)
- 2.2 Port `#12942` and fix `@haxiorz` major (durable reconciliation operations in scoped transaction detail & UI) and minor (localized gateway log warning by code)

### Phase 3: Validation, Review & Browser QA
- 3.1 Run targeted Jest, typecheck, lint/DS, and i18n checks
- 3.2 Normalize PR labels (including `backport release/v0.11.x`), close superseded PRs
- 3.3 Run 2-3 rounds of `om-auto-review-pr --autofix` and headless browser QA (`om-auto-qa-pr`) on port `3103`

## Progress

PR: #12981

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Catalog & Promotions Fixes

- [x] 1.1 Port #12892 (Omnibus preview scoped per price kind) and align spec changelog — a5dfc7ec93
- [x] 1.2 Port #12897 (variant price input column containment) — 870b52bfed
- [x] 1.3 Port #12895 (distinct dynamic voucher replay identity) — e196e8b65e
- [x] 1.4 Port #12903 (typed tag filter in promotions + FilterOverlay opt-in) — 10adec7984

### Phase 2: Sales & Payment Gateways Fixes

- [x] 2.1 Port #12912 (isolate quote CC edits in QuoteSendDialog) — 863db198c1
- [x] 2.2 Port #12942 and fix reconciliation detail exposure and localized gateway log warning — bd610463ca

### Phase 3: Validation, Review & Browser QA

- [x] 3.1 Run targeted Jest, typecheck, lint/DS, and i18n checks — 3d21fcd814
- [x] 3.2 Normalize PR labels and close superseded PRs — 3d21fcd814
- [x] 3.3 Run review and browser QA rounds on port 3103 — 2e2bbf8781
