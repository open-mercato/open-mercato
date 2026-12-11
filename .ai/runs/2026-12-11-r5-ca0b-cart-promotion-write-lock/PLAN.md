# Execution Plan — r5-ca0b-cart-promotion-write-lock

**Date:** 2026-12-11
**Slug:** r5-ca0b-cart-promotion-write-lock
**Branch:** fix/r5-ca0b-cart-promotion-write-lock
**Base:** `origin/main` at `1a34c5b481`
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.8) — §8.1, §9.1, §6, §5.2, §14 `TC-CART-CONC-12`, §15 row CA0b, §15a
**Re-landing plan:** .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md (primary checkout, not on `main`) — step CA0b, wave 2
**Reference implementation:** none for this step (new code per spec). Reference `bdb747c36a` used only for the race-harness skeleton.
**Issue:** #11264 · **Claim run:** ceefe5cb-004b-420b-9fc7-9a633c28a2ed

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | cart.reprice re-reads and re-checks status under the cart lock | inline | done | a3c8083597 |
| 1 | 1.2 | cart.get falls back to the stored cart when a read-triggered reprice cannot take the lock | inline | done | fb0e4ef5fd |
| 1 | 1.3 | cart.promotions.apply writes and reprices in one locked transaction | inline | done | 0b3e62203b |
| 1 | 1.4 | cart.promotions.remove deletes the gift line and reprices in one locked transaction | inline | done | 6a5045f11a |
| 1 | 1.5 | Promotion routes document 503 cart_busy and the in-lock 409 | inline | done | 6ec4b9bd1e |
| 2 | 2.1 | Cart-only real-command race harness | inline | done | 3a2fb5e699 |
| 2 | 2.2 | TC-CART-CONC-12 real-command suite | inline | done | 3a2fb5e699 |
| 3 | 3.1 | Spec changelog and upgrade note for the CA0b answers | inline | done | e3445fb4f6 |
| 3 | 3.1-review-fix | Review fixes: AGENTS.md RL-14 exception, reservation release on every post-reserve failure, shared in-lock helper, wording, stale comments | inline | done | 1555ba668e |

## Goal

