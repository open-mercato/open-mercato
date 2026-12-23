# Execution Plan — r5-ca2-cart-identity-binding

**Date:** 2026-12-14
**Slug:** r5-ca2-cart-identity-binding
**Branch:** fix/r5-ca2-cart-identity-binding
**Base:** `origin/main` at `cdd9407c10` (CA1 #12389 and CA0 #10008 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.10) — §5.2 trigger 2, §6a.1a last bullet, §8.2, §8.3, §8.4 (D-R5-21, X1), §10 binding rule and route table, §14 TC-CART-BIND-01…06, §15 row CA2, §15a uniform `404`, §16a D-R5-21 row
**Re-landing plan:** step CA2 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-17 closed 2026-12-15: waiver signer `adeptofvoltron`)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`; original Step 2.9 `0ac273199e` (the D-R5-21 half only: `lib/currentCartRoute.ts`, the `sourceToken` hunk of `commands/merge.ts`, `lib/__tests__/currentCartRoute.identity-binding.test.ts`, the three `merge.test.ts` cases) and fix commit `ff33a680e4`
**Claim run id:** dee7a6f5-f73e-459c-aed4-b0e8f3a1f24a

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Optional customer_accounts dependency: customer-session helper, capability label, next/server.js | inline | done | 0ffbab3adb |
| 1 | 1.2 | Identity binding at the top of resolveCurrentCart | inline | done | 050b88b6d7 |
| 1 | 1.3 | Merge sourceToken identity check before and under the cart locks | inline | done | 1f9f39af8f |
| 1 | 1.4 | One-direction guard in cart.reprice under the cart lock | inline | done | 28f082de39 |
| 1 | 1.5 | Real-PostgreSQL merge identity race on the CA0b harness | inline | done | 6264d1a737 |
| 2 | 2.1 | OpenAPI 404 descriptions and the storefront cart API docs | inline | done | d7748a69c1 |
| 2 | 2.2 | TC-CART-BIND-01-06 Playwright suite | inline | done | 76a7394767 |
| 2 | 2.3 | Upgrade note, security-exception record and spec rev 10.11 | inline | done | 9acec0515b |
| 3 | 3.1 | Name the core-team waiver signer in the security-exception record (RL-17) | inline | done | 8cd093dda5 |
| 4 | 4.1-review-fix | Review fixes: identity re-checks on every row cart.get reads, buyer before status in reprice, merge target and undo survivor under the locks | inline | done | 838d8edb0b |

`Exec` is `inline` for every Step: Steps 1.2–1.4 share one design (the session read of 1.1, the uniform `404`), and this run is itself a delegated session. Step 3.1 waited for the owner (RL-17). The core-team waiver was granted by `adeptofvoltron` on 2026-12-15 ([acknowledgement](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)), so the PR left draft.

## Goal

An identified basket (`carts.customer_user_id` set) answers on every `/api/cart/current/*` route, and as the `sourceToken` of `POST /current/merge`, only to its own buyer's customer session. Every other request gets the unknown-cart `404` and nothing runs: no re-price, no re-identification, no activity stamp.

## Scope (packages/cart/src/modules/cart unless stated)

- `lib/customerSession.ts` (new): `resolveCustomerSessionUserId(request)` — `null` without a request or with `customer_accounts` disabled (`hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')`), otherwise `getCustomerAuthFromRequest` loaded by dynamic `import()` (as `readPortalSession` in `ecommerce/lib/buyerContext.ts`), returning `auth.sub` or `null`. The only cart file that references `customer_accounts`.
- `index.ts`: `optionalRequires: ['customer_accounts']`; `cart.optionalRequires.customer_accounts` in `i18n/{de,en,es,ko,pl}.json` and byte-identical in `packages/core/src/compat/locales/cart/*.json`.
- `packages/core/src/modules/customer_accounts/lib/customerAuth.ts`: `next/server.js` (ff33a680e4).
- `lib/currentCartRoute.ts`: private `peekCartCustomerUserId` (forked em, `findOneWithDecryption` on `tokenHash` + `tenantId` + `organizationId` + `kind: 'basket'`, fields `id`, `customerUserId`; writes nothing) and the check at the top of `resolveCurrentCart`, before `cart.get`.
- `commands/merge.ts`: the `sourceToken` identity check twice — before the lock right after the "source cart not found" guard (session resolved once there), and under the locks after `em.refresh` and the token-hash re-check, against the refreshed `guestCart.customerUserId`, before `recordBasketMutationActivity`. Both answer `notFound('[internal] source cart not found')`.
- `commands/cart.ts` `repriceCartCommand`: after `em.refresh(cart)` and `assertCartActiveUnderLock(cart)`, a `buyer_context_changed` reprice whose re-read `customerUserId` is non-null and differs from `input.customerUserId` throws `notFound('[internal] cart not found')`.
- `api/current/**/route.ts` (8 files, 9 handlers): the openApi `404` descriptions name "an identified cart without its buyer's customer session"; merge also names an identified `sourceToken` cart of another buyer. No handler logic change.
- `apps/docs/docs/api/cart.mdx`: intro, the GET `404` bullet, the merge `sourceToken` paragraph.
- Tests: `lib/__tests__/customerSession.test.ts`, `lib/__tests__/currentCartRoute.identity-binding.test.ts` (6 ported + 3), `commands/__tests__/merge.test.ts` (3 ported + the in-lock case), `commands/__tests__/cart.test.ts` (reprice guard), `commands/__tests__/mergeIdentityBinding.realCommands.integration.test.ts` (real PostgreSQL), `__integration__/TC-CART-BIND-01-06-identity-binding.spec.ts` + `helpers.ts`.
- `upgrade-notes/unreleased/2026-12-14-cart-identified-basket-session.md`, `upgrade-notes/security-exceptions/2026-12-14-cart-identified-basket-session.md`, spec changelog rev 10.11.

## Non-goals

- `resolveIdentifiedBasketByToken`, the proposal routes, BIND-04 and their fragment (CA9b).
- `resolveTrustedCartBuyerIdentity`, the `systemActor` branch and the D-R5-22 half of `0ac273199e` (`commands/cart.ts` seeding, `cart.test.ts`) (CA2b); `'admin_reprice'` (CA4a).
- `POST /current/request-approval` and its BIND-01 row (CA7); the identity assertion in `lock({ request })` (CA3).
- Checkout session routes (D-R5-33, CH1b) and assisted-selling buyer routes (AS5).
- Building `PATCH /current` (absent on `main` and in the reference; recorded in the spec changelog).
- `lib/sessionBinding.ts` (CA1's checkout-session binding) is not reused or renamed.
- No `ci.yml` change (RL-2). No `UPGRADE_NOTES.md` edit (fragment only, R9). No migration.

## Differences from the plan card (spec wins, R4)

| # | Card (plan §9 CA2) | This PR (spec §15 CA2, rev 10.10, and the wave-3 prompt) |
|---|---|---|
| 1 | Paths `packages/core/src/modules/cart`; gate `yarn workspace @open-mercato/core test` | `packages/cart/src/modules/cart` (#11938); `yarn workspace @open-mercato/cart test` |
| 2 | Tests: the reference unit tests only | Also `TC-CART-BIND-01/02/03/05/06` as Playwright (spec gate, audit I15); BIND-04 → CA9b, BIND-01's request-approval row → CA7, its `PATCH /current` row has no route |
| 3 | Static `getCustomerAuthFromRequest` import in `currentCartRoute.ts` and `merge.ts` | `optionalRequires: ['customer_accounts']` + capability label (×2 copies) + module guard + dynamic import in one helper file, because `yarn check:module-coupling --fail` flags an undeclared cart → customer_accounts reference (R1) |
| 4 | Route-edge peek alone | Plus the one-direction guard under CA0b's reprice lock (spec §8.4 "Consequences", first bullet): closes the anonymous-peek / concurrent-identify race. Spec-driven addition beyond the reference |
| 5 | `sourceToken` check once, before the lock | Twice: before the lock and under the locks after the refresh (main gained CA0's locks and #12169's in-lock activity since the reference), so a refused merge stamps no activity and a source identified meanwhile is never adopted or summed |
| 6 | `UPGRADE_NOTES.md` entry | Fragment `upgrade-notes/unreleased/…` + security-exception record (`waiver_by: adeptofvoltron`, RL-17 closed 2026-12-15) + `security` label (precedents #12250, #12073) |
| 7 | — | openApi `404` descriptions of the eight route files and `apps/docs/docs/api/cart.mdx` (D-R5-21 changes the public storefront API) |
| 8 | Labels `bug` · `needs-qa` · `priority-high` · `risk-high` | Plus `security` |

## Implementation decisions

- **One helper for the session read.** `lib/customerSession.ts` holds the module guard and the dynamic import, so `currentCartRoute.ts` and `merge.ts` never reference `customer_accounts` and the R2 guard lives once. The dynamic import keeps `customerAuth.ts` (and its `next/server` import) off the boot path of `commands/merge.ts`.
- **Fail closed.** `getCustomerAuthFromRequest` already collapses an invalid, expired, staff-audience or unvalidatable token to `null` (`resolveCustomerAuthFromRequestDetailed`); `null` on an identified basket is the `404`. The identity is `auth.sub`, never `routeContext.customerUserId` (cached buyer context) or a body field.
- **Merge session read.** The merge command resolves the session once, before the locks, unconditionally (one JWT check per merge, a login-time call), so no session I/O runs while the cart locks and the transaction are held. A context without `request` resolves `null`: an identified source is refused.
- **Reprice guard placement.** Inside the locked phase only, keyed on `trigger === 'buyer_context_changed'`; `cart.get` lets the `404` through (it is not a read-reprice yield), and `mapRouteErrorToResponse` returns `{ error: '[internal] cart not found' }` — the body of `notFoundCartResponse()`.
- **Peek scope.** Tenant, organization and `kind` as the brief says; no `storeId` filter: a cross-store token still collapses to `null` in `cart.get` after the peek, so the outcome is the same uniform `404`.

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md` (verdict: conditional, no no-go):
- **I15** — integration suites per slice: the BIND Playwright suite ships here (the reference has none).
- **R6 / I18** — "every `/current/*` route" means the routes that exist. `POST /current/reprice` was withdrawn in rev 10.1; `PATCH /current` is in §10 and BIND-01 but on neither `main` nor the reference: recorded in rev 10.11, not built.
- **I7** — the `lock({ request })` identity assertion is CA3, not here.
- No step audit `.ai/analysis/pre-implement-r5-ca2.md` exists in the primary checkout.

