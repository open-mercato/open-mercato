# Execution Plan — r5-ca1-cart-lock-contract

**Date:** 2026-12-12
**Slug:** r5-ca1-cart-lock-contract
**Branch:** feat/r5-ca1-cart-lock-contract
**Base:** `origin/main` at `46af873392` (CA0 #10008 and CA0b #12309 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.9) — §4.1, §8.1, §9, §9.1, §11, §12, §14 (TC-CART-LOCK-01/02/03/07/08/09/10/12, TC-CART-ENC-01), §15 row CA1, §15a, §16a
**Re-landing plan:** step CA1 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14, §7.3 RL-1 and RL-2 binding)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`; original Step 2.8 `2a6c08325b`. Ported only: `MIN_LOCK_TTL_MS`, `MAX_LOCK_TTL_MS`, `resolveLockTtlMs`, the `extended` result field, the `cart.lock.extended` event.
**Claim run id:** 2ac80a8e-83db-414e-89bb-aa6c27cb3495

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Cart.lockPurpose column, migration and snapshot | inline | done | e92b5a4f58 |
| 1 | 1.2 | cart:cart encryption-map backfill migration and TC-CART-ENC-01 | inline | done | 21bdefb593 |
| 2 | 2.1 | cart.lock TTL bounds, same-holder extend and extendOnly under the cart lock | inline | done | 0d9c22b823 |
| 2 | 2.2 | cart.lock status answers, lapsed-lock fresh lock and lock purpose | inline | done | e8eccdf4a9 |
| 2 | 2.3 | Session-bound cart.unlock and cart.markConverted with purpose check | inline | done | 315373a4b8 |
| 2 | 2.4 | release-stale-locks under the cart lock with cart.lock.timed_out | inline | done | b074c0358f |
| 3 | 3.1 | Real-PostgreSQL races TC-CART-LOCK-09 and TC-CART-LOCK-12 | inline | done | 88dce0e7d9 |
| 3 | 3.2 | Upgrade note and spec changelog for CA1 | inline | done | a978006c55 |
| 4 | 4.1-review-fix | Review fixes: synchronous caller capture, wider static guard, per-cart sweep isolation, spec header | inline | done | 108bfa8b72 |

`Exec` is `inline` for every Step: each one edits `commands/lock.ts` or depends on the holder predicate and lock flow designed in the Step before it, so a fresh executor would have to re-derive the same design. This run is itself a delegated session.

## Goal

Give `cart.lock` a bounded TTL, an idempotent same-session extend and an `extendOnly` mode, persist the lock purpose, bind `cart.unlock` and `cart.markConverted` to the checkout session that holds the lock, and make `release-stale-locks` serialize with an extend and emit `cart.lock.timed_out`.

## Scope (packages/cart/src/modules/cart)

- `events.ts`: `cart.lock.extended` `{ cartId, tenantId, organizationId, checkoutSessionId }`.
- `commands/lock.ts`:
  - `cart.lock`: `MIN_LOCK_TTL_MS`/`MAX_LOCK_TTL_MS`/`resolveLockTtlMs` (`400 invalid_lock_ttl_ms`, default `resolveCartLockTimeoutMs()`); inputs `lockTtlMs`, `purpose`, `extendOnly`; result `extended`. Same-holder extend of a live lock under the cart lock with a conditional write (`status = 'locked'`, same session, `lock_expires_at > now`), nothing else runs. `extendOnly` → `409 cart_lock_lost` whenever the lock is not this session's live lock. Fresh lock: abandoned reactivation under the cart lock, `409 cart_not_active` with `status` for merged/expired/converted (pre-check and in-lock), a lapsed same-holder lock re-locked by the full fresh-lock rules, `lock_purpose` in the conditional write, same holder in `refuseLostLockAcquisition` → `409 cart_lock_conflict`.
  - `cart.unlock` / `cart.markConverted`: optional `checkoutSessionId` (`@deprecated` when omitted), `markConverted` optional `salesOrderId`/`salesQuoteId`; cart lock, re-read, holder and expiry checks, conditional write; uniform `404`; `409 cart_lock_purpose_mismatch`; `cart.session_binding.missing` warning once per caller and process; `lock_purpose` cleared on unlock.
  - One holder predicate (`isLockHeldBy`) so CA3 adds `checkoutAttempt` in one place.
- `lib/cartService.ts`: pass-through; `@deprecated` JSDoc on the omitted-id path.
- `lib/sweepers.ts` `releaseStaleCartLocks`: per cart, try the cart lock without waiting (busy → skip until next tick), re-check expiry under it, clear `lock_purpose`, emit `cart.lock.timed_out` once per released cart after commit.
- `data/entities.ts`: `Cart.lockPurpose`. Migrations: `lock_purpose` column (with `down()`) + snapshot; `buildEncryptionMapBackfillSql` for `cart:cart` (`email`, `note`), empty `down()`.
- Tests: `commands/__tests__/lock.test.ts`, `lib/__tests__/sweepers.test.ts`, static caller guard (TC-CART-LOCK-03), real-PG `*.integration.test.ts` for LOCK-09, LOCK-12 (on CA0b's harness) and ENC-01 (migration test).
- `upgrade-notes/unreleased/2026-12-12-cart-lock-contract.md`; spec changelog line.

## Non-goals

- `checkoutAttempt`, `checkout_attempt`, the attempt fence, `getSalesSnapshot`, `getCheckoutView`, `lock({ request })`, the storefront route-context refusal, the converted payload, `lineMap`, conversion identity and replay (CA3).
- The approval gate and its quote skip (CA6); TC-CART-LOCK-07's "unlock + lock with purpose 'order' runs the gate" is asserted there.
- Identity binding of `/current` routes (CA2). #10481 (open PR #12169).
- No `ci.yml` change (RL-2). No `UPGRADE_NOTES.md` edit (fragment only, R9).

## Differences from the plan card (spec wins, R4)

| # | Card (plan §9 CA1) | This PR (spec §15 CA1, rev 10.9) |
|---|---|---|
| 1 | No `extendOnly` | `extendOnly` with `409 cart_lock_lost` and the sweeper re-check under the cart lock (D-R5-CA11) |
| 2 | Extend any same-session lock (`extendCartLock` of the reference, no cart lock, no expiry check) | Extend only a live lock, under `withCartLineMutationLock`, re-read, conditional write on `status = 'locked'`, same session, `lock_expires_at > now`; a lapsed lock is a fresh lock (default path) or `409 cart_lock_lost` (`extendOnly`) |
| 3 | Optional `checkoutSessionId` on unlock/markConverted, mismatch → 404 | Same, plus the cart lock and re-read, the `cart.session_binding.missing` warning once per caller and process, `@deprecated` JSDoc with `earliest-removal`, a static caller guard (D-R5-CA13, TC-CART-LOCK-03), the lapsed-lock table rows (TC-CART-LOCK-10) |
| 4 | `purpose` → CA6 | `CartLockInput.purpose` + `carts.lock_purpose` + `409 cart_lock_purpose_mismatch` here (D-R5-CA3); optional `salesOrderId`/`salesQuoteId` on markConverted only for that check |
| 5 | Migration: none | `lock_purpose` column + snapshot, and the `cart:cart` encryption backfill (I4, RL-1, R14) |
| 6 | Non-active status → 404 (main) | Abandoned basket reactivated under the cart lock then locked; merged/expired/converted → `409 cart_not_active` with `status` (D-R5-CA2) |
| 7 | — | Same-holder losing acquisition → `409 cart_lock_conflict` (D-R5-CA17; CA0 deviation 12) |
| 8 | Sweeper untouched | `release-stale-locks` per cart under the cart lock, expiry re-check, `cart.lock.timed_out` after commit (#9691) |
| 9 | Labels `skip-qa` | `needs-qa` (new column and data backfill) |
| 10 | Gate: core unit tests | `@open-mercato/cart` unit tests + `test:pg-integration` (LOCK-09, LOCK-12, ENC-01, CA0, CA0b suites) + `yarn generate` + `yarn db:generate` comparison + typecheck |

## Implementation decisions

- **Return shape.** `CartSummary`, not §9.1's `CartView` (CA3 owns the checkout read shape). `CartLockResult.extended` is a required result field on the STABLE `cartService`; the upgrade note records it as additive for callers and as a new field for anyone replacing `cartService`.
- **Atomic ownership.** The fresh-lock conditional write keeps CA0's predicate (scoped, `status` = the status read under the cart lock; for a lapsed same-holder lock also the holder and `lock_expires_at <= now`). Every writer of lines or status takes the same cart lock (CA0, CA0b, this step for unlock/convert/sweeper), so the in-lock re-read is the priced snapshot. An `updated_at` version predicate is not added: `updated_at` written by SQL `now()` carries microseconds while the ORM hydrates milliseconds, so an equality predicate could refuse every lock. Recorded as a decision.
- **Holder predicate.** `isLockHeldBy(cart, checkoutSessionId)` is the single holder match (session only); CA3 adds `checkoutAttempt` there and in `lockHolderWhere`.
- **Caller module of the warning.** The commands do not receive a caller name; the first stack frame under `modules/<id>/` with `<id> !== 'cart'` names it, otherwise `unknown`. Logged once per (command, caller) per process through `createLogger('cart')`, with the cart id only.
- **Extend side effects.** The extend writes `lock_expires_at` and `updated_at` only and emits `cart.lock.extended`; no CRUD side effects, re-price, visibility pass or gate.
- **Sweeper busy cart.** `withCartLineMutationLock(…, waitDeadlineMs = 0)`: one try, a busy key throws `CartLineMutationLockTimeoutError`, the sweeper skips that cart (keyset by id so a skipped row cannot stall the page loop).
- **Conversion.** `markConverted` keeps `lock_purpose` and the lock columns on the converted row as main does (CA3 owns the conversion identity); only unlock and timeout clear them.

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md` (verdict: conditional, no no-go):
- **D1 / I5 / B1 / V4** — session binding: resolved by D-R5-CA1 + D-R5-CA13 (staged; optional id enforced when present).
- **D2 / I6 / V3** — abandoned reactivation and `409 cart_not_active`: D-R5-CA2.
- **D3 / I2 / V7** — purpose binding: D-R5-CA3, `carts.lock_purpose`.
- **B2 / V6** — `cart.lock.extended` documented in §11 (rev 10.1); emitted only by the call that won the extend write (R10).
- **V5** — `400 invalid_lock_ttl_ms` documented in §15a.
- **I4** — `cart:cart` encryption backfill (RL-1).
- **V27 / D5** — a reactivated basket's lapsed code is dropped with `cart.promotion.no_longer_valid` (D-R5-CA5); no re-reservation. The lock's re-price path already behaves so.
- No step audit `.ai/analysis/pre-implement-r5-ca1.md` exists in the primary checkout.

