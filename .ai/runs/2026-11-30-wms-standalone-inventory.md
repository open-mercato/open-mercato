# Standalone WMS inventory

Source doc: .ai/specs/2026-11-30-wms-standalone-inventory.md

## Goal

Run warehouse inventory with Catalog and the platform kernel. Make Sales fulfillment an optional WMS integration, and support that integration when Customers is absent.

## Scope

WMS inventory and vendor lookup, Sales customer lookups and snapshots, the optional Sales–WMS module, existing-app compatibility, standalone configurations, and regression coverage.

## Implementation Plan

1. Document the supported configurations and compatibility of fulfillment contracts.
2. Extract Sales integration behavior and make WMS vendor lookup optional.
3. Make the Customers-dependent paths in Sales optional and declare direct consumers' requirements.
4. Wire application configurations and exercise the standalone and integrated paths.
5. Run the configured gate, review the combined diff, and update the single PR.

## Risks

Existing warehouse assignments, order events, route authorization, Sales document snapshot behavior, migration ownership, and generated starter configuration must remain compatible. Verify initialization and API behavior in disposable environments.

## Progress

PR: #11280

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Contract and design

- [x] 1.1 Record supported configurations and compatibility — f168583034

### Phase 2: Runtime boundaries

- [x] 2.1 Extract the optional Sales fulfillment integration and Customers vendor lookups — e3b430c63c
- [x] 2.2 Make Sales work without Customers — e3b430c63c

### Phase 3: Adoption and verification

- [x] 3.1 Wire app configurations and prove all supported combinations — 7df83e6d3f
- [x] 3.2 Pass the validation gate and review the PR — 7df83e6d3f

### Phase 4: QA remediation, main merge, and CI stabilization

- [x] 4.1 Merge latest `main` and resolve conflicts (`UPGRADE_NOTES.md`, `package.json`, `integration-discovery.ts`, `DealsTimelineBoard.tsx`) — 85669fccc1
- [x] 4.2 Fix all `@Kapsik89` QA findings (#11524, #11525, #7901, #11526, #11527 / #6545) and CI failures (`preset-boot.yml`, `Dockerfile`) — 9d71b1cd75, a059481de7
- [x] 4.3 Verify fixes with full validation gate, code review, and `om-auto-qa-pr` browser QA — a23c25b074

### Phase 5: Main conflict resolution & CI root-cause remediation

- [x] 5.1 Merge latest `main` (`3ee238f130`) and resolve 9 catalog/customers/sales conflicts preserving optional Customers/Sales decoupling (including people+company customer price rules via `customerPaths` and parallel product reads via `catalogCommerceLookup`) — d16213d321
- [x] 5.2 Fix `yarn telemetry:check-client` CI failure in `InjectionSpot.tsx` by switching to `reportTelemetryError` with regression test — 884bc21ee6
- [x] 5.3 Fix `R2:sales:customers` module-coupling regression from `main` (`#10266`) by routing `sales/lib/addressCustomValues.ts` through `customerReferenceReader`, update test harness, and regenerate `source-link-inventory.json` — c53a3828cd, b896d03663, 51e0cc9cf1

## Verification

- Phase 5 CI & conflict remediation (`d16213d321`, `884bc21ee6`, `c53a3828cd`, `b896d03663`, `51e0cc9cf1`): full local validation gate (Node 24.22.3) passed — `yarn build:packages`, `yarn generate`, `yarn build:packages`, `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, `yarn i18n:check-usage`, `yarn typecheck`, `node scripts/check-deprecations.mts`, `yarn lint`, `yarn packages:check-peer-deps`, `yarn logger:check-console:ci`, `yarn telemetry:check-client`, `yarn check:module-coupling` (`0` new blocking pairs, `0` stale, `0` preset-breaking), `yarn template:sync`, DS lint on all 7 touched `.tsx` files (`0` errors/warnings), `yarn build:app`, and `yarn test` across all 80/80 workspace suites (including `@open-mercato/core` and `create-mercato-app` `1378` passed / `0` failed / `5` skipped).

- Phase 4 QA remediation & CI stabilization (`85669fccc1`, `9d71b1cd75`, `a059481de7`, `a23c25b074`): local validation (`yarn build:packages`, `yarn generate`, `yarn typecheck`, `yarn build:app`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn template:sync`, `yarn check:module-coupling`, `yarn logger:check-console`, DS lint on changed `.tsx`, `playwright-install-retry.test.mjs`, `dockerfile-runtime-copy.test.mjs`, and targeted Core/UI/CLI Jest suites) passed; independent code-review findings were resolved in `a23c25b074`; live Chromium `om-auto-qa-pr` browser QA against an ephemeral production build verified F-02 (#11525), F-03 (#7901), F-04 (#11526), and F-05 (#11527 / #6545) on desktop + mobile with 0 console errors and 0 5xx responses (F-01 #11524 is covered by unit tests and `TC-SALES-9207-customers-optional.spec.ts` for the packed Customers-free Fulfillment preset).

- The [packed preset workflow](https://github.com/open-mercato/open-mercato/actions/runs/46448140901) passed all six jobs, including inventory-only WMS, fulfillment with Customers disabled, and legacy activation.
- Local validation used Node 24.22.3. Package builds, generation, translation checks, typecheck, and the production app build passed. The repository unit run passed 51 of 52 tasks, including 33,921 Core tests. The final starter rerun passed 1,318 tests with six skipped after regenerating the source links and updating the preset assertion.
- The dependency analyzer reported the same three blocking findings on main at `de170e6f5b` and on this branch, with zero preset-breaking findings. The findings involve Ecommerce's Customer Accounts read, Maintenance's Customer Accounts read, and an attachments reference in a Messages integration test.
- Independent review checked tenant and organization scope, retained contracts, legacy registration, explicit opt-outs, and historical records. The [warehouse screenshot](https://github.com/open-mercato/open-mercato/pull/11280#issuecomment-7282776823) is available for manual QA.
