# Execution plan — r5-as6-retention-erasure

- **Date:** 2026-12-19
- **Branch:** `feat/r5-as6-retention-erasure`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-09-22-assisted-selling.md` (rev 6.6 → 6.7): §5.1 (subscriber scope rule), §5.2 (`display_name`), §5.6, §5.10, §6.8, §10.4 "Retention and erasure", §11 (AS6 row, I14), §11b
- **Plan step:** AS6 of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-7 prompt pack, card AS6. Tracking issue #13311.
- **Reference:** closed PR #8268 at `bdb747c36a` (fork Step 4.5 `33aa208ad5`, Step 6.1 `1050cb0cb4`; fixes `4e140a3e52`, `ef39826934`, `d47ba59673`, `44c3d8ef7e`)
- **Prerequisites on `main`:** AS2a #13130 and AS1 #10446, checked on `c06ba47891` (four conversation entities, `assisted_selling_threads_store_status_activity_idx`, `thread.closed` in events.ts, `createAssistedSellingPrivacyHandler`, `capabilities: ['export']`, `assistedSellingPrivacyHandler` DI key, `resolveEffectiveAssistedSellingSettings` with `idleCloseDays` / `conversationRetentionDays`; platform `defineUpgradeAction`, `onOrganizationCreated?`, `readAuthUserDeletedPayload`, `eraseSubject?` + `resolveEffectiveEraseMode`, `reportTelemetryError`; emitters `cart.cart.purged` in cart `lib/sweepers.ts`, `customer_accounts.user.deleted` in `customer_accounts/commands/users.ts` + `api/portal/users/[id].ts`, `userCrudEvents` persistent).
- **Owner decisions (plan §7.3):** RL-3 = module-owned upgrade action `assisted_selling.register-schedules` at `0.12.0`; RL-45 = erasure lives in AS6, the privacy class gains `eraseSubject`, real-database proofs as Playwright specs; RL-56 = D-AS6-1 option A (`customer_accounts.user.deleted` stays non-persistent for Release 5, dated spec line, follow-up #13309).

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 6.7: scope cross-check, erased close, scheduling bullets, AS6 tests, changelog | inline | done | b588b2f946 |
| 2 | 2.1 | Erase routine and staff anonymisation in lib/retention.ts | inline | done | cedb0b84b2 |
| 2 | 2.2 | Three persistent erasure subscribers under the trusted scope rule | inline | done | 5e748352c7 |
| 2 | 2.3 | Idle-close and retention sweepers with their workers | inline | done | ea788d5843 |
| 2 | 2.4 | Best-effort schedule registration in seedDefaults and onOrganizationCreated | inline | done | 143ab2c3ac |
| 2 | 2.5 | Upgrade action assisted_selling.register-schedules with five locales | inline | done | 67d68e762e |
| 2 | 2.6 | Privacy class erasure through the erase routine | inline | done | ab18b68bfc |
| 2 | 2.7 | Declare scheduler as an optional module dependency with its capability label | inline | done | ee06fc047a |
| 3 | 3.1 | Playwright TC-ASSIST-004 erasure triggers | inline | done | 76487a51b8 |
| 3 | 3.2 | Playwright TC-ASSIST-005 schedules and upgrade action | inline | done | 3ec3fd3ee4 |
| 3 | 3.3 | Upgrade note fragment assisted-selling-retention-erasure | inline | done | 040a683c9e |
| 4 | 4.1 | Adopt the shared stable schedule UUID helper after merging main | inline | done | b297ab653f |
| 5 | 5.1-review-fix | Review fixes: ensureModuleSchedule, upgrade action fails without scheduler, proposal update guard, TC-ASSIST-004 foreign-tenant row | inline | done | 42dc6282da |

## Goal

Close idle selling conversations, erase closed ones after the store's retention period, erase or anonymise them when the basket, the buyer or the staff user is deleted or a GDPR erasure request names them, and register the two sweeper schedules for new tenants, new organizations and existing tenants.

## Scope (paths under `packages/assisted-selling/src/modules/assisted_selling` unless stated)

- `lib/retention.ts`: `eraseAssistedSellingThread`, `anonymizeAssistedSellingRepParticipants`.
- `lib/erasureSubscribers.ts`: `handleCartPurgedErasure`, `handleCustomerAccountsUserDeletedErasure`, `handleAuthUserDeletedErasure`; `subscribers/cart-purged-erasure.ts`, `subscribers/customer-accounts-user-deleted-erasure.ts`, `subscribers/auth-user-deleted-erasure.ts` (all `persistent: true`).
- `lib/sweepers.ts`: `sweepIdleThreads`, `sweepRetention`, `AssistedSellingRetentionSweepError`; `workers/idle-close.worker.ts`, `workers/retention.worker.ts`.
- `lib/scheduling.ts`: `registerAssistedSellingSchedules`, schedule-id helpers, queue-name constants.
- `setup.ts`: `seedDefaults` + `onOrganizationCreated`, best-effort.
- `upgrades.ts`, `upgrades/0.12.0-register-schedules.ts`; four `assisted_selling.upgradeActions.schedules.*` keys in five locales + `packages/core/src/compat/locales/assisted_selling/*.json`.
- `privacy.ts` (`capabilities: ['export', 'erase']`), `lib/privacy.ts` (`eraseSubject`).
- `packages/assisted-selling/package.json` (`@open-mercato/queue`), `yarn.lock`.
- Unit tests; Playwright `__integration__/TC-ASSIST-004-erasure-triggers.spec.ts`, `TC-ASSIST-005-schedules-upgrade.spec.ts`; `.ai/qa/gated-integration-tests.md` row.
- `upgrade-notes/unreleased/2026-12-19-assisted-selling-retention-erasure.md`; spec rev 6.7.

## Non-goals

- `thread.closed` `reason: 'merge_collision'` and merge/adopt subscribers (AS4). Localized "Guest" / "Customer" / "Former team member" labels (AS2b); console rendering (AS7). Buyer routes (AS5). Attribution (AS8). Phase 3 AI rows.
- Making `customer_accounts.user.deleted` persistent (#13309, RL-56).
- `operationalRetention` schedules in privacy.ts.
- Anything under packages/cart, packages/core/src/modules/**, apps/**, ci.yml, events.ts, data/entities.ts, migrations.

## Implementation Plan

### Phase 1 — Spec

**1.1 Spec rev 6.7: scope cross-check, erased close, scheduling bullets, AS6 tests, changelog.** The "Docs prerequisites" wording of the wave-7 pack: header Status, §5.10 buyer-deletion row, the scope cross-check and the erased-close sentences, the two scheduling bullets, §11b fragment wording, §11 AS6 tests, §13 changelog entry (PR number filled after the draft PR opens).

### Phase 2 — Module code

**2.1 Erase routine and staff anonymisation in lib/retention.ts.** `eraseAssistedSellingThread(em, scope, threadId)` in `em.transactional`: hard-delete messages and participants (tenant + organization + thread), `rejection_reason = NULL` on proposals, conditional soft-delete `deleted_at IS NULL` closing the thread; returns `{ erased, closedOpenThread }`. `anonymizeAssistedSellingRepParticipants(em, { tenantId }, actorId)` sets `display_name = NULL` tenant-wide on `rep` rows (reads through `findWithDecryption`). Tests: `lib/__tests__/retention.test.ts`.

**2.2 Three persistent erasure subscribers under the trusted scope rule.** Context scope only, payload cross-check when present; basket purge erases every thread; buyer deletion erases every thread of the buyer in the organization; staff deletion uses `readAuthUserDeletedPayload` and clears names tenant-wide; `thread.closed` `reason: 'erased'` after commit for a thread the call closed; report + rethrow. Tests: `lib/__tests__/erasureSubscribers.test.ts`.

**2.3 Idle-close and retention sweepers with their workers.** Port `lib/sweepers.ts`; idle emit gets trusted options. Workers typed with `@open-mercato/queue` (`JobContext`, `QueuedJob`, `WorkerMeta`), concurrency 1, forked em, rethrow. Adds `@open-mercato/queue` to package.json + yarn.lock. Tests: `lib/__tests__/sweepers.test.ts`, `workers/__tests__/*.test.ts`.

**2.4 Best-effort schedule registration in seedDefaults and onOrganizationCreated.** `lib/scheduling.ts` (v5-shaped stable ids copied from checkout, queue constants, AppContainer type, `false` without scheduler, AggregateError on failure, bounded retry only without a caller transaction). `setup.ts` hooks catch + `logger.error` + `reportTelemetryError`. Tests: `lib/__tests__/scheduling.test.ts`, extended `__tests__/setup.test.ts` (#8462).

**2.5 Upgrade action assisted_selling.register-schedules with five locales.** `upgrades.ts`, `upgrades/0.12.0-register-schedules.ts` (organization scope, `requiredModules: ['scheduler']`, `{ em, afterCommit: deferAfterCommit }`, failure throws). Four keys in de/en/es/ko/pl + compat copies. Tests: `upgrades/__tests__/registerSchedules.test.ts`.

**2.6 Privacy class erasure through the erase routine.** `capabilities: ['export', 'erase']`; `eraseSubject` modelled on cart's: buyer subjects erase threads, staff subject clears rep names in `request.scope`, staff ids retained as references (blockers with `requiresRootRef` under strict `hard_delete`, none with `fallbackToAnonymize`), dry run counts only, `withReceipt('erase', …)`, `tableBreakdown`, delete/anonymize refs. Tests: `__tests__/privacy.test.ts`.

**2.7 Declare scheduler as an optional module dependency with its capability label.** Added at checkpoint 1: `yarn check:module-coupling --fail` reported the new pair `R1:assisted_selling:scheduler` for `resolve('schedulerService')`. Fix as customer_groups does: `optionalRequires: ['scheduler']` in `index.ts` and the `assisted_selling.optionalRequires.scheduler` capability label in five locales + compat copies (no baseline row).

### Phase 3 — Proofs and notes

**3.1 Playwright TC-ASSIST-004 erasure triggers.** Staff deletion through `DELETE /api/auth/users` in two organizations; portal-user deletion through `DELETE /api/customer_accounts/admin/users/:id`; second tenant untouched; bounded DB polling.

**3.2 Playwright TC-ASSIST-005 schedules and upgrade action.** Organization created through the API gets two `scheduled_jobs` rows; the upgrade action restores them and is idempotent; gated on `upgrade_actions` + `UPGRADE_ACTIONS_ENABLED` (TC-CGRP-039 probes). Row in `.ai/qa/gated-integration-tests.md`.

**4.1 Adopt the shared stable schedule UUID helper after merging main.** Added at the final gate: main gained #13332 (`stableScheduleUuidV5` in `@open-mercato/shared/lib/retention/schedule` plus a guard that forbids local `stableUuidFromString` copies). `lib/scheduling.ts` imports the shared helper; ids are unchanged (same v5-shaped hash).

**3.3 Upgrade note fragment assisted-selling-retention-erasure.** Two schedules, the upgrade action per organization (CLI form), three erasure triggers, privacy erasure.

## Audit findings in scope

From `.ai/analysis/pre-implement-2026-09-22-assisted-selling-release-5.md` (no step audit `pre-implement-r5-as6.md` exists):
- **C3** subscribers take scope from the trusted context; payload scope is only a cross-check → 2.2.
- **I5** sweeper scheduling, upgrade action, names → 2.3, 2.4, 2.5.
- **I6** staff erasure never runs (reads `userId`) → 2.2 reads `payload.id` through `readAuthUserDeletedPayload`.
- **D9** the `communication_channels` precedent reads `payload.userId` → not copied; its own bug is out of scope.
- **#19** registration throws out of `seedDefaults` (#8462) → 2.4 never throws.
- **#20** queue / worker names → `assisted_selling.idle_close` / `assisted_selling:idle-close`, `assisted_selling.retention` / `assisted_selling:retention` (frozen by §11b).
- **#21** staff erasure no-op + home-org filter; basket purge erases one thread → 2.2.
- **#22** erase not one transaction; hard-coded label → 2.1.
- **#42** `thread.closed` `reason` → documented in §6.8 already; 2.2/2.3 emit `erased` / `idle` with trusted options.

## Differences from the card / reference (R4 — the spec wins)

1. Package `packages/assisted-selling`, gate `@open-mercato/assisted-selling` (not core).
2. Upgrade action is module-owned (`upgrades.ts`), not `configs/lib/upgrade-actions.ts` (RL-3, R8 stale); version `0.12.0`; keys `assisted_selling.upgradeActions.schedules.*`.
3. Scheduling never throws from setup (§5.10 I5, "Rules for porting"); supersedes the card's "throws it to the caller". The upgrade action lets a failure throw. Bounded retry only without a caller transaction. `Fixes #8462`.
4. Organizations created later via `setup.ts` `onOrganizationCreated` (platform hook), not an own `directory.organization.created` subscriber (spec rev 6.7 line).
5. Stable schedule ids use checkout's v5-shaped `stableUuidFromString` (copied, not imported) instead of the reference's raw sha256 slice.
6. Trusted scope (C3): the reference prefers payload scope over context; here context is authoritative and payload scope only cross-checked.
7. Basket purge erases every thread on the basket (reference `findOne`).
8. Staff deletion: `readAuthUserDeletedPayload` → `id` (reference reads `userId`), tenant-wide (reference filters by the payload organization), `display_name = NULL` (reference stores the "Former team member" literal, §5.2).
9. Erase is one transaction with a conditional soft-delete; returns `{ erased, closedOpenThread }`; `thread.closed` `reason: 'erased'` for a thread the call closed (§6.8, rev 6.7). Reference: separate statements, boolean, no event.
10. Idle-close emit passes trusted options (AS2a Decision 14); the reference's emit had none.
11. Workers and scheduling type the container as `AppContainer` (not `awilix`).
12. Privacy class gains `erase` (RL-45 D1); the reference had no privacy class.
13. `cart.cart.purged` after CA8 (#13312, merged) carries `tenantId` / `organizationId` in the payload as well as the emit options; the docs-prerequisite sentence "carries only `{ cartId, kind, proposedToCartId }`" is adjusted to the current emitter. The rule "a payload without scope fields is not a reason to ignore the event" stays and keeps a test.
14. `customer_accounts.user.deleted` admin emit now lives in `customer_accounts/commands/users.ts` (#13279 merged 2026-12-19), same payload `{ id, email, tenantId, organizationId, deletedBy }` and `organizationEventScope`; the emit is fire-and-forget (`void … .catch`), so TC-ASSIST-004 polls.
16. `index.ts` gains `optionalRequires: ['scheduler']` and one more i18n key (`assisted_selling.optionalRequires.scheduler`) beyond the four upgrade-action keys: the module-coupling gate requires a declared, labelled optional dependency for the `schedulerService` resolve (customer_groups precedent). Not in the card's file list; no baseline row added.
15. Real-database proofs are Playwright specs; sweepers are unit-proven only (no async queue in Playwright) — RL-45 D3, RL-2.

## Risks

- Data deletion on real deletions: erase is scoped tenant + organization + thread and conditional on `deleted_at IS NULL`; cross-tenant tests in unit and Playwright suites.
- `customer_accounts.user.deleted` is not persistent: a failed inline erase is reported, not redelivered (D-AS6-1 A, #13309).
- Sweepers have no real-database run in this PR.
- Release blocker (§11 I14): a 0.12.0 tag needs AS5 too.

## External References

- None (`--skill-url` not used).
