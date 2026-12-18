# Execution Plan — r5-ch1b-session-routes

**Date:** 2026-12-18
**Slug:** r5-ch1b-session-routes
**Branch:** feat/r5-ch1b-session-routes
**Base:** `origin/main` at `bde665a5ee` (CH0a #10035, CH1a #12586, CA3 #12950 merged)
**Source spec:** .ai/specs/2026-03-19-checkout-simple-checkout.md (v2.4.16) — §3.3, §3.4, §4.1, §4.2, §5.2, §9 intro, §9.0–§9.3, §10, §11, §12, §13, §14a rows 7, 14, 21 and the upgrade steps, §16 session paths and Security, §17 CH1b
**Re-landing plan:** step CH1b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-3, RL-7, RL-15, RL-28, RL-35; §7.6 checkout bullets); wave-6 pack part `CH1b`
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: `09e6d489bb` (routes, sessionView, worker), `39fd8aa694` (identity binding), `c8b9531a76` (Findings 2 and 10), `ccb8bc0f15` and `f0fadba93d` (expiry sweep leaves link counters alone). Everything else is new work.
**Tracking issue:** #13099 (wave 6); Refs #8822
**Claim run id:** 4574fb21-9abc-4f59-a94f-c137023236a1

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec text: §4.2, §5.2, §9.0, §9.2, §9.3, §12, §14a and §16 docs prerequisites | inline | done | c21b50c656 |
| 1 | 1.2 | Unique indexes MikroORM 7 ignores: entities, snapshot, snapshot test | inline | done | d215cbba34 |
| 1 | 1.3 | Session view and step rules (lib/sessionSteps.ts, lib/sessionView.ts) | inline | done | 283a4e3a2f |
| 1 | 1.4 | Session-route plumbing: cart-token read, resolveCurrentSession, §9.2 mapper, schema limits, rate-limit keyOverride and configs, i18n | inline | done | e9c8097a84 |
| 1 | 1.5 | Buyer routes: POST /sessions, GET/PATCH /current, /step, /cancel | inline | done | af64ec01d4 |
| 2 | 2.1 | Staff routes: GET /sessions and GET /sessions/:id | inline | done | 56e5377587 |
| 2 | 2.2 | Expiry worker expire-checkout-sessions | inline | done | bf22a191f5 |
| 2 | 2.3 | Real-PostgreSQL expiry suite and test:pg-integration regex | inline | done | e35a1bdb31 |
| 2 | 2.4 | Schedules for every tenant: ensureCheckoutSessionSchedules, setup.ts, checkout.register-schedules upgrade action | inline | done | 610a5699d6 |
| 2 | 2.5 | Integration specs TC-CHKT-053…056, upgrade-notes fragment, spec changelog | inline | done | d0402d69fe |
| 2 | 2.6-gate-fix | Final gate: the buyer command context names its tenant (core auth-null guard) | inline | done | 93795615ad |
| 2 | 2.7-gate-fix | Final gate: TC-CHKT-054 links its buyer to a company so the cart read identifies the guest cart | inline | done | c8806d2fa6 |
| 2 | 2.8-gate-fix | Final gate: the TC-CHKT-054 buyer company joins a b2b group (the buyer digest covers groups), final gate record | inline | done | 30c24bbaf2 |
| 2 | 2.9-review-fix | Review: per-IP limits without a client IP, create store-scope 404, consentFlags caps, 503 before the token peek | inline | done | cba45f898d |

## Goal

Buyers create, read, patch, navigate and cancel a checkout session over HTTP; staff list and read sessions; abandoned sessions expire; existing tenants get the expiry schedule.

## Scope

Steps 1–10 of the wave-6 CH1b implementation prompt map 1:1 to rows 1.1–2.5 above (prompt Step N = row N in order).

## Non-goals

The link branch of `POST /sessions` (CH3); delivery-options, delivery, payment-methods, payment, `quoted_totals` clearing, invalidation storage (CH2a, CH2b); submit, result and the submit limits (CH5a); request-approval (CH6b); the PO rule (CH6a); the other four schedules and their action (CH5b); admin force actions and viewer pages (B.6); step skipping for a known buyer (D-CH1b-2); `transactions[]` on `GET /sessions/:id`; any cart file; `ci.yml`; `@open-mercato/cache`; other modules' `options: { unique: true }` sites.

