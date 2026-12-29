# Execution plan — r5-ch1a-session-aggregate

- **Date:** 2026-12-14
- **Branch:** `feat/r5-ch1a-session-aggregate`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` (v2.4.15; §3.3, §3.4, §4.1, §4.2, §5.2, §7.1 checks 3–5, §9.0–§9.3, §10, §11, §13, §14a rows 1, 2, 8, 9, 10, §16, §17 CH1a)
- **Plan step:** CH1a of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository) and wave-3 prompt pack §6
- **Reference:** closed PR #8268 at `bdb747c36a` (Step 2.12 `09e6d489bb`, C9 guard `5bcf30e047` + `c8b9531a76`), backfill `6ab5ec60f4`
- **Owner decision:** RL-15 (plan §7.3, 2026-12-14): CH1a lands ahead of cart CA3 and stays inert; CH1b waits for CA3.
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Session entities, schema migration and snapshot | inline | done | e906e9c4e6 |
| 1 | 1.2 | Session encryption map and its backfill migration | inline | done | 3d34ca3cf9 |
| 1 | 1.3 | Privacy data class for checkout sessions and the events exemption | inline | done | 037b1b42cf |
| 1 | 1.4 | Session status machine, token and redacted session-event writer | inline | done | bce745c673 |
| 1 | 1.5 | Session events, ACL features and grants | inline | done | 0c75b14ef4 |
| 2 | 2.1 | Strict session validators | inline | done | f0ec2c0dd4 |
| 2 | 2.2 | Cart checkout-view reader, buyer identity, consistency and sales-channel checks | inline | done | d1d13dd634 |
| 2 | 2.3 | Session create, update and cancel commands | inline | done | 83717b5065 |
| 2 | 2.4 | Real-Postgres schema, backfill and concurrent-create suites | inline | done | 147ea935e3 |
| 2 | 2.5 | Spec changelog line and upgrade-notes fragment | inline | done | 50d0fba315 |
| 3 | 3.1-review-fix | Review fixes: cancel row lock, 5xx store context answers 503, fork reasons, erase re-checks in-flight status | inline | done | 4207275436 |
| 3 | 3.2-review-fix | Real-Postgres proof of cancel against a concurrent supersede | inline | done | 65b4758865 |

## Goal

Land the `CheckoutSession` aggregate (entities, migration, encryption map and backfill, privacy, status machine, token, redacted audit trail, §10 events, ACL) and the `checkout.session.create`, `.update` and `.cancel` commands, with no route. The commands stay inert until CH1b; on a real app `create` answers `503 checkout_sessions_unavailable` until cart CA3 ships `cartService.getCheckoutView`.

## Scope

Paths under `packages/checkout/src/modules/checkout/` unless stated.

- `data/entities.ts`: `CheckoutSession` (§4.1: the reference's 44 columns plus `link_slot_attempt` and `pending_events`; `cart_id` not null), `CheckoutSessionStatus`, `CheckoutSessionStep`, `CheckoutSessionEvent` (append-only); both in the default export. Indexes per §4.1.
- `migrations/`: schema migration from `yarn db:generate` (two tables, `down()` drops both), backfill migration (`checkout:checkout_session`, empty `down()`) and its unit test, snapshot = main + two tables.
- `encryption.ts`: `checkout:checkout_session` (`email`, `phone`, `shipping_address`, `billing_address`).
- `privacy.ts`, `lib/privacy.ts`, `di.ts`: data class `checkout.sessions` (export + erase), `checkout_session_events` exemption.
- `lib/session-status-machine.ts` (reference table + `failed → completed`), `lib/sessionToken.ts` (no `hashCartTokenForLookup`), `lib/sessionEvents.ts` (key-name redaction as in the reference, `session_created`, `session_canceled`; a per-kind key allowlist is due before CH4 writes `failure` / `payment_result` payloads).
- `events.ts`: the whole §10 table; `acl.ts`, `setup.ts`, auth i18n labels (5 locales).
- `data/validators.ts`: strict create (cart member only), update (typed `Address`), empty cancel schemas.
- `lib/cartCheckoutView.ts` (new): local §3.1a view type, `tryResolve('cartService')`, `503` without the service or `getCheckoutView`; buyer identity via `getCustomerAuthFromRequest` (dynamic import behind `isModuleEnabled('customer_accounts')`).
- `lib/cartSessionConsistency.ts`: the C9 guard and the §7.1 check 5 channel resolution, one store-context resolution per call.
- `commands/session.ts`, `commands/index.ts`: create, update, cancel; `supersedeOpenSessionsForCart`.
- `index.ts`: `optionalRequires: ['customer_accounts']` + its capability label (module-coupling R1/R2), no `requires`.
- Tests: `commands/__tests__/session.test.ts`, `lib/__tests__/{session-status-machine,sessionEvents,sessionToken,cartSessionConsistency,cartCheckoutView}.test.ts`, `data/__tests__/validators.test.ts` (session block), `__tests__/{encryption,privacy,acl-dependencies,phase-a-non-regression}.test.ts`, backfill unit test, real-Postgres suites.
- `package.json` `test:pg-integration`: widen the path regex to `(api|commands|migrations)`.
- Spec changelog line; `upgrade-notes/unreleased/2026-12-14-checkout-session-aggregate.md`.

## Non-goals

- CH1b: every route, `runMutationGuards`, rate limits, `CheckoutSessionView`, `X-Cart-Token` resolution / `CART_TOKEN_HEADER`, expiry worker and `session_expired`, `/step` logic and the `stepChanged` emit.
- CH3: link branch (`else` throws 404), `findResumableLinkSession`, `CHECKOUT_SESSION_TOKEN_HEADER`, `CheckoutLinkCartTemplate`, the link `sales_channel_id`.
- CH2a / CH2b: flat-rate columns, `quoted_totals` / `shipping_method` shapes (kept opaque JSON), delivery schema.
- CH4: `checkout_session_attempts`, `CheckoutTransaction` changes, the §6 stale-holder release, the §3.4 `sales` gate.
- No change to `packages/cart`, `customer_accounts`, `ci.yml`, generated files; no `@open-mercato/cache` import (RL-9 is CH2a's).

## Differences from the card / reference (spec wins, R4)

| # | Card or reference | Followed instead | Source |
|---|---|---|---|
| D1 | `lib/cartPeer.ts` raw-Kysely cart reads by token | `cartService.getCheckoutView({ cartId, tenantId, organizationId })` via `tryResolve`; create takes a resolved `cartId` + scope; `503` while the method is absent | RL-15, D-R5-CH5, spec §3.3, §3.4 |
| D2 | Reference refuses every non-`active` cart | `active` and `abandoned` proceed; `merged`/`expired`/`converted` → `409 cart_not_active`; `locked` → `423 cart_locked` after the checkout-side checks | spec §9.2, pack |
| D3 | No §7.1 check 5 at creation | Channel = view `salesChannelId`, else (storefront) fresh store context `channel.salesChannelId`; none → `422 sales_channel_unresolved` | D-R5-CH9, spec §7.1 |
| D4 | Identity compares `sub` only | `sub`, `tenantId` and `orgId` must match; otherwise the unknown-cart `404` | D-R5-21, C21 |
| D5 | Supersede refuses only `submitting`/`awaiting_payment` | Also `failed` at `compensating` (`409 submit_in_progress`) and `completed` at `order_confirmed` (`409 cart_already_ordered`); supersede + insert in one transaction | spec §9.0, §4.1 |
| D6 | Concurrent create: unspecified | On the live-session unique violation, re-run supersede + insert once; a second violation answers `409 submit_in_progress`. Dated spec line | spec gap (§9.0), pack |
| D7 | Partial unique `(tenant_id, submit_idempotency_key)`; `cart_id` nullable; 44 columns | No idempotency unique; `cart_id` not null; `link_slot_attempt`, `pending_events`; the §4.1 live-session partial unique and `pending_events` partial index | spec §4.1, §14a row 2 |
| D8 | `failed` terminal | `failed → completed` (promotion after a cancel lost to a confirm) | spec §7.3, §17 merge gate |
| D9 | Create and update only; events `.created`, `.canceled` | `checkout.session.cancel` command (open / awaiting_approval → canceled, status CAS + optimistic lock); whole §10 table with spec ids (`checkout.session.cancelled`); emit after commit by the CAS winner, failures reported with `reportError` | spec §11, §10, §17; R10, R-4 |
| D10 | Non-strict `z.record(z.unknown())` validators | `.strict()` schemas, typed `Address` (ISO 3166-1 alpha-2), `consentFlags: Record<string, boolean>`; create `{ source: 'cart' }` only | spec §9.3 |
| D11 | ACL in CH1b | `checkout.sessions.view` / `.manage`, admin both, employee view, auth labels | spec §17 CH1a, §9.1 |
| D12 | No privacy coverage | Data class `checkout.sessions` (export + erase anonymizes `email`, `phone`, both addresses through the ORM), `checkout_session_events` exempt. Handler registered under its own DI key `checkoutSessionPrivacyHandler` in the same `lib/privacy.ts`: the data_exit runtime calls the handler once per data class without the class id, so one shared key would export and count each record twice | core AGENTS.md → Encryption, pack |
| D13 | Local `lib/tryResolve.ts` | Shared `@open-mercato/shared/lib/di/tryResolve` | core AGENTS.md → Cross-Module Coupling ("never add a local copy") |
| D14 | Type import of `StoreContextService` from core/ecommerce | Local structural store-context type; no new package.json dependency | pack, D-R5-18 |
| D15 | Static `customerAuth` import | Dynamic import behind `isModuleEnabled('customer_accounts')`, `optionalRequires: ['customer_accounts']` with its capability label; `requires` still absent | `yarn check:module-coupling --fail` (R1/R2), D-R5-18 |
| D16 | `Migration20261027120000` | Fresh `yarn db:generate` timestamp; backfill ported from `6ab5ec60f4` under a later timestamp | R5, pack |
| D17 | ff33a680e4 (`next/server.js`) | Dropped: the dynamic import keeps `next/server` out of the command module | pack |
| D18 | §4.2 kinds | Adds `session_created`, `session_canceled` (dated spec line); payloads redacted at the single write seam | spec gap (§4.2), pack |

## Audit items for CH1a (`.ai/analysis/pre-implement-2026-03-19-checkout-simple-checkout-release-5.md`)

- Blocker 4 / R-1, S21: backfill migration for `checkout:checkout_session` — Step 1.2 (+ real-PG suite in 2.4).
- D5 / S19: no raw peer reads — D1.
- S12: identity binds to the live cart's `customerUserId` — Step 2.2 (`getCheckoutView`).
- S26: `stepChanged` and `cartTemplate.*` declared — Step 1.5.
- S28: admin explicit list gains both features, employee view — Step 1.5.
- R-4: a caught emit failure is reported with `reportError` — Step 2.3.
- R-6: session reads through `findWithDecryption` / `findOneWithDecryption` — Steps 1.3, 2.3.
- CA1 run: `getCheckoutView` / `checkoutAttempt` stay in CA3 — D1. SA2a run: the checkout `sales` contract has no card — no `sales` gate here.
- Step audit `.ai/analysis/pre-implement-r5-ch1a.md`: absent in the primary checkout.

## Risks

- `getCheckoutView` lands in CA3 with the §3.1a shape; the local view type mirrors the spec text, so CA3 must match it (the unit tests pin the fields read).
- The concurrent-create answer (D6) is a spec gap decided here; it gets a dated spec line.
- Size: ~1,200 code / ~1,300 test lines estimated; stop and report before passing about twice that (R2).

## Implementation Plan

### Phase 1 — aggregate data layer

#### Step 1.1 — Session entities, schema migration and snapshot
Entities per §4.1/§4.2 with the indexes above; `yarn db:generate` against a throwaway `postgres:16`; keep only the checkout migration (two `create table`s + indexes; `down()` drops both); compare with the reference `Migration20261027120000`.

#### Step 1.2 — Session encryption map and its backfill migration
`encryption.ts` entry; backfill migration (later timestamp, literal id/fields, empty `down()`) and unit test; `__tests__/encryption.test.ts`.

#### Step 1.3 — Privacy data class for checkout sessions and the events exemption
`privacy.ts` data class `checkout.sessions` + exemption; `createCheckoutSessionPrivacyHandler` (find/count/export/erase; subjects matched as `scanMatchingTransactions` does: decrypted e-mail or `customer_id`; erase anonymizes through the ORM; `submitting`/`awaiting_payment` sessions block as `open_case`); `di.ts` registration; `__tests__/privacy.test.ts`.

#### Step 1.4 — Session status machine, token and redacted session-event writer
Port the three libs (D8, D18); exhaustive transition-table test, token test, redaction test.

#### Step 1.5 — Session events, ACL features and grants
`events.ts` §10 table (no `clientBroadcast`); `acl.ts` + `setup.ts` + auth i18n (5 locales); `acl-dependencies.test.ts`.

### Phase 2 — commands

#### Step 2.1 — Strict session validators
`checkoutSessionCreateSchema`, `checkoutSessionUpdateSchema`, `checkoutSessionCancelSchema` + types; tests.

#### Step 2.2 — Cart checkout-view reader, buyer identity, consistency and sales-channel checks
`lib/cartCheckoutView.ts`, `lib/cartSessionConsistency.ts`; `index.ts` `optionalRequires` + label (5 locales); `__tests__/phase-a-non-regression.test.ts`; unit tests.

#### Step 2.3 — Session create, update and cancel commands
`commands/session.ts` + `commands/index.ts`; `commands/__tests__/session.test.ts` against a mocked `getCheckoutView` (cases listed in the pack's gate).

#### Step 2.4 — Real-Postgres schema, backfill and concurrent-create suites
`migrations/__tests__/*.integration.test.ts` (up/down/up, partial unique incl. failed-at-compensating, allowed after `canceled`; backfill once/ciphertext/rerun/disabled scope) and `commands/__tests__/session.race.integration.test.ts`; widen `test:pg-integration` to `(api|commands|migrations)`.

#### Step 2.5 — Spec changelog line and upgrade-notes fragment
Dated "CH1a implemented" changelog line (cart read ahead of CA3, concurrent-create answer, two §4.2 kinds, privacy data class); upgrade fragment (tables, events, ACL + `yarn mercato auth sync-role-acls`, backfill).

### Phase 3 — review fixes (review 6337424922)

#### Step 3.1-review-fix — Review fixes: cancel row lock, 5xx store context answers 503, fork reasons, erase re-checks in-flight status
Cancel reads its row with `PESSIMISTIC_WRITE` (the optimistic-lock check is no longer check-then-act); a store-context failure with a 5xx status answers `503 checkout_sessions_unavailable` instead of `409`/`422`; one-line reasons on the `em.fork()` sites; the privacy erase re-reads with the in-flight statuses excluded. Unit tests: cancel cross-tenant 404 and optimistic-lock refusal, the 503 store case, the late in-flight session.

#### Step 3.2-review-fix — Real-Postgres proof of cancel against a concurrent supersede
`session.race.integration.test.ts`: a buyer cancel and a create's supersede race on one `open` session; exactly one `session_canceled` row and one `checkout.session.cancelled` emit; the loser of the cancel answers `409 session_not_open`. The first race test is renamed to what it proves.

Deferred from the review to CH1b (it owns the routes): refusal bodies mapped to §9.2's `{ error: <code>, message, details? }`, and request limits (length caps, e-mail format) on the session schemas.

