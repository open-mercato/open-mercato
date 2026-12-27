# Execution Plan: Remove past-due and 0.12.0-eligible `@deprecated` bridges in `@open-mercato/core` and `@open-mercato/telemetry`

## Goal

Remove 9 past-due and `0.12.0`-eligible `@deprecated` compatibility bridges in `@open-mercato/core` and `@open-mercato/telemetry` (all verified already deprecated in `v0.11.0`), migrate all remaining in-repo callers/tests/docs to their replacements, fix the premature `earliest-removal=0.12.0` JSDoc on `USER_TIMEZONE` in `customers/lib/localDay.ts` (deferred to `0.13.0`), and add an `upgrade-notes/unreleased/` removal fragment.

## Scope

In scope:
1. `packages/core/src/modules/customers/components/detail/assignableStaff.ts` (`earliest-removal=0.7.0`) — remove re-export shim and migrate remaining imports/mocks to `@open-mercato/core/modules/customers/lib/assignableStaff`.
2. `packages/core/src/modules/auth/services/sidebarPreferencesService.ts` (`earliest-removal=0.9.0`) — remove `loadSidebarPreference` and update tests.
3. `packages/core/src/modules/customers/lib/dealStatus.ts` (`earliest-removal=0.9.0`) — remove `DEAL_STATUS_LOSE` (keeping `DEAL_STATUS_LOST`, `isLostDealStatus`, and legacy `'loose'` string matching in `DEFAULT_DEAL_STATUS_VOCABULARY` for persisted rows).
4. `packages/core/src/modules/communication_channels/lib/email-mime.ts` (`earliest-removal=0.11.0`) — remove `assembleRfc2822` (keep `AssembleRfc2822Input`), migrate `packages/channel-ms365/src/modules/channel_ms365/lib/convert-outbound.ts` to async `composeEmailMessage`, and update tests.
5. `packages/core/src/modules/payment_gateways/lib/capture-ledger.ts` (`earliest-removal=0.11.0`) — remove the 8 legacy 4-decimal `bigint` bridge symbols (`parseAmountUnits`, `formatAmountUnits`, `CaptureAmounts`, `resolveCaptureAmounts`, `assertCaptureWithinRemaining`, `reserveCaptureAmount`, `settleCapturedAmount`, `releaseCaptureAmount`), update tests, and remove the retired bridge note in `BACKWARD_COMPATIBILITY.md`.
6. `packages/core/src/modules/customers/api/interactions/decryptedFields.ts` (`earliest-removal=0.12.0`) — remove `applyDecryptedFields` and update tests.
7. `packages/core/src/modules/data_sync/data/validators.ts` (`earliest-removal=0.12.0`) — remove `runSyncSchema` and `RunSyncInput` and update references/tests/docs to `runSyncRequestSchema` / `RunSyncRequestInput`.
8. `packages/core/src/modules/sales/lib/dictionaries.ts` (`earliest-removal=0.12.0`) — remove `backfillDealLossReasonDictionary` and `BackfillDealLossReasonDictionaryResult` re-exports and migrate `sales/cli.ts`, typecheck, and tests to `@open-mercato/core/modules/customers/lib/dealLossReasons`.
9. `packages/telemetry/src/provider/sanitize-sql.ts` (`earliest-removal=0.12.0`) — remove `SanitizeSqlOptions.collapseInLists` fallback and update tests/docs to `collapseLists`.
10. `packages/core/src/modules/customers/lib/localDay.ts` (`USER_TIMEZONE`) — keep export, update JSDoc from `Since 0.10.0; earliest-removal=0.12.0` to `Since 0.12.0; earliest-removal=0.13.0` (actually deprecated after `v0.11.0` in PR #9453).
11. Add an upgrade-note fragment in `upgrade-notes/unreleased/` documenting every removed symbol and its replacement.

Non-goals (handled in separate parallel PRs — untouched here):
- `SearchResultPresenter.badge` / `VectorResultPresenter.badge` (`packages/shared`, `*/search.ts`)
- `packages/scheduler-trigger-*` and `packages/scheduler`
- `newrelic.js` / `applyLegacyNewRelicAgentPreload`
- `configs` / `ui` upgrade-actions bridges (`AppShell.tsx`, `UpgradeActionBanner.tsx`, `configs/api/openapi.ts`)
- `StepInstance.executionTimeMs` (`workflows/data/entities.ts`)

## Implementation Plan

### Phase 1: Customers & Auth bridges + `localDay` JSDoc

- Step 1.1: Remove `packages/core/src/modules/customers/components/detail/assignableStaff.ts` and migrate all remaining in-repo imports and Jest mocks to `lib/assignableStaff`.
- Step 1.2: Remove `loadSidebarPreference` from `packages/core/src/modules/auth/services/sidebarPreferencesService.ts` and update its unit tests.
- Step 1.3: Remove `DEAL_STATUS_LOSE` from `packages/core/src/modules/customers/lib/dealStatus.ts` and update its unit tests (preserving `'loose'` matching for persisted rows).
- Step 1.4: Remove `applyDecryptedFields` from `packages/core/src/modules/customers/api/interactions/decryptedFields.ts` and update its unit tests.
- Step 1.5: Update `USER_TIMEZONE` JSDoc in `packages/core/src/modules/customers/lib/localDay.ts` to `Since 0.12.0; earliest-removal=0.13.0`.

### Phase 2: Communication channels, Payment gateways, Data sync, and Sales bridges

- Step 2.1: Remove `assembleRfc2822` (and dead private `encodeBodyPart`) from `packages/core/src/modules/communication_channels/lib/email-mime.ts` (keeping `AssembleRfc2822Input`), migrate `packages/channel-ms365/src/modules/channel_ms365/lib/convert-outbound.ts` to `await composeEmailMessage(...)`, and update tests.
- Step 2.2: Remove the 8 legacy 4-decimal `bigint` bridge symbols (and dead helpers) from `packages/core/src/modules/payment_gateways/lib/capture-ledger.ts`, update tests, and update `BACKWARD_COMPATIBILITY.md`.
- Step 2.3: Remove `runSyncSchema` and `RunSyncInput` from `packages/core/src/modules/data_sync/data/validators.ts` and update tests, comments, and `data_sync/AGENTS.md`.
- Step 2.4: Remove `backfillDealLossReasonDictionary` and `BackfillDealLossReasonDictionaryResult` from `packages/core/src/modules/sales/lib/dictionaries.ts`, migrate `sales/cli.ts` (preserving the `customers` enabled-module guard), `dictionaries.typecheck.ts`, and `deal-loss-reason-backfill.test.ts` to `@open-mercato/core/modules/customers/lib/dealLossReasons`.

### Phase 3: Telemetry `collapseInLists` removal

- Step 3.1: Remove `SanitizeSqlOptions.collapseInLists` and its IN-only fallback branch from `packages/telemetry/src/provider/sanitize-sql.ts`, and update tests and `.ai/specs/capabilities/telemetry-sql-sanitization.md`.

### Phase 4: Upgrade notes and validation

- Step 4.1: Add removal upgrade-note fragment in `upgrade-notes/unreleased/` listing every removed symbol and its replacement.
- Step 4.2: Run `node scripts/check-deprecations.mts` and targeted build/typecheck/tests for affected packages (`@open-mercato/core`, `@open-mercato/channel-ms365`, `@open-mercato/telemetry`).

## Risks

- `composeEmailMessage` uses nodemailer's `MailComposer`, whose header folding / quoting / CTE output differs slightly from the hand-rolled `assembleRfc2822` — verify `packages/channel-ms365/src/modules/channel_ms365/lib/__tests__/convert-outbound.test.ts` and `email-mime` tests carefully.
- `sales/cli.ts` migrating directly to `@open-mercato/core/modules/customers/lib/dealLossReasons` must retain the `hasEnabledModulesRegistry() && !isModuleEnabled('customers')` check so disabling `customers` still fails cleanly.
- Removing `components/detail/assignableStaff.ts` could break relative Jest mocks if any test still points at `components/detail/assignableStaff` — verify with repo-wide grep and targeted Jest runs.

## Progress
PR: #14129

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Customers & Auth bridges + `localDay` JSDoc

- [x] 1.1 Remove `customers/components/detail/assignableStaff.ts` shim and migrate remaining imports/mocks to `lib/assignableStaff` — fbaaf076a49
- [x] 1.2 Remove `loadSidebarPreference` from `auth/services/sidebarPreferencesService.ts` and update its unit tests — fbaaf076a49
- [x] 1.3 Remove `DEAL_STATUS_LOSE` from `customers/lib/dealStatus.ts` and update its unit tests — fbaaf076a49
- [x] 1.4 Remove `applyDecryptedFields` from `customers/api/interactions/decryptedFields.ts` and update its unit tests — fbaaf076a49
- [x] 1.5 Update `USER_TIMEZONE` JSDoc in `customers/lib/localDay.ts` to `Since 0.12.0; earliest-removal=0.13.0` — fbaaf076a49

### Phase 2: Communication channels, Payment gateways, Data sync, and Sales bridges

- [x] 2.1 Remove `assembleRfc2822` from `communication_channels/lib/email-mime.ts`, migrate `channel-ms365/lib/convert-outbound.ts` to `composeEmailMessage`, and update tests — 9cb97be344e
- [x] 2.2 Remove the 8 legacy 4-decimal `bigint` bridge symbols from `payment_gateways/lib/capture-ledger.ts`, update tests, and update `BACKWARD_COMPATIBILITY.md` — 9cb97be344e
- [x] 2.3 Remove `runSyncSchema` and `RunSyncInput` from `data_sync/data/validators.ts`, update tests and comments/docs — 9cb97be344e
- [x] 2.4 Remove `backfillDealLossReasonDictionary` and `BackfillDealLossReasonDictionaryResult` from `sales/lib/dictionaries.ts` and migrate callers, typecheck, and tests to `customers/lib/dealLossReasons` — 9cb97be344e

### Phase 3: Telemetry `collapseInLists` removal

- [x] 3.1 Remove `SanitizeSqlOptions.collapseInLists` fallback from `packages/telemetry/src/provider/sanitize-sql.ts` and update tests and docs — c098a775218

### Phase 4: Upgrade notes and validation

- [x] 4.1 Add removal upgrade-note fragment in `upgrade-notes/unreleased/` listing every removed symbol and its replacement — d1410159cc0
- [x] 4.2 Run `node scripts/check-deprecations.mts` and targeted validation/tests for affected packages — verified green (`check-deprecations`, `check:module-coupling`, builds, typechecks, and targeted unit tests for `@open-mercato/core`, `@open-mercato/channel-ms365`, and `@open-mercato/telemetry`)
