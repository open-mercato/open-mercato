# Execution plan — r5-ca4b-cart-admin-ui

**Date:** 2026-12-23
**Slug:** r5-ca4b-cart-admin-ui
**Branch:** feat/r5-ca4b-cart-admin-ui
**Base:** main (`5dd0b41a9d`)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.20 → 10.21)
**Plan card:** CA4b of .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md (not in the repo); wave-9 part `.ai/plans/wave9-parts/CA4b.md`
**Tracker:** Part of #14189

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Cart spec rev 10.21 for slice CA4b | inline | done | b7fa3023bc |
| 2 | 2.1 | Pure display helpers for the admin cart pages | inline | done | d231c38402 |
| 2 | 2.2 | Admin cart list page with filters, badges and its locale keys | inline | done | b448f68111 |
| 2 | 2.3 | Admin cart detail page with Re-price and its locale keys | inline | done | 88b5d26970 |
| 2 | 2.4 | Translate the twelve Release-4 cart strings | inline | done | 782c8a2187 |
| 3 | 3.1 | Playwright TC-CART-ADM-07 for the admin pages | inline | done | 0980c45ff2 |
| 3 | 3.2 | Upgrade note and cart AGENTS.md updates | inline | done | 798f5b15ec |
| 4 | 4.1-qa-fix | Forward the approval filters' "No" choice and keep list dates on one line (found in the live QA run) | inline | done | 0d3bf68bea |
| 4 | 4.2-review-fix | Review fixes: re-price warnings shown, cart change resets the detail, customer-id filter validated, 4xx not reported, view-only check waits for chrome, QA email residue reverted | inline | done | 2e4b348433 |

## Goal

Ship the staff list and detail pages for carts (`/backend/cart/carts`, `/backend/cart/carts/[id]`) with the forced Re-price action and its conflict bar, on top of the CA4a/CA7 API that is already on `main`. Pages only.

## Scope

- `packages/cart/src/modules/cart/backend/cart/carts/{page.tsx,page.meta.ts,[id]/page.tsx,[id]/page.meta.ts}` and their `__tests__`.
- `packages/cart/src/modules/cart/components/adminCartDisplay.ts` (+ test).
- Cart locale files (5) and their byte-identical copies in `packages/core/src/compat/locales/cart/`.
- `__integration__/TC-CART-ADM-07-admin-pages.spec.ts`.
- One `upgrade-notes/unreleased/` fragment, the cart module `AGENTS.md`, the cart spec (rev 10.21).

## Non-goals

