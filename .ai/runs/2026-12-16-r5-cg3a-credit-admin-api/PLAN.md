# Execution plan — r5-cg3a-credit-admin-api

**Date:** 2026-12-16
**Slug:** r5-cg3a-credit-admin-api
**Branch:** feat/r5-cg3a-credit-admin-api
**Source spec:** .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md
**Re-landing plan:** .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md (card CG3a, §9.3; not on main)
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); fork commits 7151700d9e, 9c35d9af44, 5039ba78f4, c497a7497c, 32291eb8d7

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Credit ACL features, employee grant and auth labels | inline | done | 1346aacafb |
| 1 | 1.2 | Credit-account request, list and ledger query schemas | inline | done | b5b4918e37 |
| 1 | 1.3 | Audited credit_account.update command with undo | inline | done | 3867e74fcb |
| 2 | 2.1 | Credit-account list, detail, provisioning and command-bound PUT route | inline | done | 08fdb69564 |
| 2 | 2.2 | Read-only credit ledger route | inline | done | 5adfcbc688 |
| 2 | 2.3 | Record-locks decision and reserve-keeps-updated_at proof | inline | done | 9adf852a1b |
| 3 | 3.1 | TC-CGRP-035 credit-account isolation and guards | dispatch | done | 58d5b5cbd8 |
| 3 | 3.2 | TC-CGRP-036 credit-account provisioning, update and ledger | dispatch | done | 3240733bc6 |
| 3 | 3.3 | Upgrade-notes fragment and spec changelog | inline | done | f166ac893b |
| 3 | 3.4-gate-fix | Credit-account fixture password meets the 12-character policy | inline | done | 8833615094 |

## Goal

