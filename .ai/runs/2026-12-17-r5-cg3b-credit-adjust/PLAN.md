# Execution plan — r5-cg3b-credit-adjust

**Date:** 2026-12-17
**Slug:** r5-cg3b-credit-adjust
**Branch:** feat/r5-cg3b-credit-adjust
**Source spec:** .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md
**Re-landing plan:** .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md (card CG3b, §9.3; not on main)
**Tracking issue:** #12949
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); fork commits 122ee35173, c497a7497c, 2efd2b45b8, f60f629db5, 9e9c543aa0, 23d12d339d, a4d10c90ef

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec changelog, §6.5 redo line and upgrade-notes fragment | inline | done | aac7c77525 |
| 1 | 1.2 | Credit adjust request and command schemas | inline | done | 3bfe862d74 |
| 1 | 1.3 | Undoable customer_groups.credit.adjust command with redo | inline | done | da40b606ed |
| 2 | 2.1 | POST credit-accounts/:id/adjust route | inline | done | 39d4b2467f |
| 2 | 2.2 | TC-CGRP-033 credit-account adjust integration spec | inline | done | e8e89bda88 |

## Goal

Operators post a signed manual credit adjustment (also how a payment is recorded without a payments integration, D-R5-2) through the undoable command `customer_groups.credit.adjust` and `POST /api/customer_groups/customer-groups/credit-accounts/:id/adjust`. The ledger entry and the audit log commit together; undo appends the inverse entry; redo posts a fresh entry. Fixes #8820.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/` unless stated.

- `commands/adjustCredit.ts` (new): `isUndoable`, `atomicWrite`, `atomicReplay`, `execute`, `buildLog`, `undo`, `redo`; service built with `customerCreditServiceFactory(ctx.transactionalEm)`; events drained and emitted after commit; §9.2 error table inside the command; CRUD cache invalidation after commit.
- `api/customer-groups/credit-accounts/[id]/adjust/route.ts` (new) + `openApi`.
- `data/validators.ts`: adjust base/request/command schemas after `CustomerCreditLedgerListQuery`.
- `commands/creditAccounts.ts`: export `actorUserIdFromContext`; reworded `invalidAmountError` fallback.
- i18n: five module locales + five byte-identical compat copies (`packages/core/src/compat/locales/customer_groups/`).
- Unit tests: `commands/__tests__/adjustCredit.test.ts`, `api/customer-groups/credit-accounts/[id]/adjust/__tests__/route.test.ts`, validators.
- Playwright `__integration__/TC-CGRP-033-credit-account-adjust.spec.ts`.
- `upgrade-notes/unreleased/2026-12-17-customer-groups-credit-adjust.md`; spec §18 entry + §6.5 redo line.

## Non-goals

- Adjust dialog, prepaid warning, "payments are not settled automatically" panel text (CG4).
- An exposure floor (rejected by D-R5-CG3).
- Changes to `customerCreditService.ts`, `events.ts`, `di.ts`, `acl.ts`, `setup.ts`, auth i18n, entities, migrations, `encryption.ts`.
- `authorizeReplay` re-checks (platform-wide gap, no customer_groups command has one).
- Cache invalidation for reserve/release/settle (service operations; pack note).
- The reference UPGRADE_NOTES bullet on namespaced adjustment keys.

## Differences from the card (spec wins, R4)

