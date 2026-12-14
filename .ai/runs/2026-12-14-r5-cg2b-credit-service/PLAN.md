# Execution plan — r5-cg2b-credit-service

- **Date:** 2026-12-14
- **Branch:** `feat/r5-cg2b-credit-service`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (§14 Phase 3 row "CG2b" is binding; §5.4, §5.5, §6, §6.3, §6.5, §8.4, §9.2, §10, §10.1, §12 R1/R18, §13 "Phase 3 — credit", §16)
- **Plan step:** CG2b of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-3 prompt pack section 2
- **Reference:** closed PR #8268 at `bdb747c36a` (Step 1.6 `e94c9305dc`; fixes `b3fcc9ddfd`, `c497a7497c`, `2efd2b45b8`, `a5430abe79`, `9bd9c61dba`, `23d12d339d`, `50a7976f26`, `fd8452e911`, `5039ba78f4`, `591fdae4d8`, `3061da8c02`)
- **Prerequisites on `main`:** CG2a #12388, CG2a-0 #12306, CG1 #10005 (verified at `cdd9407c10`)
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Company-first credit identity read through em.execute | inline | done | 64ecc84251 |
| 1 | 1.2 | Credit events, service contract, errors and the unlocked reads | inline | done | 2259a3ed63 |
| 1 | 1.3 | Reserve, release and link under the account row lock with after-commit events | inline | done | ec02bddd9d |
| 1 | 1.4 | Settle and adjust with the savepoint unique-race handling | inline | done | a647172d90 |
| 1 | 1.5 | Scoped DI keys customerCreditService and customerCreditServiceFactory | inline | done | 90f86aa19e |
| 2 | 2.1 | Real-Postgres concurrency and Money suite | inline | done | 72cfc1c937 |
| 2 | 2.2 | Spec changelog: CG2b implemented | inline | done | 2350d927c3 |
| 2 | 2.3-review-fix | Review fixes: savepoint with its own identity map, strict reserve replay account, organization filter on child reads, settle lock note | inline | done | e8821affa3 |
| 2 | 2.4-review-fix | Re-review fix: make the lost-race regression case fail without the isolated savepoint | inline | done | 14769f0aff |

## Goal

