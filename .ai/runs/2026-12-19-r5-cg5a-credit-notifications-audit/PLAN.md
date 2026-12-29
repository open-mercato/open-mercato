# Execution plan — r5-cg5a-credit-notifications-audit

- **Date:** 2026-12-19
- **Branch:** `feat/r5-cg5a-credit-notifications-audit`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (§10.1, §10.2, §11, §6.5 "Refusal", §8.4, §12 R16, §13 Phase 3, §14 Phase 3 row CG5a are binding)
- **Plan step:** CG5a of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-7 prompt pack, part "CG5a"; tracking issue #13311
- **Reference:** closed PR #8268 at `bdb747c36a` (Step 1.8 `f7b44d2eb6`; fixes `f60f629db5`, `bc8d54f8e8`, `44c3d8ef7e`, `32291eb8d7`)
- **Prerequisites on `main`:** CG2b #12565, CG4 #13134, CG6 #12745, CG8 #13165, #13000, #13242, CH1b #13102 (verified at `3d263f3a29`)
- **Issues:** Fixes #8819; Refs #9391 (item 4), Refs #8822 (closed by #13242; this PR adds the audit half)
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec first: §10.2, §11, §8.4, §12, §13, §14, §16 amendments for CG5a | inline | done | `5eddf11b4a` |
| 1 | 1.2 | Shared account-manager and entity-kind lookups, reinstatement notifier moved onto them | inline | done | `1027a84bce` |
| 1 | 1.3 | credit.limit_exceeded notification type and helper with the Credit-tab link | inline | done | `a4cf2a01b4` |
| 1 | 1.4 | Limit-exceeded subscriber with zod payload, scope check and rethrow | inline | done | `19ce94afbf` |
| 1 | 1.5 | Credit exposure audit worker with the one-statement drift query | inline | done | `41e4cf33ff` |
| 2 | 2.1 | Audit schedule registration in the shared helper, seedDefaults and onOrganizationCreated | inline | done | `b1ca3246ce` |
| 2 | 2.2 | Organization-scoped upgrade action customer_groups.register-credit-exposure-audit-schedule | inline | done | `c8b1edc16e` |
| 2 | 2.3 | Real-Postgres credit exposure audit suite | inline | done | `f48bd47a29` |
| 2 | 2.4 | Playwright TC-CGRP-040 audit schedule per organization | inline | done | `0ea37bec84` |
| 3 | 3.1 | Docs: notification registry row and count, upgrade-notes fragment | inline | done | `28543e5537` |
| 3 | 3.2 | Spec changelog: CG5a implemented | inline | done | `aa83c3a5ee` |
| 4 | 4.1-review-fix | Fall back to credit managers when the account manager is refused as a recipient (both notifiers) | inline | done | `5b698c322e` |
| 4 | 4.2-review-fix | Audit registration keeps the operator's enabled flag | inline | done | `0c9bd0a0b1` |
| 4 | 4.3-review-fix | Report invalid audit jobs and invalid credit.limit_exceeded payloads | inline | done | `72551276c0` |
| 4 | 4.4-review-fix | Spec: recipient fallback, logged counts, tie and clock notes; drop inline comments | inline | done | `88ab47ce71` |

## Goal

When a credit reservation is refused because the limit is exceeded, staff get one in-app notification that opens the Credit tab of the customer's company (or person) page. A daily job per organization recomputes each credit account's exposure from its ledger and reports any account whose stored running balance disagrees; a drifting account that is also over its limit gets the same notification. Existing organizations get the job through a module-owned upgrade action, new organizations through `onOrganizationCreated`. Fixes #8819.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/`:

- `notifications.ts`: third type `customer_groups.credit.limit_exceeded`, export `creditLimitExceededNotification`.
- `lib/creditIdentity.ts`: `CUSTOMER_ENTITY_ROLES_TABLE`, `ACCOUNT_MANAGER_ROLE_TYPE`, `resolveAccountManagerUserId`, `resolveCustomerEntityKind`.
- `lib/creditReinstatementNotification.ts`: lookup moved onto `resolveAccountManagerUserId` (signature/behaviour unchanged).
- `lib/creditNotifications.ts` (new), `subscribers/credit-limit-exceeded-notification.ts` (new), `workers/credit-exposure-audit.worker.ts` (new).
- `services/customerCreditService.ts`: export of the existing `restoreExposure` helper only (no behaviour change).
- `lib/queues.ts` (+1), `lib/scheduling.ts` (+audit), `setup.ts` (`onOrganizationCreated`), `upgrades/0.12.0-register-credit-exposure-audit-schedule.ts` (new), `upgrades.ts` (+1).
- `i18n/*.json` (5 locales) + byte copies in `packages/core/src/compat/locales/customer_groups/`.
- Tests: unit suites per Step, `workers/__tests__/creditExposureAudit.integration.test.ts` (real PG), `__integration__/TC-CGRP-040-credit-exposure-audit-schedule.spec.ts`.
- `apps/docs/docs/framework/modules/notification-delivery.mdx`, `upgrade-notes/unreleased/2026-12-19-customer-groups-credit-exposure-audit.md`.
- Spec first commit (Docs prerequisites) and last commit (§18).

