# Execution plan — r5-cg6-approvals-core

- **Date:** 2026-12-16
- **Branch:** `feat/r5-cg6-approvals-core`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (§14 Phase 4 row "CG6" is binding; §5.5 Money, §5.6, §6, §6.3, §6.5, §6.6, §8.4, §9.2, §10.1, §11, §12 R8/R10–R13/R16, §13 "Phase 4 — approvals", §16)
- **Plan step:** CG6 of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-4 prompt pack, card CG6
- **Reference:** closed PR #8268 at `bdb747c36a` (fork Step 2.4 `03440b6557`, Step 2.5 `5db46425d1`; fixes `3061da8c02`, `a248b48333`, `2efd2b45b8`, `b43d5bd6a1`, `496059331e`). `44c3d8ef7e` (upgrade action) belongs to CG5a.
- **Prerequisites on `main`:** CG1 #10005, CG2a #12388, CG2b #12565 (verified at `60340bed37`)
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec §14 and §18: RL-18 sequencing amendment for CG6 and CG5a | inline | done | 3d5b10357f |
| 1 | 1.2 | CustomerPurchaseApproval entity, validators, schema and encryption-map backfill migrations | inline | done | 1d436c106e |
| 1 | 1.3 | Approval identity reads, portal audience helper and the five approval events | inline | done | eea8ae600e |
| 1 | 1.4 | Approval service contract, request and reads with derived expiry and after-commit events | inline | done | 3e04beb84e |
| 1 | 1.5 | Decide and withdraw as single compare-and-set statements on the database clock | inline | done | c42f878b0a |
| 2 | 2.1 | Scoped DI keys and the purchase-approval privacy class | inline | done | 42db444c58 |
| 2 | 2.2 | expire-approvals job, worker, schedule helper and seedDefaults | inline | done | db1c6ae4dd |
| 2 | 2.3 | Real-Postgres concurrency, encryption and Money suite | inline | done | 4eea1db908 |
| 2 | 2.4 | Spec changelog: CG6 implemented | inline | done | 5514663e95 |
| 2 | 2.5-gate-fix | Declare `scheduler` as an optional module (module-coupling gate) | inline | done | caf718f1c6 |
| 2 | 2.6-review-fix | Regenerate the RLS table inventory with `customer_purchase_approvals` | inline | done | 64bc16c725 |
| 2 | 2.7-review-fix | requestApproval: requester company check, future expiresAt, bounded retry on a vanished conflict | inline | done | c26b2854cd |
| 2 | 2.8-gate-fix | Mirror the customer_groups locales and migration snapshot into the core compat copies | inline | done | (this commit) |

## Goal