Land `customerCreditService` and `customerCreditServiceFactory`: credit check, exposure reads, reserve, release, settle, adjust and order link under the credit-account row lock, with `Money` amounts, the five `customer_groups.credit.*` events emitted only after commit (queued and drained on the factory path), and the real-Postgres concurrency proof. Nothing calls the service in production yet (CG3a, CG3b, CG5b, CH6a).

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/`.

- `services/customerCreditService.ts` (new): `CustomerCreditService` (`checkCredit`, `getAccountExposure`, `getAccountExposures`, `reserveCredit`, `releaseCredit`, `settleCredit`, `adjustCredit`, `linkCreditReservationToOrder`), the input/result and view types, `CustomerCreditServiceError` (`idempotency_key_mismatch`, `settle_exceeds_reservation`, `reservation_not_found`, `no_account`, `invalid_buyer`, `invalid_amount`), `isCustomerCreditServiceError`, `createCustomerCreditService(em, customerGroupsService)`, the factory result type with `drainPendingEvents`, and the event payload types.
- `lib/creditIdentity.ts` (new): header comment, `CUSTOMER_TABLE`, `resolveCompanyFirstCustomerId`.
- `di.ts`: `customerCreditService` and `customerCreditServiceFactory`, both `.scoped()`, built with the resolving scope's `customerGroupsService`.
- `events.ts`: `customer_groups.credit.reserved`, `.released`, `.settled`, `.adjusted`, `.limit_exceeded` (entity `credit_account`, category `lifecycle`).
- Tests: `services/__tests__/customerCreditService.test.ts`, `services/__tests__/customerCreditService.concurrency.integration.test.ts`, `lib/__tests__/creditIdentity.test.ts`, `__tests__/di-wiring.test.ts`.
- Spec changelog line "CG2b implemented".

## Non-goals

- CG3a: credit-account routes, `customer_groups.credit_account.update` (D-R5-CG6), currency resolution and `credit_currency_unsupported`, ACL, i18n.
- CG3b: the adjust command and route, the #8820 route mapping.
- CG5a: `notifications.ts`, the `limit_exceeded` subscriber, the exposure audit worker, `CUSTOMER_ENTITY_ROLES_TABLE`, `ACCOUNT_MANAGER_ROLE_TYPE`, `resolveAccountManagerUserId`, `resolveCustomerEntityKind`.
- CG5b: order-lifecycle subscribers, the advisory lock, the `reinstate:` writes.
- CG6: `CUSTOMER_USERS_TABLE`, `resolveCustomerUserCompanyId`, the approval service, events and DI tests.
- Never in Release 5: `credit_account.*` events, action-log entries for reserve, release, settle or link (D-R5-CG2).
- RL-2: `.github/workflows/ci.yml`, any `package.json` script, `OM_CUSTOMER_GROUPS_PG_URL`, `test:pg-concurrency`.
- No migration, snapshot, i18n key, core compat shim or upgrade note (§8.4 lists none for CG2b; the DI keys and event ids are additive).

## Differences from the plan card (spec wins, R4)

| # | Card (2026-11-19) | Followed instead | Source |
|---|---|---|---|
| D1 | Decimal strings, string/BigInt minor-unit math, exported `toMinorUnits` / `formatMinorUnits` | Every amount in and out is a `Money`. The input currency selects the account; the amount is rescaled half-up to the account precision (`rescaleMoney`); writes go through `moneyToColumns`; idempotency compares with `moneyEquals`; the limit check is `compareMoney(addMoney(exposure, amount), creditLimit) > 0`; only the §5.5 Money helpers. No module-local minor-unit helpers, no `DecimalString`. `CurrencyMismatchError` is never caught | RL-13, §5.5, §6 |
| D2 | One DI key `customerCreditService`, `.singleton()`, service builds its own `CustomerGroupsService` | Two keys, both `.scoped()`: `customerCreditService` and `customerCreditServiceFactory: (em) => …`; both receive the scope's DI `customerGroupsService` (override and D-R5-37 fallback apply); every `resolveTerms` passes `organizationId` | C2, G26, §6, audit row 7 |
| D3 | `credit.limit_exceeded` and `credit.adjusted` only; reserved/released/settled "never re-landed" | All five declared and emitted, persistent, `MoneySnapshot` amounts; one event per newly written entry; `limit_exceeded` on a refused reserve with the rescaled `requestedAmount`; nothing on a replay or a lost unique race. `credit.adjusted` is declared here (spec §14 lists it under CG3b) because `adjustCredit` emits it and the typed emitter accepts only declared ids | D-R5-CG2, §10.1, plan §7.5 |
| D4 | Events emitted inline, also when the service joins a caller's transaction | A call that opens its own transaction emits after its commit; a call that joins an open transaction queues its events and the caller drains them with `drainPendingEvents()` after its own commit. A rolled-back caller publishes nothing | C2, §6.3 |
| D5 | Factory type per §6 is `(em) => CustomerCreditService` | The factory returns `TransactionalCustomerCreditService` = `CustomerCreditService` + `drainPendingEvents(): PendingCreditEvent[]`; each item carries `eventId`, `payload` and the emit `options` (persistent, tenant, organization), and `emitPendingCreditEvents` emits them exactly as the service does. Logged in the spec changelog | §6, brief |
| D6 | Identity read through `getConnection().execute`, tenant filter only, single id returned unchecked | `resolveCompanyFirstCustomerId` reads `customer_entities` through `em.execute`, filtered by `tenant_id`, `organization_id` and `deleted_at is null`, before the lock. Empty `customerIds`, or ids none of which is a live customer of the scope → `invalid_buyer` | §6.5, audit row 6, fd8452e911 |
| D7 | `sumExposure` loads every ledger row | `COALESCE(SUM(amount_amount), 0)` through `em.execute`, per account under the lock and grouped for `getAccountExposures`, restored with `restoreMoney` at the account's code and precision | §5.5, §6.3 step 3, audit row 5 |
| D8 | `sourceType` any ledger source; no sign guard; unknown `reserveIdempotencyKey` settles on the account level; released-key replay answers `allowed: false, reason: 'ok'` | `reserveCredit.sourceType` is `'checkout' \| 'order'`; reserve/settle amounts not > 0 and a zero adjust → `invalid_amount` (checked on the input and again after the rescale); unknown reservation key → `404 reservation_not_found`; a replay's `check` describes the account at call time and `reason: 'ok'` appears only with `allowed: true`; reason order `not_permitted → no_account → on_hold → limit_exceeded → ok` | §6, §6.5, §9.2, audit rows 2, 3, 8, 9 |
| D9 | Lock reads without `deletedAt` | Every account lock read filters `deletedAt: null` (and re-reads with `refresh: true`). `releaseCredit` and `linkCreditReservationToOrder` read the reserve entry by key without a lock only to learn its account, then lock it and re-read the entry under the lock. `settleCredit` knows its account from buyer and currency, so it locks first and reads the reservation under the lock, scoped by that account. One account row per call | §6.3, audit row 4, R10 |
| D10 | A lost `(tenant_id, idempotency_key)` race re-read after the transaction rolled back | Each entry is written in a savepoint (`em.transactional` inside the open transaction, precedent W1b `wmsReservationService`). Only the savepoint rolls back; the replay-or-mismatch read runs in the live transaction, so the factory path (CG3b adjust on the command `em`, #8820) answers `idempotency_key_mismatch`, never a raw error | brief, #8820 |
| D11 | `customerCreditService.concurrency.pg.test.ts` gated on `OM_CUSTOMER_GROUPS_PG_URL`, `test:pg-concurrency` script and `ci.yml` service | `services/__tests__/customerCreditService.concurrency.integration.test.ts` on testcontainers `postgres:16`, gated on `OM_PG_INTEGRATION === '1'`, selected by the existing `test:pg-integration` (CI job `documents-multi-instance`); no `ci.yml` or script change | RL-2, R7, R8 |
| D12 | — | N=20 with pool max = N and a real `customerGroupsService` per caller; the factory variant stubs the terms read (the factory-path terms read takes a second connection); an outer rollback publishes nothing and leaves no entry | §6.3, §13, brief |
| D13 | `getAccountExposure` for an unknown id answers a zero exposure | An account the scope cannot see answers `no_account` (a `Money` exposure needs the account's currency). `getAccountExposures` omits such ids from the map, as the reference did | §5.5 (exposure restored in the account currency) |

## Audit items for CG2b (`.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