## Non-goals

- `customer_groups.credit.reinstatement_refused` behaviour, the order-lifecycle subscribers (on main, #13000; CG5b re-scope).
- A "run now" trigger with a ProgressJob and a drift list (D-R5-CG4 follow-up, spec §11).
- A company name in the notification (D-CG5a-1 = A, owner answer RL-55).
- POST /credit-accounts company-first enforcement (CG3a follow-up); RL-10 exposure floor (CG5b).
- Any change to `customerCreditService` behaviour, the approval-expiry action, `configs`, `customers`, `notifications`, `index.ts`, `acl.ts`.

## Owner decisions

- **RL-3** — upgrade action version `0.12.0`, module-owned (shape of #13242's action), never `configs/lib/upgrade-actions.ts`.
- **RL-55 / D-CG5a-1 = A** — the limit-exceeded notification carries no customer name: amounts and the Credit-tab link only.
- Non-blocking confirmations applied as written in the part file: second organization-scoped action; `sourceType: 'order'` sends nothing; same-`created_at` tie rule with one-statement read; one card per credit account (`groupKey` per account, no `skipExistingGroup`); `Fixes #8819`.

## Differences from the card and the reference (rule R4, spec wins)

1. **Upgrade action**: a second, module-owned, organization-scoped action `customer_groups.register-credit-exposure-audit-schedule` (0.12.0) next to #13242's tenant-scoped approval-expiry action, instead of one `configs` action `customer_groups.register-schedules` (spec amended in Step 1.1). It skips an existing schedule, so an operator-disabled schedule stays disabled.
2. **onOrganizationCreated** (#8440, plan §7.6): registers the audit schedule only, never the tenant expiry schedule.
3. **Money** (RL-13): `toMinorUnits`/`formatMinorUnits` do not exist on main. The subscriber parses the `MoneySnapshot` amounts with zod and renders `amount` + `currencyCode` exactly as stored; the worker restores the sum and balances with the service's own `restoreExposure` (exported, not duplicated) and compares with `moneyEquals` / `compareMoney`.
4. **One notification per refused reinstatement** (§10.2 "replaces"): a `limit_exceeded` event with `sourceType: 'order'` is a reinstatement (only `lib/orderCreditLifecycle.ts` reserves with `'order'`), already notified per order by #13000; it sends nothing. The reference's order link branch is dropped. `sourceType`/`sourceId` are still forwarded to the helper (f60f629db5), which takes the decision.
5. **Link** (#9391 item 4): `/backend/customers/companies-v2/<id>?tab=customer_groups.injection.credit-panel` or `people-v2` for a person-held account; no link when `customers` is disabled or the customer row is missing/deleted. Never the old `/companies/<id>` page.
6. **Recipients**: account manager through `customer_entity_roles` filtered by tenant AND organization, `entity_type = 'company'`, `deleted_at is null` (one lookup shared with #13000) → `createBatch` without `skipExistingGroup`; otherwise `createForFeature('customer_groups.credit.manage', restrictRecipientsToOrganization: true)`. `groupKey` per credit account.
7. **Two body keys** on one type: `creditLimitExceeded.body` (refusal: requestedAmount, exposure, creditLimit, currencyCode) and `creditLimitExceeded.auditBody` (audit: exposure, creditLimit, currencyCode).
8. **Drift query**: one `em.execute` per page of 200 accounts returns the sum and the `balance_after_amount` values at the latest `created_at`; drift when none equals the sum (same-millisecond ties; a random uuid does not order entries). Reference: per-account `em.find` of every entry and "latest by created_at then id" (app clock, audit row 21). Spec §11 amended in Step 1.1.
9. **Error reporting** (§11, audit "Error reporting" row): the subscriber reports (`customer_groups.credit_limit_notification_failed`) and rethrows; the worker reports drift (`customer_groups.credit_exposure_drift`), a failed account (`customer_groups.credit_exposure_audit_account_failed`, run continues) and a run failure (`customer_groups.credit_exposure_audit_failed`, rethrown); setup reports `customer_groups.schedules.register_failed`. The reference only logged.
10. **Scope check**: subscriber scope from ctx (zod), payload scope ≠ ctx → skip + `customer_groups.credit_event_scope_mismatch`.
11. **Worker naming**: `workers/credit-exposure-audit.worker.ts` (module convention), no progressJobId branch.
12. **Plan card stale**: CG5a depends on CG2b, CG4, CG6, #13000, #13242; `notifications.ts` and `lib/scheduling.ts` are edits; label `needs-qa` instead of `skip-qa`.

## Audit findings that concern this step

- Spec-level audit `.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`:
  - line 80: schedule upgrade action missing (#8822) → difference 1 (module-owned action).
  - "Error reporting" row: the reference's subscriber, worker and `scheduling.ts` only log → difference 9.
  - reference comparison row 20: order link for `sourceType: 'order'` and audit notification → (a) documented; order branch dropped by difference 4.
  - reference comparison row 21: per organization, cron `0 3 * * *`, no ProgressJob, counts only, "latest entry picked by app clock", "one catch has no reportError" → differences 8 and 9.
  - G15 (notification types, resolved), G21 (registration on existing tenants, partly) → differences 1 and 2.
- Step audit `.ai/analysis/pre-implement-r5-cg5a.md`: not present in the primary checkout.
- CG6 run D15: scheduling shape `{ em, afterCommit }` → reused. CG4 run: notification link to the tab (#9391 item 4) → difference 5. CG8 run: #13000 conventions (tryResolve, isModuleEnabled, zod ctx scope, thin subscribers) → applied.

## Implementation Plan

### Phase 1 — Notification, subscriber, worker

#### Step 1.1 — Spec first: §10.2, §11, §8.4, §12, §13, §14, §16 amendments for CG5a
The part file's "Docs prerequisites" text verbatim.

#### Step 1.2 — Shared account-manager and entity-kind lookups, reinstatement notifier moved onto them
`lib/creditIdentity.ts` + 4 symbols via `em.execute`, tenant AND organization, `deleted_at is null`; `creditReinstatementNotification.ts` uses `resolveAccountManagerUserId`; tests in `creditIdentity.test.ts`; `creditReinstatementNotification.test.ts` unchanged.

#### Step 1.3 — credit.limit_exceeded notification type and helper with the Credit-tab link
`notifications.ts` third entry + export; `lib/creditNotifications.ts`; i18n title/body/auditBody + `optionalRequires.notifications` (5 locales + compat); `lib/__tests__/creditNotifications.test.ts`.

#### Step 1.4 — Limit-exceeded subscriber with zod payload, scope check and rethrow
`subscribers/credit-limit-exceeded-notification.ts` + `subscribers/__tests__/credit-limit-exceeded-notification.test.ts`.

#### Step 1.5 — Credit exposure audit worker with the one-statement drift query
`lib/queues.ts` queue; `restoreExposure` exported from the service; `workers/credit-exposure-audit.worker.ts`; `workers/__tests__/credit-exposure-audit.worker.test.ts`.

### Phase 2 — Registration and integration coverage

#### Step 2.1 — Audit schedule registration in the shared helper, seedDefaults and onOrganizationCreated
`lib/scheduling.ts` (`CREDIT_EXPOSURE_AUDIT_CRON`, `creditExposureAuditScheduleId`, `registerCreditExposureAuditSchedule`, call from `registerCustomerGroupsSchedules` when `organizationId` is set); `setup.ts` `onOrganizationCreated`; `optionalRequires.scheduler` i18n; `lib/__tests__/scheduling.test.ts` updated.

#### Step 2.2 — Organization-scoped upgrade action customer_groups.register-credit-exposure-audit-schedule
`upgrades/0.12.0-register-credit-exposure-audit-schedule.ts`, `upgrades.ts`, four i18n keys, `upgrades/__tests__/registerCreditExposureAuditSchedule.test.ts`.

#### Step 2.3 — Real-Postgres credit exposure audit suite
`workers/__tests__/creditExposureAudit.integration.test.ts` (testcontainers harness of `customerCreditService.concurrency.integration.test.ts`).

#### Step 2.4 — Playwright TC-CGRP-040 audit schedule per organization
`__integration__/TC-CGRP-040-credit-exposure-audit-schedule.spec.ts` on the TC-CGRP-039 model.

### Phase 3 — Docs

#### Step 3.1 — Docs: notification registry row and count, upgrade-notes fragment
#### Step 3.2 — Spec changelog: CG5a implemented

## Risks

- Real-PG suite and Playwright spec need Docker/testcontainers and a running app; if unavailable locally CI is their first run (stated in the PR body).
- `array_agg` of `text` parsed by the driver — proven by the real-PG suite.
- Locales of `customer_groups` are also edited by open PRs #13133, #12802, #12321 (hunk-local, sorted keys).

## External References

None (`--skill-url` not passed).