`cart.promotions.apply`, `cart.promotions.remove` and `cart.reprice` take the cart advisory lock (`cart:lines:<cartId>`, main's try-lock helper) and re-check `status === 'active'` under it, so a concurrent `cart.lock` can never snapshot totals in the middle of a promotion write. Proven on real PostgreSQL with real commands (`TC-CART-CONC-12`).

## Scope

- `packages/cart/src/modules/cart/commands/cart.ts` — `cart.reprice` (lock, in-lock re-read, optional internal `lockWaitDeadlineMs`), `cart.get` (short budget, fallback).
- `packages/cart/src/modules/cart/commands/promotions.ts` — apply and remove under one locked transaction with the reprice phases (`prepareCartReprice`); reservation release on refusal.
- `packages/cart/src/modules/cart/api/current/promotions/route.ts`, `.../promotions/[id]/route.ts` — OpenAPI `503 cart_busy`, in-lock `409 cart_not_active`.
- Unit tests: `commands/__tests__/promotions.test.ts`, `commands/__tests__/cart.test.ts`.
- Real PostgreSQL: `commands/__tests__/support/cartCommandRaceHarness.ts`, `commands/__tests__/promotionWritesVsLock.realCommands.integration.test.ts`.
- Spec changelog line (rev 10.9) for the answers that pin a contract; an upgrade-note fragment for the dropped post-commit `cart.reprice` dispatch.

## Non-goals

- Line writes, `cart.lock`, merge and undo locking (CA0, done). `lines.ts`, `merge.ts`, `lock.ts` are not edited (#12169 touches them).
- `lockTtlMs`, extend, session binding (CA1); approval gate and its harness members (CA6); proposal harness members (CA9a).
- #10481 (basket activity before the lock, currency precision of a `cart.get` reprice) — PR #12169.
- Any `ci.yml` or `packages/core/package.json` change (RL-2).

## Design decisions (answers to the four design questions)

1. **Code reservation on an in-lock refusal.** Before `reserveCode`, read the cart's existing `CodeReservation` and `CartPromotionApplication` code ids. If the locked write fails for any reason (in-lock `409 cart_not_active`, `cart_busy`, any other error) and the reserved `codeId` was not held before this call, release it with `releaseCode(codeId, cartId)` after the rollback. A reservation the cart already held is never released.
2. **Reads waiting on the cart lock.** `CartRepriceInput` gains an optional internal `lockWaitDeadlineMs`. `cart.get` passes a short budget (`CART_READ_REPRICE_LOCK_WAIT_MS = 1_000`). When the budget runs out, or the reprice refuses because the cart is no longer `active` (pre-check `423 cart_locked` / `409 cart_not_active`, or the in-lock `409`), `cart.get` re-reads the stored cart and returns it without `priceChanges`; the next read reprices. `GET /current` never starts answering 409, 423 or 503 because of the lock.
3. **Race harness.** Minimal cart-only harness at `commands/__tests__/support/cartCommandRaceHarness.ts` (reference skeleton: one real `CommandBus` with `before:`/`after:` checkpoints, a request container and forked em per call, `promotions.evaluate` checkpoint, `waitForLockWaiters` through `pg_stat_activity`, no sleeps). Customer groups, approval and proposal members are left out. `promotionsService` is a deterministic stub (decision below). Main's lock is a try-lock, so a contender never appears in `pg_stat_activity`; the harness counts the `pg_try_advisory_xact_lock` statements issued for the cart's key in the MikroORM query log (`debug: ['query', 'query-params']` + `logger`) instead; an attempt counted while another call holds the key is a refused attempt. (As built: the planned `EntityManager` subclass was dropped because overriding the overloaded `execute` needs type casts.)
4. **Write and reprice in one transaction.** Apply and remove build the reprice phases with `prepareCartReprice` inside the same `withCartLineMutationLock` call as the promotion write, as `cart.lock` and the merge already do. The post-commit `cart.reprice` dispatch is dropped. Side effects and `releaseCode` run after commit.

**Promotions service in the harness — deterministic stub.** `evaluate` returns an `ADD_FREE_ITEM` effect for the seeded promotion when the seeded code is among `codes` (and passes the `promotions.evaluate` checkpoint); `reserveCode` / `releaseCode` / `extendReservation` write and delete real `CodeReservation` rows. Why: the cart lock does not depend on how promotions computes an effect, the real engine needs its cache, rate limiter and rule tree, and the stub keeps the gift line deterministic; the reservation rows stay real, so the "release only what this call created" rule is proven against the real table. `Promotion` / `Rule` rows are seeded for real because `cart.promotions.apply` resolves the promotion through them.

## Spec and prompt differences (rule R4: the spec wins)

| # | Where | Prompt / issue says | Spec / decision followed |
|---|---|---|---|
| D1 | In-lock re-check | Prompt "In scope" bullet: re-check `assertCartNotLocked` and `status === 'active'` | RL-14 and §8.1: every in-lock loser, `locked` included, answers `409 cart_not_active` with `status`. Only the pre-check keeps `423 cart_locked` |
| D2 | Paths | Issue #11264 names `packages/core/src/modules/cart/...` | Package move #11938: `packages/cart/src/modules/cart/...` |
| D3 | CI selector | Spec §8.1 "Proof": cart joins `test:pg-integration` in `packages/core/package.json` | Stale. The cart package's own `test:pg-integration` (pattern `src/modules/cart/.+\.integration\.test\.ts$`) already runs in CI. RL-2: no `ci.yml` / core `package.json` change |
| D4 | Line writes vs promotion writes under the lock | — | Line writes keep CA0's in-lock `423` for a locked cart; promotion writes and reprice answer `409 cart_not_active` (RL-14). Different by decision |
| D5 | Reprice trigger of `cart.promotions.*` | Spec §5.2 trigger 6 runs through `cart.reprice` | Same phases (`prepareCartReprice`, trigger `promotion_applied` / `promotion_removed`), run inside the promotion write's transaction instead of a separate `cart.reprice` dispatch (question 4). A `cart.reprice` command interceptor no longer sees these reprices: upgrade note |

## Audit findings that concern this step

- Pre-implement audit (`.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`) **I1**: every writer of a cart's lines or status takes `cart:lines:<id>` through main's try-lock helper, never a blocking `pg_advisory_xact_lock` from a top-level command; nothing under the lock takes another pooled connection (`em.execute`, never `em.getConnection().execute`).
- Audit risk row "a lock racing a line write approves stale totals": the real-command harness (#9183) is the proof; CA0b builds its first, cart-only version.
- CA0 run (`.ai/runs/2026-11-19-r5-ca0-cart-lock-hardening/PLAN.md`) deviation 11: merge/undo reprice runs inside the merge transaction and locks, not as a separate `cart.reprice` dispatch — the precedent for question 4. `currencyDecimalPlaces` resolved before the locked transaction (as `cart.lock`).

## Implementation Plan

### Phase 1 — production code

#### Step 1.1 — cart.reprice re-reads and re-checks status under the cart lock
- Keep the pre-check (404, `assertCartNotLocked` 423, non-active 409). Resolve `currencyDecimalPlaces` before the lock.
- `withCartLineMutationLock(em, cart.id, [phase], 'cart.reprice', input.lockWaitDeadlineMs)`; phase: `em.refresh(cart)`, `status !== 'active'` → `409 cart_not_active` with `status`; `loadCartRepriceLines`; `prepareCartReprice`; nested `withAtomicFlush(plan.phases)`.
- Side effects after commit. New optional internal `lockWaitDeadlineMs` on `CartRepriceInput`.
- Unit tests in `commands/__tests__/cart.test.ts`.

#### Step 1.2 — cart.get falls back to the stored cart when a read-triggered reprice cannot take the lock
- Pass `lockWaitDeadlineMs: CART_READ_REPRICE_LOCK_WAIT_MS` (1 s).
- Catch `isCartLineMutationLockTimeoutError` and `CrudHttpError` with code `cart_not_active` / `cart_locked` (by shape): re-read the cart on a fresh fork, return it without `priceChanges`.
- Unit tests.

#### Step 1.3 — cart.promotions.apply writes and reprices in one locked transaction
- Pre-check unchanged; snapshot held code ids; `reserveCode`; resolve promotion ids and reservation row (promotions-owned reads) before the lock.
- One `withCartLineMutationLock`: refresh + 409 re-check, application read + placeholder rows, `prepareCartReprice` (trigger `promotion_applied`, `routeContext`) phases.
- After commit: `cart.promotion.applied` per created row, `plan.emitSideEffects()`. On failure: release a reservation this call created, rethrow.
- Unit tests in `commands/__tests__/promotions.test.ts`.

#### Step 1.4 — cart.promotions.remove deletes the gift line and reprices in one locked transaction
- Pre-check unchanged; everything else (application read → 404, gift-line read and deletion, reprice phases with trigger `promotion_removed`) under the lock after the re-check.
- After commit only: `releaseCode`, `cart.line.removed`, `cart.promotion.removed`, reprice side effects. A refusal writes, releases and emits nothing.
- Unit tests.

#### Step 1.5 — Promotion routes document 503 cart_busy and the in-lock 409
- OpenAPI `errors` of `POST /current/promotions` and `DELETE /current/promotions/[id]`: `503 cart_busy` with the line routes' wording; `409 cart_not_active`. `GET /current` unchanged (it cannot answer 503 from the lock).

### Phase 2 — real-PostgreSQL proof

#### Step 2.1 — Cart-only real-command race harness
- `commands/__tests__/support/cartCommandRaceHarness.ts`, structure from the reference minus customer_groups / approval / proposal; promotions stub per the decision above; lock-busy observation.

#### Step 2.2 — TC-CART-CONC-12 real-command suite
- `commands/__tests__/promotionWritesVsLock.realCommands.integration.test.ts`: remove vs lock both orders; apply vs lock both orders; reprice vs lock both orders; a contended promotion write past its budget gets `cart_busy` having written nothing; the stored totals equal the totals the winning `cart.lock` returned. (As built: the harness and the suite landed in one commit, 3a2fb5e699, so rows 2.1 and 2.2 share it.)

### Phase 3 — docs

#### Step 3.1 — Spec changelog and upgrade note for the CA0b answers
- Spec rev 10.9 changelog entry + §8.1 / §15a clauses where an answer pins a contract (GET fallback, reservation release, single transaction, `cart_busy` on promotion writes). Fix the stale `packages/core/package.json` reference.
- `upgrade-notes/unreleased/2026-12-11-cart-promotion-writes-locked.md`.

## Risks

- `cart.get` fallback hides a lock-contended reprice for one read: accepted by question 2 (the next read reprices).
- The busy-budget proof waits the full 15 s default budget on real PostgreSQL (one case).
- Playwright suites (TC-CART-PROM-05, TOT-01, PRICE-01-02, CONC-01-05) need a live app + disposable DB; if the environment is not available locally, CI is their first run (stated in the PR body).
- CA6 and CA9a must extend this harness, not port a second one.
- Found while building TC-CART-CONC-12 (not fixed, out of scope): on real PostgreSQL the next reprice after a gift apply deletes the gift's `CartPromotionApplication` rows (code placeholder included) while the gift line stays — `lib/promotionContext.ts` keys the new gift application by a line id that is still undefined before flush (`defaultRaw: gen_random_uuid()`). Predates CA0b; reported to the owner.

## External References

- none (`--skill-url` not passed)