The audit's "no-go" verdict covers the spec as it stood on 2026-11-19 before its remediation (spec changelog 2026-11-19 "Re-landing audit — remediation"); the blocking items C1–C5 were resolved in the spec, so it does not stop this step.

- C2: transaction model — `reserveCredit` runs its own transaction; the factory serves callers with a transactional `em`; events after the caller's commit (D2, D4, D5).
- C6: `credit.reserved`, `.released`, `.settled` declared and emitted (D3).
- Credit rows 2 (methods, `sourceType`, unknown-key link), 3 (released replay check), 4 (release pre-lock read), 5 (SQL SUM), 6 (identity `em.execute` + org filter), 7 (DI `customerGroupsService`), 8 (sign guard), 9 (`reservation_not_found`), 12 service half (duck-typed `isCustomerCreditServiceError`), 16 (event set and after-commit emission).
- G1 row lock (§6.3), G2 scope on every call and addressable release, G11 company-first identity, G12 idempotency rules, G14 money (now RL-13 `Money`), G25 the amount checked under the lock is the amount appended, G26 no method added to `CustomerGroupsService`.

## Logged decisions

- Factory-path terms read: `customerGroupsService` is the scope's DI service bound to the request `em`, so on the factory path `resolveTerms` runs on a second pooled connection while the caller's transaction is open (before the lock). Accepted per the brief and logged in the spec changelog; not worked around by constructing a `CustomerGroupsService`. The real-Postgres factory test stubs the terms read for this reason.
- `releaseCredit` writes the caller's `reason` into the encrypted `note` through `em.create` (as the reference did); the service never reads `note` or `hold_reason`.
- `linkCreditReservationToOrder` writes `linked_order_id` as an ORM write under the account row lock (spec §5.5 allows it), not through raw SQL.
- Entity reads go through `findOneWithDecryption` / `findWithDecryption` with the scope, per R10, although no encrypted value is read.
- Every Step runs inline: one tightly coupled file plus its tests; executor dispatch would re-derive the same context.

## Implementation Plan

### Phase 1 — service and wiring

#### Step 1.1 — Company-first credit identity read through em.execute
`lib/creditIdentity.ts`: header comment, `CUSTOMER_TABLE = 'customer_entities'`, `resolveCompanyFirstCustomerId(em, customerIds, scope)` returning the first company among the live customers of the scope, else the first live id, else `null`; one `em.execute` filtered by tenant, organization and `deleted_at is null`; ids that are not uuids are ignored. Unit test.