From CA0's run (`.ai/runs/2026-11-19-r5-ca0-cart-lock-hardening/PLAN.md`): deviation 2 (CA0 ported only the CAS part of `cart.lock`), 6 (unlock/markConverted took no lock; CA1 owns them), 12 (any `locked` re-read was `423`; the same-holder `409` arrives here); D-R5-CA2 left to CA1.

## Overlap

Open PR #12169 (fix for #10481, old `packages/core` paths) edits cart `lock.ts`, `lines.ts`, `merge.ts` and moves basket reactivation inside the mutation transaction. Not taken over. This PR reactivates an abandoned basket at lock the same way: under the cart lock, in the locked transaction. The PR body names the overlap.

## Implementation Plan

### Phase 1 — Schema and data

- **1.1 Cart.lockPurpose column, migration and snapshot.** `Cart.lockPurpose?: 'order' | 'quote' | null` (`lock_purpose` text nullable), optional prop; `yarn db:generate`; keep only `alter table "carts" add column "lock_purpose" text null;` with `down()`; snapshot updated.
- **1.2 cart:cart encryption-map backfill migration and TC-CART-ENC-01.** `buildEncryptionMapBackfillSql({ entityId: 'cart:cart', fields: [email, note] })`, empty `down()`. `migrations/__tests__/<Migration>.integration.test.ts`: a pre-existing tenant scope gets the map; a new write through `TenantDataEncryptionService.encryptEntityPayload` stores ciphertext; a re-run is a no-op.