1. **Paths.** Module lives in `packages/customer-groups` (#11938); reference read from `packages/core/src/modules/customer_groups` at `bdb747c36a`.
2. **Money (RL-13).** Body `{ amount: MoneyInput, note, idempotencyKey? }`, `.strict()`; the command checks currency = account currency, `fitsCurrencyPrecision`, non-zero, and builds `createMoney(amount, accountCurrency)`. No 2-dp regex, no number refine. Undo payload stores a `MoneySnapshot`; undo posts `negateMoney(restoreMoney(snapshot))`. Responses are `serializeMoney` (`'150'`, `'-50'`).
3. **Atomicity (audit row 22).** `atomicWrite` + `atomicReplay`; the service is `customerCreditServiceFactory(ctx.transactionalEm)`; drained events are emitted inside `onTransactionLifetimeComplete(…, committed)`. The reference resolved the request-scoped service (not atomic).
4. **Error table (§9.2, audit row 12, #8820).** Mapped by shape inside the command: `idempotency_key_mismatch` 409, `invalid_amount` 400, `invalid_buyer` 400, `no_account` 422; messages from `customer_groups.errors.<code>`. Reference: every non-mismatch code 422 and `instanceof`.
5. **Message keys.** Card keys `creditIdempotencyKeyMismatch`, `creditAdjustRejected`, `creditAdjustAmountInvalid` replaced by `errors.<code>`; `errors.invalid_amount` reworded in ten locale files.
6. **Scope.** `creditAccountScopeFromContext` + `findCreditAccountInScope` in route and command (explicit-empty scope stays denied); reference used `em.findOne` + `ctx.organizationIds`.
7. **Redo (new).** `redo` runs the execute path without the client key (fresh `adjust:auto:<uuid>`), else the bus's `execute(__redoInput)` replay would return the original entry and change nothing. Dated §6.5 line.
8. **Cache.** CRUD cache entry of the account invalidated after a committed execute/undo/redo.
9. **Actor.** `createdByUserId` via the uuid-validated `actorUserIdFromContext` (reference used raw `auth.sub`).
10. **Exposure floor.** Decided by D-R5-CG3: no floor; a negative exposure is asserted.
11. **Test id.** TC-CGRP-033 (free on main and open PRs, checked 2026-12-17).

## Audit rows (`.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

- **10** (adjust key wording): keys `adjust:client:<key>` / `adjust:auto:<uuid>` / `undo:<entryId>` as §5.5.
- **12** (§9.2 codes, shape, duck-typed guard, #8820): error table by `isCustomerCreditServiceError` in command and route.
- **16** (emission after the outer commit): events drained from the factory service and emitted on the committed outcome only.
- **22** (adjust atomicity, exposure floor): entry + audit log in one transaction; no floor (D-R5-CG3).

No step audit `.ai/analysis/pre-implement-r5-cg3b.md` exists.

## Implementation Plan

### Phase 1 — Contracts and command

#### Step 1.1 — Spec changelog, §6.5 redo line and upgrade-notes fragment
- Spec §18 entry (2026-12-17, CG3b) and the §6.5 line after rule 8.
- `upgrade-notes/unreleased/2026-12-17-customer-groups-credit-adjust.md`.

#### Step 1.2 — Credit adjust request and command schemas
- `customerCreditAdjustBaseSchema`, `customerCreditAdjustRequestSchema` (`.strict()`), `customerCreditAdjustCommandSchema` (`creditAccountId` uuid, `amount: z.unknown()`), inferred types.
- Validators unit test.

#### Step 1.3 — Undoable customer_groups.credit.adjust command with redo
- `commands/adjustCredit.ts`, export `actorUserIdFromContext`, reworded `invalidAmountError` fallback, i18n keys (module + compat).
- `commands/__tests__/adjustCredit.test.ts`.

### Phase 2 — Route and integration coverage

#### Step 2.1 — POST credit-accounts/:id/adjust route
- Route with metadata, scope, body parsing, mutation guard with `modifiedPayload` re-validation, bus call, `x-om-operation`, catch table, `openApi`; i18n `creditAdjustNoteRequired`, `creditAdjustFailed`.
- Route unit test; `yarn generate` registers the route and the command.

#### Step 2.2 — TC-CGRP-033 credit-account adjust integration spec
- Own fixtures and cleanup; adjust, undo, negative exposure, key replay/mismatch, invalid amounts, 403, isolation.

## Risks

- The generic undo honours only the latest undoable action per resource: an adjust and a limit edit on one account share the `customer_groups.credit_account` slot (kept; stated in the PR body).
- CG7 runs in parallel in the same module (validators, locales, spec changelog): edits kept localized; CG3b merges first.
- Open PRs #12924 and #12802 touch customer_groups locales; whichever merges later rebases.
- Real-Postgres and Playwright suites may first run in CI (R7).

## External References

None (`--skill-url` not passed).