Land `CustomerPurchaseApproval` (two decision slots, `amount_gross_` Money), `customerPurchaseApprovalService` and `customerPurchaseApprovalServiceFactory` (request, get, get-active, withdraw, decide; each transition one compare-and-set statement on the database clock, emitted only by its winner, after commit), the five `customer_groups.approval.*` events with `recipientUserIds`, and the hourly `expire-approvals` job registered for new tenants. Nothing calls the service in production until cart CA6/CA7; no routes until CG7.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/`.

- `data/entities.ts`: approval types and `CustomerPurchaseApproval` (§5.6) with `amount_gross_` `MoneyColumns`, the partial unique index, two indexes, two check constraints; no e-mail timestamp columns (B7).
- `data/validators.ts`: the five `customerPurchaseApproval…Values`/`…Schema` in their own block at the end of the file.
- `migrations/`: schema migration (real `down()`), encryption-map backfill migration (empty `down()`), snapshot + 1 table.
- `encryption.ts`: `customer_groups:customer_purchase_approval` → `buyer_decision_note`, `merchant_decision_note`.
- `lib/creditIdentity.ts`: `CUSTOMER_USERS_TABLE`, `resolveCustomerUserCompanyId`, `resolveCompanyCustomerId`.
- `lib/approvalPortalAudience.ts`: `NO_PORTAL_RECIPIENT_ID`, `PORTAL_APPROVAL_DECIDE_FEATURE`, `resolveApprovalPortalRecipientIds`.
- `events.ts`: five `customer_groups.approval.*` ids (`portalBroadcast: true`).
- `services/customerPurchaseApprovalService.ts` (new): §6 types, errors + duck-typed guard, `toApprovalView`, expiry config constants, `createCustomerPurchaseApprovalService(em, deps)`, `TransactionalCustomerPurchaseApprovalService`, `emitPendingApprovalEvents`.
- `di.ts`: `customerPurchaseApprovalService`, `customerPurchaseApprovalServiceFactory`, `customerPurchaseApprovalPrivacyHandler` (all `asScopedService`).
- `privacy.ts` + `lib/approvalPrivacy.ts`: data class `customer_groups.purchase_approvals`.
- `lib/expireApprovals.ts`, `lib/queues.ts`, `workers/expire-approvals.worker.ts`, `lib/scheduling.ts`, `setup.ts` `seedDefaults`.
- `packages/customer-groups/package.json`: `@open-mercato/queue` dependency.
- Spec: RL-18 amendment (Step 1.1) and the "CG6 implemented" changelog entry.

## Non-goals

- CG7: routes, decide/list query schemas, `lib/approvalErrors.ts`, approval i18n, ACL features and grants, SSE isolation test, optimistic-lock rows. `CustomerPurchaseApproval` is not added to optimistic-lock-editable-entities.
- CG8: e-mail delivery ledger, `notifications.ts`, e-mails, `approval_emails_enabled`, `PLATFORM_PORTAL_BASE_URL`.
- CG5a: `credit-exposure-audit` schedule, the `customer_groups.register-schedules` upgrade action and its version (RL-3), closing #8822.
- CA6/CA7/SA3 callers. User docs for `approval_expiry_days` (with CG8).
- No change to `acl.ts`, `index.ts`, `i18n/*.json`, core compat locales, auth i18n, `ci.yml`, `UPGRADE_NOTES.md`; no upgrade-notes fragment (additive per §8.4).

## Differences from the card (spec wins, R4)

- D1 — Sequencing (RL-18): CG6 depends on CG1 and CG2b only; the spec §14 amendment is not on `main`, so Step 1.1 applies it (docs PR not merged).
- D2 — Money (RL-13): `amount_gross_` `MoneyColumns` (28 columns, reference 27); `amountGross: Money` in, `Money` out via `moneyFromColumns`, no `currencyCode`; payloads `snapshotMoney`; no `DecimalString`; stored exactly at the caller's precision.
- D3 — Database clock: every guard and read uses Postgres `now()`; `expires_at` default `now() + (n::double precision * interval '1 day')` in SQL (accepts a fractional `approval_expiry_days`; `make_interval(days => …)` takes integers only); reads fetch `now()` once through `em.execute`.
- D4 — Derived expiry: a pending row past `expires_at` reads as `expired` in `getApproval`, the view builder and the `approval_not_pending` body; `getActiveApprovalForSubject` returns null for it (§5.6 "not pending").
- D5 — One CAS statement per transition: decide sets the slot and computes `status`/`decided_at` with a CASE over the other slot in the same `UPDATE … RETURNING`; only a call whose RETURNING shows a terminal status emits. Fixes the reference's double `approval.approved` with policy `both` (regression test in Step 2.3).
- D6 — Withdraw gains the `expires_at > now()` guard; expire uses `expires_at <= now()`.
- D7 — Request creation: `INSERT … ON CONFLICT DO NOTHING RETURNING id` through `em.execute`, then re-read; a stale pending row of the same subject is first expired with the expire-job statement (emits `approval.expired` only when this call won it). Spec-driven by §5.6; dated spec line.
- D8 — Identity: company required (`resolveCompanyCustomerId`, no person fallback) → `invalid_buyer`; `resolveCustomerUserCompanyId` filters tenant, organization, `deleted_at` through `em.execute`; the service never trusts `actor.customerEntityId`.
- D9 — Factory and after-commit events on the CG2b model; audience resolved at emit time, after commit; `emitPendingApprovalEvents` exported; both keys `asScopedService` (reference: `.singleton()`).
- D10 — Terms and settings through DI: scope's `customerGroupsService` (`resolveTerms` with `organizationId`, `normalizeResolvedTerms(...).approvalPolicy`); `moduleConfigService` and `customerRbacService` via `tryResolve` (14 days / requester-only audience when absent); type-only imports.
- D11 — Withdraw: another company's `customer_user` → `approval_not_found` (404); same company, not the requester → `approval_withdraw_forbidden`; `system` withdraws with its reason.
- D12 — Guard by `name` and `code` (#8820), not the `Symbol.for` marker; no `expectedUpdatedAt`.
- D13 — Audience: every catch calls `reportError` and continues with the smaller audience (reference swallows silently).
- D14 — Expiry job: batch statement with `for update skip locked`, page cap 1000, emit failures reported and the loop continues.
- D15 — Schedule: `lib/scheduling.ts` registers only `expire-approvals` (promotions shape with `{ em, afterCommit }`); no upgrade action (CG5a, RL-18).
- D16 — Encryption backfill migration (RL-1) and privacy data class (owner decision applied: option (a), keep rows, erase notes).
- D17 — Real-PG suite is `*.integration.test.ts` selected by `test:pg-integration` (RL-2), not `*.pg.test.ts`.

## Audit items for this step

From `.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`: C3 (recipientUserIds, sentinel, cap 100 → Step 1.3), C4 (backfill + ciphertext test → Steps 1.2/2.3), B1/B5 (factory → Step 2.1), Gaps (identity edge → D8; expires_at not processed → D4/D7; withdraw by non-requester → D11; unique-violation recovery → D7), Spec vs. reference rows 25–34, 41, 44 (D2–D12), risk "Decide/expiry boundary uses the app clock" (D3, Step 2.3 case d), #8461 stays open. The step audit `.ai/analysis/pre-implement-r5-cg6.md` does not exist.

From CG2b's run: `CUSTOMER_USERS_TABLE`, `resolveCustomerUserCompanyId`, the approval service, events and DI tests are handed to this step; savepoint `{ clear: true }` lesson (not needed: the insert is a single `ON CONFLICT` statement); pool size = concurrency for the PG suite.

## Implementation Plan

### Phase 1 — schema, identity and the service

#### Step 1.1 — Spec §14 and §18: RL-18 sequencing amendment for CG6 and CG5a
Exact wording of the wave-4 pack "Docs prerequisites" for CG6: §14 Phase 4 row CG6 (depends on CG1, CG2b; scope of `expire-approvals`), §14 Phase 3 row CG5a (depends on CG2b, CG4, CG6; scope), §18 dated entry 2026-12-16.

#### Step 1.2 — CustomerPurchaseApproval entity, validators, schema and encryption-map backfill migrations
Entity + types; validators block; `yarn db:generate` output reduced to this table; backfill migration; encryption map; tests `data/__tests__/purchaseApproval.test.ts`, `migrations/__tests__/approvalEncryptionMapBackfill.test.ts` and `.integration.test.ts`.

#### Step 1.3 — Approval identity reads, portal audience helper and the five approval events
`lib/creditIdentity.ts` additions; `lib/approvalPortalAudience.ts`; events. Tests `lib/__tests__/creditIdentity.test.ts` (extended), `lib/__tests__/approvalPortalAudience.test.ts`.

#### Step 1.4 — Approval service contract, request and reads with derived expiry and after-commit events
Types, errors, guard, view mapping with derived status, expiry setting, `requestApproval` (stale-row expiry, ON CONFLICT insert, re-read), `getApproval`, `getActiveApprovalForSubject`, pending-event queue, `emitPendingApprovalEvents`. Unit tests.

#### Step 1.5 — Decide and withdraw as single compare-and-set statements on the database clock
`decideApproval` (guards, encrypted note, CASE status), `withdrawApproval` (404/403 split, system reasons, expiry guard), `approval_not_pending` details. Unit tests.

### Phase 2 — wiring, job, proofs and docs

#### Step 2.1 — Scoped DI keys and the purchase-approval privacy class
`di.ts` keys; `lib/approvalPrivacy.ts` + `privacy.ts`; tests `__tests__/di-wiring.test.ts`, `__tests__/privacy.test.ts`.

#### Step 2.2 — expire-approvals job, worker, schedule helper and seedDefaults
`lib/expireApprovals.ts`, `lib/queues.ts`, `workers/expire-approvals.worker.ts`, `lib/scheduling.ts`, `setup.ts` `seedDefaults`, `@open-mercato/queue` dependency. Tests `lib/__tests__/expireApprovals.test.ts`, `lib/__tests__/scheduling.test.ts`, worker test.

#### Step 2.3 — Real-Postgres concurrency, encryption and Money suite
`services/__tests__/customerPurchaseApprovalService.concurrency.integration.test.ts`, cases (a)–(j) of the brief.

#### Step 2.4 — Spec changelog: CG6 implemented
Dated entry with the logged differences.

## Execution notes

- Steps 1.4 and 1.5 share one service file. It was written whole, so the 1.4 commit carries the complete `customerPurchaseApprovalService.ts` with the request/read/event suite, and the 1.5 commit carries the decide/withdraw suite (`customerPurchaseApprovalService.transitions.test.ts`) that pins the compare-and-set behaviour.

## Risks

- `UPDATE … SET … CASE` re-evaluation under READ COMMITTED: Postgres re-checks the WHERE and recomputes SET against the newest row version (EvalPlanQual), proven by Step 2.3 case (b).
- On the factory path, terms, settings and RBAC reads use a second pooled connection (same exception CG2b accepted for terms).
- The expiry job and the stale-row expiry run as separate statements; a decision that lands between them is skipped by the CAS.
- Real-PG suites need Docker; if unavailable locally CI is their first run.

## External References

None (`--skill-url` not passed).
