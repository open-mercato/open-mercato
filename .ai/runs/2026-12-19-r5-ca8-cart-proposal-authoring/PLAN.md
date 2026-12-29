# Execution Plan — r5-ca8-cart-proposal-authoring

**Date:** 2026-12-19
**Slug:** r5-ca8-cart-proposal-authoring
**Branch:** feat/r5-ca8-cart-proposal-authoring
**Base:** `origin/main` at `48868b828d` (CA5 #13129 merged; cart spec rev 10.16)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.16 → 10.17) — §3.1a X10, §6a.4 (I7), §7a.1, §7a.2, §7a.3, §7a.5, §7a.6, §8.1, §10.3, §11, §12, §14 (`TC-CART-SWP-03/04/05`, `TC-CART-PROP-01/02/03/06/08/15/16/17/19/21`, I15), §15 (Phase 4c, CA8 row), §15a, §16a, §18 (rev 10.1, 10.2, 10.7, 10.16)
**Re-landing plan:** step CA8 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-35, RL-41, RL-57…RL-60; wave-7 pack, part `CA8.md`)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: Step 3.3 `31d4400a58` with fixes `4ee31d47cc`, `007cd899e7`, `3061da8c02`, `7f1cb4119f` (create/reject only), Step 3.4 `469bd19c17` (proposal sweeps, kind-less purge, expire worker branch)
**Tracking issue:** #13311 (wave 7)
**Claim run id:** 5cd92cd5-35fe-4964-98f2-20b434bb869a

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 10.17: the CA8 docs prerequisites (D-CA8-1…4) | inline | done | 042fe50e17 |
| 2 | 2.1 | `cart.proposal.create` with the server-owned `buyerContext` | inline | done | 52cd867f8b |
| 2 | 2.2 | `cart.proposal.reject` under the cart lock helper; `resolveProposalAuthor` | inline | done | 1205a5ac93 |
| 2 | 2.3 | Merge: persistent, scoped `cart.cart.merged` / `.adopted` emits | inline | done | 63be6f90b2 |
| 3 | 3.1 | Sweepers: `sweepExpiredProposals`, kind-less purge with the proposal FK exclusion and scoped payload | inline | done | 3c0808b63e |
| 3 | 3.2 | Expire worker: basket and proposal sweeps fail independently | inline | done | 0ddfaa60ed |
| 4 | 4.1 | Real PostgreSQL: harness additions and the proposal authoring suite | inline | done | 5cc9b06e91 |
| 4 | 4.2 | Real PostgreSQL: SWP-03, SWP-04, the FK case and the SWP-05 proposal half | inline | done | 6dce138bb8 |
| 4 | 4.3 | Module AGENTS.md and the upgrade note | inline | done | 464e2b4580 |
| 5 | 5.1-review-fix | Review fixes: reject scope checks, bulkAdd quantity parity, post-commit visibility emit, gift lines in result, uuid ids, no-op audit, PROP-17 | inline | done | b3d8ea4aec |

`Exec` is `inline` for every Step: the run is itself a delegated session and the Steps share `commands/proposal.ts`, `lib/sweepers.ts` and the race harness.

## Goal

A staff principal holding `cart.proposals.author` can author a proposal cart for a buyer's basket in-process (`cart.proposal.create`), priced and scope-checked as that buyer through a server-owned `buyerContext`. The buyer side or the author side can reject it (`cart.proposal.reject`). The hourly expire tick retires it at its own TTL, and the daily purge removes rejected and expired proposals after 90 days. No route reaches the commands until CA9b; AS3 dispatches them by id.

## Owner decisions (2026-12-19, plan §7.3)