## Owner decisions

- D-CH1b-1 = A (2026-12-18): module-owned upgrade action `checkout.register-schedules` at 0.12.0, expiry schedule only. CH5b ships `checkout.register-recovery-schedules`.
- D-CH1b-2 = A (2026-12-18): no step skipping in B.1; `requiredSteps` is all five steps; dated "not built yet" line in §5.2.

## Differences from the card / reference (R4: the spec wins)

- D1. `/step`, `/cancel`, mutation guards on every buyer write, the full `CheckoutSessionView`, the §9.2 refusal bodies and the session-schema request limits are new work (spec §9.0/§17, CH1a review deferral).
- D2. Cart reads go through CA3's `cartService.getCheckoutView` and `resolveCheckoutCartByToken` via `tryResolve`; `lib/cartPeer.ts` is not ported (D-R5-CH5).
- D3. The reference binding falls back to the session's creation-time `customerUserId` when the cart cannot be read. The spec binds to the live cart only (§9.0, §13, C21): a null view is the uniform 404.
- D4. The reference `sessionView.ts` returns `paymentIntentRef` and `failureDetail`; §9.3 forbids both (and `tokenHash`, the reservation keys, `submitIdempotencyKey`).
- D5. The reference expiry worker emits with `.catch(() => undefined)` and no `fromStatus`; this port emits after commit through CH1a's after-commit emit (reportError on failure), sends `cartId` and `fromStatus`, and writes `session_expired` with payload `fromStatus` (not `previousStatus`).
- D6. Upgrade actions are module-owned since #10475 (`upgrades.ts` + `defineUpgradeAction`); the spec's DI key `checkoutScheduleUpgradeRegistrar` and the `configs` action are obsolete. §12 and §14a row 21 are reworded in Step 1.1.
- D7. Mutation-guard `resourceKind` is `checkout.session` (the command's optimistic-lock resource kind, as cart uses `cart.cart`), not the entity id `checkout:checkout_session` that §9 names.
- D8. Plan §7.6: `checkout_transactions` and `checkout_links.slug` unique indexes declared with `@Index({ options: { unique: true } })` (ignored by MikroORM 7) become `@Unique` under their deployed names; snapshot refreshed, no SQL.
- D9. `GET /sessions/:id` returns at most 500 events, oldest first, plus `canViewPii` (as the transactions routes do); `GET /sessions` caps `pageSize` at 100 rather than refusing a larger one, matching `GET /transactions`.
- D10. The 429 body message is the new `checkout.sessions.errors.rate_limited` key (5 locales), not an English literal.
- D11. `stableUuidFromString` and the scheduler guard move from `setup.ts` to `lib/scheduling.ts` so the transaction-expiry and session-expiry registrations share them; the transaction schedule is unchanged. The upgrade-actions `shippedUpgradeActions.ts` helper is not touched: `@open-mercato/upgrade-actions` has no dependency on `@open-mercato/checkout`, and adding one is out of scope.
- D12. A storefront host whose store belongs to another tenant or organization answers the uniform 404: in `resolveCurrentSession` for every `/current` route, and in `assertCartReadyForCheckout` for create (the cart token resolves globally, so without it a tenant-B cart token on a tenant-A host answered `409 cart_store_mismatch`, an existence oracle). Needed for the TC-CHKT-053/054 "another tenant" cases.
- D13 (review). With no known client IP (`RATE_LIMIT_TRUST_PROXY_DEPTH=0`, the default), the per-IP create and mutate keys fall back to the cart / session token hash instead of the limiter's one shared fallback bucket (`noClientIpKey` option on `enforceCheckoutRateLimit`). Create also checks the request host's store scope unconditionally, like `/current`, so a store-less cart of another tenant gets the uniform 404 too.
- D14 (review). `consentFlags` capped at 50 keys of at most 64 characters (D1 capped every other field). `/current` checks `cartService.getCheckoutView` availability before the token peek, so an unknown token answers 503 like a real one when cart is down (§3.4).

## Risks

- Size: the prompt estimates ~1.9× the card on code. Split line ~1,600 code lines: `/step`, `lib/sessionSteps.ts` and the view's step fields move to a CH1c.
- Real-Postgres suites and Playwright specs may not run locally; the PR body says so when CI is their first run.

## External References

None (`--skill-url` not used).