From the run folders on main: CA0 Step 1.4-review-2 (routes pass the token hash; merge, undo and line commands re-check it under the lock — kept, the identity re-check sits right after it); CA1 (identity binding out of its scope; `lib/sessionBinding.ts` is the checkout-session binding and is not touched).

## Overlap

Open PRs, not taken over: #9582 (`customerAuth.ts` lines 1–5, `getCustomerAuthFromRequest` may rethrow 403/503 when the portal is disabled — the store edge calls it first, so no new oracle), #10806 (`merge.ts`, adjacent `requiredFeatures` hunk), #12321 (cart `i18n/*.json` and their core copies). Build on main; merge main in if one of them merges during the run.

## Implementation Plan

### Phase 1 — Binding

- **1.1 Optional customer_accounts dependency: customer-session helper, capability label, next/server.js.** `lib/customerSession.ts`; `index.ts` `optionalRequires`; the label in 5 + 5 locale files; `customerAuth.ts` one-liner. `lib/__tests__/customerSession.test.ts`: no request → `null` without importing; module disabled → `null`; session → `sub`; no session → `null`.
- **1.2 Identity binding at the top of resolveCurrentCart.** `peekCartCustomerUserId` + check before `cart.get`. `lib/__tests__/currentCartRoute.identity-binding.test.ts`: the six reference cases, plus staff JWT (auth `null`) → `null`; `customer_accounts` disabled → identified `null`, guest unchanged; the peek runs before `commandBus.execute`.
- **1.3 Merge sourceToken identity check before and under the cart locks.** `commands/merge.ts`; `merge.test.ts`: the three reference cases with the customerAuth mock, a source identified under the locks (`404`, no activity stamp, nothing merged), existing cases with an identified source get the mock.
- **1.4 One-direction guard in cart.reprice under the cart lock.** `commands/cart.ts`; `cart.test.ts`: X → `null` and X → Y refused with the uniform `404` and nothing written; `null` → X and X → X with changed groups allowed; `cart.get` surfaces the `404`.
- **1.5 Real-PostgreSQL merge identity race on the CA0b harness.** `commands/__tests__/mergeIdentityBinding.realCommands.integration.test.ts`: hold the source's cart lock, start `cart.merge` (pre-lock check passes on a guest source), identify the source from another transaction, release; the merge answers `404`, writes no merge log, moves no line, stamps no activity.