#### Step 1.2 — Credit events, service contract, errors and the unlocked reads
`events.ts`: the five credit ids. `services/customerCreditService.ts`: types, `CustomerCreditServiceError`, `isCustomerCreditServiceError`, buyer resolution (`invalid_buyer`), the Money boundary (account by currency, `rescaleMoney` half-up), SQL exposure (single and grouped), `checkCredit`, `getAccountExposure`, `getAccountExposures`, `createCustomerCreditService`. Unit tests on Money fixtures with a fake `EntityManager` that answers the SQL reads.

#### Step 1.3 — Reserve, release and link under the account row lock with after-commit events
`reserveCredit` (§6.3 steps 1–5, idempotency rules 1–3, `limit_exceeded` event, savepoint write), `releaseCredit` (rule 4), `linkCreditReservationToOrder` (rule 6), event payload builders, the pending-event queue with `drainPendingEvents` and `emitPendingCreditEvents`. Unit tests: rescale, sign rule, replay check, released key, `sourceType` narrowing, one event per new entry, none on replay, queue-and-drain on a joined transaction, unknown-key link.

#### Step 1.4 — Settle and adjust with the savepoint unique-race handling
`settleCredit` (rule 5, `reservation_not_found`, `settle_exceeds_reservation`, replay by account), `adjustCredit` (rule 8 replay by `(tenantId, creditAccountId, idempotencyKey)` comparing type, `moneyEquals` amount and `relatedEntryId`), unique-violation → replay or mismatch. Unit tests including a cross-account key on the fake unique constraint.

#### Step 1.5 — Scoped DI keys customerCreditService and customerCreditServiceFactory
`di.ts` registrations; `__tests__/di-wiring.test.ts`: both keys resolve, `customerGroupsService` gains no credit method, the factory binds to the `em` it is given, a scope override of `customerGroupsService` is the one the credit service calls.

### Phase 2 — proofs and docs

#### Step 2.1 — Real-Postgres concurrency and Money suite
`services/__tests__/customerCreditService.concurrency.integration.test.ts` on testcontainers `postgres:16`, gated on `OM_PG_INTEGRATION`: (a) N=20 standalone, pool max = N, real `customerGroupsService`; (b) N=20 each inside an outer transaction through the factory; (c) outer rollback; (d) #8820 cases incl. the savepoint path; (e) organization isolation (sequential, concurrent with either winner, link); (f) grouped exposures; (g) Money rescale, exact large amounts, column round-trip, `balance_after` = SUM; (h) person + company resolution inside an outer transaction.

#### Step 2.2 — Spec changelog: CG2b implemented
Dated changelog entry with the logged differences: the factory result type with `drainPendingEvents`, `credit.adjusted` declared here, the factory-path terms read, the savepoint write, `no_account` from `getAccountExposure`.

#### Step 2.3-review-fix — Review fixes: savepoint with its own identity map, strict reserve replay account, organization filter on child reads, settle lock note
Independent review findings: open the savepoint with `{ clear: true }` so a lost race cannot roll back the caller's unflushed inserts; a reserve key held by another account (also of the same organization and currency) answers `idempotency_key_mismatch`; `hasRelease` and `computeOpenAmount` also filter on `organizationId`; the spec changelog records the settle lock order. Tests: the savepoint option, the same-organization second-company key, and a real-Postgres lost race next to the caller's pending insert.

#### Step 2.4-review-fix — Re-review fix: make the lost-race regression case fail without the isolated savepoint
The re-review found the real-Postgres case non-discriminating (AUTO flush and commit order hid the leak). The case now runs the caller's transaction in `FlushMode.COMMIT` with a pending `CustomerCreditAccount` insert; it fails without `{ clear: true }` (row lost) and passes with it.

## Risks

- The savepoint write relies on MikroORM's nested `em.transactional` (savepoint) on the joined transaction; proven by the real-Postgres #8820 cases.
- The N=20 test with pool = N depends on the standalone path holding one connection per caller: identity and terms reads run before `begin` and release their connection.
- CI's `documents-multi-instance` job has 15 minutes for every package's suites; the new suite shares one container and keeps N=20 cases short.

## External References

None (`--skill-url` not passed).