Give operators the staff credit-account API (list, detail, provisioning, limit and hold update) and the read-only ledger, behind three new credit ACL features. A limit or hold change runs the audited, undoable command `customer_groups.credit_account.update`; every amount on the wire is a `MoneyInput`.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/` unless stated.

- `api/customer-groups/credit-accounts/crud.ts`, `route.ts`: GET list/detail (`?id=`) through the query engine (`E.customer_groups.customer_credit_account`), POST through `withCreateConflictRecheck`, PUT bound to the command via `actions.update`, no DELETE, `openApi` with `moneyInputSchema`.
- `api/customer-groups/credit-accounts/[id]/ledger/route.ts`: GET newest first, `pageSize ≤ 100`, account resolved by `findOneWithDecryption` in the caller's organization scope, entries via `findAndCountWithDecryption`, `openApi`.
- `commands/creditAccounts.ts`: `customer_groups.credit_account.update` (scope checks, async optimistic-lock seam, merged-state validation, `createMoney` in the stored account currency, ORM write via `moneyToColumns`, before/after audit, undo with 409 on later change, CRUD cache flush with the canonical resource).
- `data/validators.ts`: POST request (`.strict()`), PUT request, list query (validated `ids`, `currencyCode`), ledger list query; inserted after `CustomerCreditAccountUpdateInput`.
- `acl.ts` (three credit features), `setup.ts` (employee `credit.view` only).
- i18n: five module locales + the five byte-identical compat copies in `packages/core/src/compat/locales/customer_groups/`; `packages/core/src/modules/auth/i18n/*.json` feature labels.
- `packages/core/src/__tests__/record-locks-coverage.test.ts`: `CustomerCreditAccount` → `enabled`.
- `services/__tests__/customerCreditService.concurrency.integration.test.ts`: reserve leaves `updated_at` unchanged.
- Playwright TC-CGRP-035 / TC-CGRP-036; upgrade-notes fragment; spec changelog + three in-place amendments.

## Non-goals

- `/adjust`, the adjust command and schemas, #8820 (CG3b).
- The credit panel and its pagination allowlist entry (CG4).
- `seedDefaults`, schedules, notifications (CG5a; CG6 may add `seedDefaults` in parallel).
- `approvals.*` features and grants, `defaultCustomerRoleFeatures` (CG7).
- `GET …/credit-accounts/missing` and its banner (D-R5-CG4).
- `credit_account.*` events (D-R5-CG2); a delete route.
- No change to `di.ts`, `events.ts`, `index.ts`, `encryption.ts`, `data/entities.ts`, migrations, snapshot, `privacy.ts`, `lib/creditIdentity.ts`, `__tests__/di-wiring.test.ts`.

## Differences from the card (spec wins, R4)

1. **Paths.** Module lives in `packages/customer-groups` (#11938); reference read from `packages/core/src/modules/customer_groups` at `bdb747c36a`.
2. **Update command (D-R5-CG6, audit row 15).** The reference PUT is a plain `applyToEntity` write; here PUT runs `customer_groups.credit_account.update` through `makeCrudRoute` `actions.update`. Create stays a route ORM write (§9, §8.4 bind only the update to a command); §5.4 wording corrected in the changelog.
3. **Money (RL-13).** POST `{ customerId, creditLimit: MoneyInput, isOnHold?, holdReason? }`, `.strict()`; the reference's separate `currencyCode` is gone. List/detail rows carry `creditLimit`, `exposure`, `available` as `MoneyInput` instead of the raw `credit_limit_*` columns; ledger rows carry `amount`, `balanceAfter` as `MoneyInput`.
4. **Currency refusal (D-R5-CG5).** `resolveMoney` in the target organization; `CurrencyNotResolvedError` or `decimalPlaces !== 2` → `400 credit_currency_unsupported`; number / non-decimal / negative / over-precise → `400 invalid_amount`.
5. **Test ids.** TC-CGRP-031/032 are taken on main; this step uses TC-CGRP-035/036 (033/034 reserved for CG3b/CG7).
6. **`ids` validation.** §9 requires `400` for malformed `ids`; `makeCrudRoute` drops them silently, so the list query schema validates them (≤ 100 uuids).
7. **Record-locks.** `CustomerCreditAccount` flips from `exempt` to `enabled` (makeCrudRoute + async seam) with the route's derived resourceKind `customer.groups.credit.account`.
8. **Grants.** #12151 auto-grants new `setup.ts` default features on `db migrate`; `sync-role-acls` stays the step for tenants that opted out.
9. **Isolation.** Second company in the same organization added to the reference's tenant/org isolation spec.
10. **Undo conflict.** Undo answers the standard optimistic-lock `409` body when the account's `updated_at` moved after the logged edit (no new i18n key).

## Audit rows (spec-level audit, `.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

- **12** (§9.2 error shape, duck-typed guards): body `{ error, code }`; errors mapped with `isCrudHttpError` / `isCustomerCreditServiceError`, never `instanceof`.
- **13** (route shape): no `[id]` segment, `?id=` detail, id in PUT body, snake_case `updated_at`, PUT answers `{ ok: true }`.
- **14** (`…/missing`): deferred (D-R5-CG4).
- **15** (O6, PUT without audit/undo): fixed by the command (D-R5-CG6).
- **24** (upgrade notes): fragment `upgrade-notes/unreleased/2026-12-16-customer-groups-credit-admin-api.md`.

Run folders read: CG2a (request schemas, command, precision refusal, ACL deferred to CG3a; record-locks row to revisit) and CG2b (D1 Money boundary; D13 `getAccountExposure` answers `no_account`, `getAccountExposures` omits unseen ids).

## Implementation Plan

### Phase 1 — Contracts

#### Step 1.1 — Credit ACL features, employee grant and auth labels
- `acl.ts`: `customer_groups.credit.view`, `.credit.manage`, `.credit.adjust` (module `customer_groups`; manage/adjust dependsOn view).
- `setup.ts`: append `'customer_groups.credit.view'` to `employee` only.
- `packages/core/src/modules/auth/i18n/{de,en,es,ko,pl}.json`: the three labels in sorted position.
- Test: acl-feature-catalog.i18n guard.

#### Step 1.2 — Credit-account request, list and ledger query schemas
- After `CustomerCreditAccountUpdateInput` in `data/validators.ts`: POST request schema (`.strict()`, `creditLimit` = non-negative MoneyInput, hold rule), PUT request schema (`id`, optional `creditLimit`, `isOnHold`, `holdReason`, `updatedAt`), list query schema (`ids` ≤ 100 uuids, `currencyCode` `/^[A-Z]{3}$/` after uppercase, `pageSize ≤ 100`), ledger list query; `z.infer` types.
- Unit tests in `api/customer-groups/__tests__/validators.test.ts`.

#### Step 1.3 — Audited credit_account.update command with undo
- `commands/creditAccounts.ts` modelled on `staff/commands/job-histories.ts`; i18n keys `creditAccountNotFound`, `creditHoldReasonRequired`, `invalid_amount`, `audit.creditAccount.update` (module + compat copies).
- `commands/__tests__/creditAccounts.test.ts`.

### Phase 2 — Routes

#### Step 2.1 — Credit-account list, detail, provisioning and command-bound PUT route
- `api/customer-groups/credit-accounts/crud.ts`, `route.ts`; i18n `credit_account_exists`, `credit_currency_unsupported`, `creditAccountCustomerNotFound`.
- Unit tests `creditAccountCrud.test.ts`, `creditAccountCreate.test.ts`.

#### Step 2.2 — Read-only credit ledger route
- `api/customer-groups/credit-accounts/[id]/ledger/route.ts`; i18n `creditLedgerLoadFailed`.
- Unit test `credit-accounts/[id]/ledger/__tests__/route.test.ts`.

#### Step 2.3 — Record-locks decision and reserve-keeps-updated_at proof
- `record-locks-coverage.test.ts` row → `enabled`, resourceKind `customer.groups.credit.account`.
- One case in `customerCreditService.concurrency.integration.test.ts`.

### Phase 3 — Integration coverage and docs

#### Step 3.1 — TC-CGRP-035 credit-account isolation and guards
#### Step 3.2 — TC-CGRP-036 credit-account provisioning, update and ledger
#### Step 3.3 — Upgrade-notes fragment and spec changelog

## Risks

- PUT through a command changes the response path (`{ ok: true }` kept via `actions.update.response`).
- Parallel CG6 run touches `setup.ts`, `data/validators.ts`, record-locks test and the spec changelog: edits kept localized.
- Real-Postgres and Playwright suites may first run in CI (R7).

## External References

None (`--skill-url` not passed).