### Phase 2 — Contract docs and HTTP proof

- **2.1 OpenAPI 404 descriptions and the storefront cart API docs.** Eight route files; `apps/docs/docs/api/cart.mdx`.
- **2.2 TC-CART-BIND-01-06 Playwright suite.** `__integration__/TC-CART-BIND-01-06-identity-binding.spec.ts` (`dependsOnModules: ['cart', 'ecommerce', 'customer_accounts', 'sales']`, own fixtures, cleanup in `finally`); `helpers.ts`: optional headers on `createStorefrontCart`, `customer_user_id` and `updated_at` in `readCartRow`.
- **2.3 Upgrade note, security-exception record and spec rev 10.11.** Fragment with the three storefront/operator instructions; record (`surface: "/api/cart/current/* (STABLE §7)"`, `classification: STABLE`, `waiver_by: pending`, spec path); spec changelog and header.

### Phase 3 — Owner sign-off

- **3.1 Name the core-team waiver signer in the security-exception record (RL-17).** `waiver_by: <login>` once a core-team member acknowledges the waiver on the PR (BACKWARD_COMPATIBILITY.md "Emergency Security Exception", condition 5). Owner action. Done 2026-12-15: `waiver_by: adeptofvoltron`, acknowledged on the PR ([comment](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)).