### Phase 2 — Lock contract

- **2.1 cart.lock TTL bounds, same-holder extend and extendOnly under the cart lock.** `cart.lock.extended` event; TTL constants and `resolveLockTtlMs`; `lockTtlMs`, `extendOnly`, `extended`; holder predicate; extend under `withCartLineMutationLock` with the conditional write; `409 cart_lock_lost`. Unit tests: TTL bounds/default, `describe('idempotent extend (C1/X15)')`, extendOnly on live/lapsed/swept/foreign locks.
- **2.2 cart.lock status answers, lapsed-lock fresh lock and lock purpose.** Abandoned reactivation under the lock; `409 cart_not_active` pre/in-lock; lapsed same-holder fresh lock; `purpose` → `lock_purpose`; same-holder `409 cart_lock_conflict`. Unit tests.
- **2.3 Session-bound cart.unlock and cart.markConverted with purpose check.** Inputs, cart lock, re-read, holder/expiry, conditional writes, uniform 404, `409 cart_lock_purpose_mismatch`, deprecation warning, `cartService` JSDoc; static caller guard test. Unit tests incl. the lapsed-lock table rows.
- **2.4 release-stale-locks under the cart lock with cart.lock.timed_out.** Per-cart try-lock, expiry re-check, `lock_purpose` cleared, event after commit. `sweepers.test.ts`.

### Phase 3 — Proof and docs

- **3.1 Real-PostgreSQL races TC-CART-LOCK-09 and TC-CART-LOCK-12.** `commands/__tests__/lockContract.realCommands.integration.test.ts` on `cartCommandRaceHarness.ts` (sweeper + unlock/markConverted helpers added to the harness).
- **3.2 Upgrade note and spec changelog for CA1.** `upgrade-notes/unreleased/2026-12-12-cart-lock-contract.md`; spec changelog entry (rev 10.10 — slice CA1 implemented).

## Risks

- Size (R2): card 140/250 is stale; planned ~400 code / ~900 tests. Split rule: past ~800 code or ~1800 tests → stop and propose CA1a (TTL, extend, extendOnly, sweeper, session binding, status answers) and CA1b (`lock_purpose` + migration + check, encryption backfill).
- Real-PG suites need Docker (testcontainers); without it CI is their first run.
- STABLE `cartService` result type gains `extended` (BC §3/§9) — documented in the upgrade note.