- API routes, validators, `cart.admin.errors.*` keys (CA4a / CA7; `api/**` untouched).
- An approval status on list rows (D-CA4b-1 = A).
- `storeId` / `proposedToCartId` / `ids` filters in the UI; proposal authoring or acceptance UI (CA9a / AS7).
- Injection spots on the detail page (#8421 stays open); any `scripts/pagination-capped-allowlist.json` entry.
- Customer or store lookups by HTTP from the cart pages; anything in `customer_groups`.
- Moving checkout / promotions / availability pages into the Ecommerce group.

## Prerequisites (verified on origin/main `5dd0b41a9d`)

- CA4a: `api/carts/[id]/reprice/route.ts` exists; `export const CART_ADMIN_LIST_FIELDS` in `api/carts/route.ts`; nine `cart.admin.errors.*` keys in the locales.
- CA7: `'awaiting_approval_since'` in `CART_ADMIN_LIST_FIELDS`; `awaitingApproval: z.enum(['true', 'false'])` in `cartAdminListQuerySchema`; `approvalRequest: CartApprovalRequestView` in `lib/cartView.ts`.
- CA8: `cart.proposal.create` in `commands/proposal.ts`.
- `totalIsCapped` from the CRUD factory; ACL features `cart.carts.view` / `cart.carts.manage` / `cart.proposals.view`; setup grants unchanged.
- No `.ai/analysis/pre-implement-r5-ca4b.md` step audit exists (none to read).

## Owner decisions

- **D-CA4b-1 = A** (RL-75, owner answer 2026-12-23): a neutral "Approval decided" badge when `approvalId` is set and nothing is pending; the real status only on the detail page; no API change.

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **N5.** Admin badge states derive from `requiresApproval`, `approval.status` and `awaitingApprovalSince`; never show an approval state without an approval (#8415, #8416). Localise enum labels (#8420). Detail-page injection spots (#8421) stay a post-Release-5 follow-up per spec §10.2 (no spot id declared here).
- **V30.** Admin page injection spots and badge: badge defects #8415 / #8416, raw enums #8420 — fixed here; #8421 stays open.
- **K6.** Admin contract §10.2, ADM-01…07: the proposal kind ships (D-R5-CA4), so the list carries the `kind` filter for `cart.proposals.view` holders.

## Implementation Plan

### Phase 1 — Docs

#### Step 1.1 — Cart spec rev 10.21 for slice CA4b
- §10.2 "Backend pages": append the rev 10.21 paragraph from the wave-9 part file (filters, API-only filters, badge states with D-CA4b-1 = A, Re-price gating, not-found state, Ecommerce sidebar group, localized approval / merge enums).
- §14 `TC-CART-ADM-07`: append the spec path and the view-only assertion.
- §18 Changelog rev 10.21 entry; the "Revised" header row.

### Phase 2 — Pages

#### Step 2.1 — Pure display helpers for the admin cart pages
- `components/adminCartDisplay.ts`: literal t-key maps (status, channel, kind, approval status, merge strategy, merge actor) and status variants; `approvalBadgeState`; `formatCartQuantity` (string-exact, locale-grouped); `pickExactAmount`; `toLastActivityRange` (the FilterBar's `yyyy-MM-dd` → the API's ISO datetime with offset); customer-label resolver.
- `components/__tests__/adminCartDisplay.test.ts`.

#### Step 2.2 — Admin cart list page with filters, badges and its locale keys
- `backend/cart/carts/page.meta.ts` and `page.tsx` (DataTable with `entityId={E.cart.cart}` + `extensionTableId="cart.carts"`, filters, columns, `totalIsCapped`, RowActions `open`, the proposal-403 fallback).
- List + shared keys in five locales + compat copies.
- `backend/cart/carts/__tests__/page.test.tsx`.

#### Step 2.3 — Admin cart detail page with Re-price and its locale keys
- `backend/cart/carts/[id]/page.meta.ts` and `page.tsx` (loading → notFound → error → ready, header fields, warnings Alert, lines Table, approval section, merge history, guarded Re-price).
- Detail keys in five locales + compat copies.
- `backend/cart/carts/[id]/__tests__/page.test.tsx`.

#### Step 2.4 — Translate the twelve Release-4 cart strings
- `cart.audit.{cart.create,lines.add,lines.bulkAdd,lines.remove,merge}`, `cart.errors.{store_context_unavailable,unexpected}`, `cart.warnings.{code_no_longer_valid,line_unavailable,out_of_stock,product_unavailable,quantity_capped}` in de, es, ko (and the ones still English in pl); compat copies.

### Phase 3 — Coverage and docs

#### Step 3.1 — Playwright TC-CART-ADM-07 for the admin pages
- Fresh-tenant fixtures (second-tenant actor, storefront fixture, product fixture, storefront carts), browser session through `setAuthSessionCookies`; cases 1–3 of the prompt; cleanup in `finally`.

#### Step 3.2 — Upgrade note and cart AGENTS.md updates
- `upgrade-notes/unreleased/2026-12-23-cart-admin-pages.md`.
- Cart module `AGENTS.md`: the Ask-First admin line and the "Trigger 7 deferred" gotcha.

## Differences from the reference (R4 log)

- Paths: `packages/core/src/modules/cart/backend/...` → `packages/cart/src/modules/cart/backend/...`.
- `entityId={E.cart.cart}` beside `extensionTableId` (spec §10.2); the `kind` filter and column for `cart.proposals.view` holders (D-R5-CA4); the `awaitingApproval` filter (CA7).
- Approval badge: awaiting / decided / required / none from `approvalBadgeState` (D-CA4b-1 = A) instead of the reference's green "Approval resolved" whenever `requiresApproval` was set; column `meta.truncate: false` + `tooltipContent` returning the label (#8416).
- Totals stay decimal strings (`formatCurrency` takes strings); the reference used `Number()`.
- The reference passed the FilterBar's `yyyy-MM-dd` straight into `lastActivityFrom/To`; the API's `z.iso.datetime({ offset: true })` refuses that with `400`. The page converts the day range to local start / end-of-day ISO instants.
- Merge strategy labels say what happened: `keep_target` → "Customer cart kept" and `manual` → "Selected lines" (the reference showed "Target kept" / "Accepted proposal").
- The twelve Release-4 strings are translated in de/es/ko (and the seven still English in pl); `scripts/i18n-baseline.json` shrinks by their entries, and `scripts/i18n-values-allowlist.json` gains de/pl "Agent" and "Status" (same word in both languages).
- Detail: `RecordNotFoundState` for a 404; the server's translated `error` for a 403; Re-price hidden (not disabled) without `cart.carts.manage` and never rendered for a proposal; a non-lock error flashes the server text; localized channel, kind, approval status, merge strategy and actor; `pickExactAmount` for line and grand totals; `formatCartQuantity` without a float round-trip; note / currency / expires rendered; `Table`, `SectionHeader`, `Alert`, `TabEmptyState`, `formatDisplayDateTime` + `useLocale`.
- R11: the reference's review-round comments are dropped.

## Risks

- `i18n:check-usage` flags any key the pages do not render: all enum keys are read through literal key maps.
- Parallel wave-9 runs: the cart spec rev number (CH3 / CH4 may also add a cart line; the second to merge renumbers); open #13175 edits all ten cart locale files (trivial key-merge conflict for whoever merges second).
- The Playwright spec needs a running app; if none is available, CI is its first run.

## External References

- None (`--skill-url` not passed).