### Phase 4 — Review fixes

- **4.1-review-fix Review fixes: identity re-checks on every row cart.get reads, buyer before status in reprice, merge target and undo survivor under the locks.** From the independent `om-code-review` pass (finding 3): `cart.get` answers `found: false` for an identified basket whose owner differs from the presented buyer, on its first read and on the stored row it returns when a read-triggered reprice yields; `assertBuyerIdentityChangeAllowed` runs before `assertCartActiveUnderLock`; `cart.merge` re-checks the session cart's owner under the locks; `cart.mergeUndo` re-checks the survivor's against the route context. Unit cases for each; spec rev 10.11 bullets.

## Review disposition (independent `om-code-review` pass, 2026-12-14)

| # | Finding | Severity | Disposition |
|---|---|---|---|
| 1 | Security-exception record has `waiver_by: pending` | blocker | Resolved in Step 3.1: waiver granted by core-team member `adeptofvoltron` ([comment](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)) |
| 2 | Second session read; compare with `routeContext.customerUserId` instead, drop `optionalRequires` and `next/server.js` | major | Declined: spec §8.4 and the CA2 brief ("Must keep") require the identity from `getCustomerAuthFromRequest` with its live session check, never the cached buyer context. The extra read runs only for identified carts (and once per login-time merge). The race guards inside the commands compare with the route context resolved from the same session |
| 3 | Race half closed: `cart.get` yield path returns the stored cart; merge target and undo survivor not re-checked under the locks | minor | Fixed in 4.1-review-fix |
| 4 | `next/server.js` edit is unrelated core change | nit | Declined: on the card's Must keep list (ff33a680e4); CH1a's checkout command import needs it |

Also found while running `TC-CART-BIND-03`: trigger 2 fires only on a `buyer_digest` change, and the digest carries no customer user id, so a buyer whose digest equals an anonymous request's leaves a guest basket a guest basket on `GET /current` (pre-existing, unchanged here). The suite uses a grouped buyer; recorded in spec rev 10.11 and as a follow-up.

## Risks

- **Size (R2):** pack estimate ~110 code / ~750 tests (card 80 / 260 is stale). Split rule: past ~220 code or ~1,500 test lines → stop and propose CA2 (route edge + reprice guard) / CA2-merge (the `sourceToken` checks).
- **Behaviour change on STABLE §7 routes, no bridge:** storefronts that replay a kept token after logout get `404` (D-R5-21, Ask First approved). The named core-team waiver (RL-17) is granted by `adeptofvoltron` ([comment](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)); Step 3.1 records it.
- **Playwright needs the app.** If it cannot be started locally, the PR body says CI is the first run of TC-CART-BIND-01-06.
- Real-PG suites need Docker (testcontainers); without it CI is their first run.