- **D-CA8-1 = A (RL-57).** `buyerContext = { customerId: string | null; customerIds; customerGroupIds; priceKindId: string | null; taxMode: 'net' | 'gross' | null (null → the target's); currencyCode?: string | null (accepted, unused); buyerDigest; assortmentScope?: EffectiveAssortmentScope | null }`. The proposal is priced in the target's currency (`cart.merge` refuses a cross-currency merge). `CartProposalBuyerContext` is declared in `commands/proposal.ts`; ecommerce's `ResolveForBuyerResult` satisfies it structurally.
- **D-CA8-2 = A (RL-58).** A simple, non-configurable product with exactly one active variant and no `variantId` resolves to that variant (#7709). Any other product with an active variant and no `variantId` → `variant_required`. No active variant → product-level rows. Every other refusal → `product_unavailable`.
- **D-CA8-3 = A (RL-59).** Result `lines: CartLineSnapshot[]`.
- **D-CA8-4 = A (RL-60).** API-key principal: `auth.userId ?? auth.keyId`, never the `api_key:` sub; the feature check runs on `auth.sub`.
- **Confirmed (non-blocking):** merged/adopted become persistent; author-side reject without a principal only from a `systemActor` context; author and `lineCount` from live customer-origin lines; purge skips a basket a proposal still references.

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | `packages/core/src/modules/cart`; core gate | `packages/cart/src/modules/cart`; `yarn workspace @open-mercato/cart …` |
| 2 | `routeContext` (copies the target's stored identity, price kind, tax mode, digest) | `buyerContext` (D-R5-CA15, D-CA8-1): identity, price kind, tax mode (null → target's) and digest from it; `customerUserId`, locale, channel, store, sales channel and currency from the target |
| 3 | `shouldEnforceAssortmentScope` (enforces any present scope on any channel) | Storefront only (§6a.4 I7): omitted key → 400, `null` admits, `[]` rejects; other channels ignore `buyerContext.assortmentScope` |
| 4 | #8418 → AS7; one rejection reason | `variant_required` + #7709 sole-variant (D-CA8-2); `Refs #8418` (cart half) |
| 5 | Lines priced as reference copy of 2026-11 `bulkAdd` | Mirrors main's `bulkAdd`: decimal-string quantities (#10339), sole variant (#7709), `priceBasis` (#7710), canonical merge key, `policyResolver.resolveMany` |
| 6 | `EMPTY_PROPOSAL_TOTALS` literal | `EMPTY_CART_TOTALS` exported from `commands/cart.ts` |
| 7 | Result without `expiresAt` | `expiresAt` = `proposalCart.expiresAt.toISOString()` (rev 10.7); `rejectedLines` reason union adds `variant_required` |
| 8 | Author = `auth.sub` | D-CA8-4 |
| 9 | Raw blocking `pg_advisory_xact_lock` in reject | `withCartLineMutationLock` (try-lock, backoff, 15 s budget); guarded `nativeUpdate`, re-read; loser silent |
| 10 | Local `tryResolveCodeService` + silent catch | CA5's `releaseCartCodeReservations` + `tryResolve` inside a try/catch that logs and reports |
| 11 | Reject trusts any context without `auth` | Author-side only with `auth` + feature or `systemActor === true`; neither → 403 |
| 12 | Emits without options; two-field expired payload; unscoped purged payload | `{ persistent: true, ...organizationEventScope }`; full §11 shape on created/rejected/expired; purged gains `tenantId`/`organizationId` |
| 13 | `resolveProposalAuthor` reads an unordered first line and counts gifts | Lowest `lineNumber` live `origin: 'customer'` line; `lineCount` counts them only |
| 14 | merge.ts scope fields | Already on main (CA5). Here only the two emits become persistent |
| 15 | Purge would hit the `restrict` FK on `proposed_to_cart_id` | Exclude every candidate any remaining cart's `proposedToCartId` references (one batched query per page) |
| 16 | Expire worker rethrows the basket error before the proposal sweep | Both sweeps on their own `em.fork()`, each in its own try/catch; rethrow the first error after both |
| 17 | `acquireCartLineLocks` named as the CA0 marker | Does not exist; main's `withCartLineMutationLock` |
| 18 | Jest only | Plus two real-PostgreSQL suites (I15), at command level until CA9b |
| 19 | Validator: plain-string ids, `decimalStringSchema` | `uuid()` ids, `clearableUuidSchema` variant, the file's `cartQuantitySchema`, `.strict()` lines |

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **I1 (lock bullet)** — `cart.proposal.reject` takes the proposal's `cart:lines:<id>` key through main's try-lock helper (Step 2.2).
- **I6** — `cart.proposal.create` against a `locked` target is `423 cart_locked` (Step 2.1).
- **I16** — proposal buyer route shapes; this PR's create result follows §7a.2 (route shapes are CA9b).
- **I17 / V25** — #8418 variant rule (Step 2.1, D-CA8-2).
- **V16** — trusted helper: no ACL load; cart loads features via `rbacService` (Step 2.1, PROP-17).
- **V24** — Release 5 writes `rep` only (Step 2.1).
- **K13** — `proposal_create` trigger (Step 2.1). **K14** — reject releases codes (Step 2.2). **K15** — proposal sweeper branches (Step 3.1).
- No step audit `.ai/analysis/pre-implement-r5-ca8.md` exists in the primary checkout.
- From CA5's run folder: deviation 6 (one page-level read, exported single-cart release helper reused here) and 10 (SWP-05 cart half in CA5; the `cart.proposal.*` half here); D-CA5-1 options type reused by `sweepExpiredProposals`.

## Already on main (proved, not re-added)

- `Cart.kind`, `proposedToCartId` (self-FK, restrict), `expiresAt`, `resolvedAt`, `carts_proposed_to_cart_status_idx`, `CartMergeLog.proposalCartId` — no entity change, no migration; `privacy.ts` / `data-exit.ts` unchanged.
- Event ids `cart.proposal.*` (events.ts); ACL `cart.proposals.author/.view` (acl.ts), setup grants unchanged.
- K10: every basket command loads `kind: 'basket'`; admin re-price answers 404 for a proposal (proved on PostgreSQL in Step 4.1).
- `sweepAbandonedCarts` / `sweepExpiredCarts` filter `kind: 'basket'` (tests kept); `releaseStaleCartLocks` has no kind filter; purge excludes `CartMergeLog.proposalCartId`.
- `cartService.getProposalCartLines` / `getProposalCartPricedLines` (CA10a); admin list `kind=proposal` (CA4a).
- merged/adopted payload scope (CA5).

## Implementation Plan

### Phase 1
- **1.1** Spec `.ai/specs/2026-08-14-cart-module.md`: the six edits and the rev 10.17 changelog entry of the pack's "Docs prerequisites" (D-CA8-1…4 recommendations = owner answers).

### Phase 2
- **2.1** `data/validators.ts` proposal block; `commands/lines.ts` `'proposal_create'` trigger and `export` on the helpers proposal.ts imports; `commands/cart.ts` `export` on `EMPTY_CART_TOTALS`; `commands/proposal.ts` with `CartProposalBuyerContext`, create input/result types, `createProposalCommand` (order 1–8 of the card), `registerCommand`; i18n `cart.audit.proposal.create` (module + core compat, 5 locales). Tests in `commands/__tests__/proposal.test.ts` (create describe, K10 regression guard).
- **2.2** `rejectProposalCommand`, `resolveProposalAuthor` (customer lines, lowest lineNumber), reject input/result types; i18n `cart.audit.proposal.reject`. Tests (reject describe).
- **2.3** `commands/merge.ts` merged/adopted emits gain `{ persistent: true, ...organizationEventScope(survivorCart) }`. Test in `merge.test.ts`.

### Phase 3
- **3.1** `lib/sweepers.ts`: `'cart.proposal.expired'` in `CartLifecycleEventId`; `sweepExpiredProposals(em, scope, now?, options?)` (transition, re-select on `resolvedAt: now`, page-level customer-line read, release, emit); `purgeExpiredCarts` without the kind filter, with the `proposedToCartId` exclusion and the scoped payload; `data/entities.ts` comment. Tests in `lib/__tests__/sweepers.test.ts`.
- **3.2** `workers/expire.worker.ts`: both sweeps, each on its own fork and try/catch, rethrow the first error after both. New `workers/__tests__/expire.worker.test.ts`.

### Phase 4
- **4.1** Harness: `import '../../proposal'`, `userContext`, `seedProductWithVariants`, second price kind, rbac stub; header. New `commands/__tests__/proposalAuthoring.realCommands.integration.test.ts` (PROP-01/02/03/06/08/15/16/17/19/21, cross-tenant).
- **4.2** Extend `lib/__tests__/sweepers.realCommands.integration.test.ts` (SWP-03, SWP-04, the FK case, SWP-05 proposal half).
- **4.3** Module `AGENTS.md` (Commands row; proposal-seam bullet); `upgrade-notes/unreleased/2026-12-19-cart-proposal-authoring.md`.

## Non-goals

- `cart.proposal.accept`, acceptance token, preview (CA9a); `api/proposals/**`, request schemas, PROP-22 mapping (CA9b); `awaitingApprovalSince`, `approvalService` in sweeps/purge (CA7); `lib/proposalRetarget.ts`, re-author on merge (AS4); variant picker UI (AS7); an idempotency key for `cart.proposal.create` (D-R5-CA20).

## Risks

- Real-PG suites need Docker (testcontainers); if unavailable locally, the PR body states CI is their first run.
- Spec rev number collision if another cart spec PR merges first (none in wave 7).
- Parallel open PRs (#13277, #13175, #12321, #10806) touch `commands/cart.ts`, cart i18n, `commands/lines.ts`: trivial conflicts, keep both sides.

## External References

None (`--skill-url` not passed).
