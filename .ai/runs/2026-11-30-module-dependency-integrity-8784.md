# Complete module dependency integrity

Source doc: .ai/specs/2026-11-05-issue-8784-module-dependency-integrity.md

## Goal

Exercise each reduced starter preset in CI and show inactive optional capabilities in the CLI, scaffolder, and authenticated settings.

## Implementation plan

1. Reuse the dependency scan, module index, CLI diagnostics, and packed kernel build in #11257. Complete deployment guards and validate preset dependency and provider closure.
2. Exercise the reduced presets through the standalone integration runner and its CI workflow.
3. Generate the scaffolder capability inventory from module metadata and expose the authenticated Modules page.
4. Run the ordered validation gate and review the combined change.

## Risks

The packed kernel is a separate runtime check from the reduced starter preset matrix. The stock CRM preset now enables Scheduler, so missing-Scheduler assertions need a custom module set.

## Verification notes

The coupling report found zero unresolved pairs from a shipped reduced preset to a disabled module. Declaring optional capabilities also exposed pre-existing incoming references in Backups, Customer Accounts, Data Sync, Example, InboxOps, Staff, and Translations. Those source modules are outside the reduced presets. The baseline records these pairs to keep the repository-wide check focused on regressions.

The ordered local gate passed with Node 24.22.3. Both package builds, generation, both translation checks, typechecking, all 52 workspace test tasks, and the production app build succeeded. The follow-up Staff guard passed 40 focused tests. The pagination guard passed with the exact, locally calculated Modules table total documented.

The first hosted matrix passed Empty and all ten applicable CRM functional cases. It exposed cross-navigation cancellation in the crawl and an organization-scope failure in the WMS Catalog fixture. The crawl now uses eight bounded batches and a fresh tab per route. A Chromium fixture confirmed that real API 404/503 responses and script exceptions still fail against the right route. WMS business fixtures now use the tenant admin. Customer owner pickers use the active-organization fallback whenever Staff is unavailable or its deployment is still loading. The rerun covers these changes.

The local WMS rerun installed the published workspace packages, initialized a disposable database, and passed all eight navigation batches plus the Catalog-to-Sales warehouse assignment. The Empty-only scenario skipped as expected.

The local CRM rerun passed 18 tests, including all eight navigation batches, both Modules Settings cases, the inventory authorization checks, and the CRM workflows. The Empty-only scenario skipped as expected. The [CRM Modules screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-11257/module-dependency-integrity-8784/crm-modules.png) shows the expanded Customers capabilities from the running packed app.

## Progress

PR: #11257

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preset and module diagnostics

- [x] 1.1 Complete deployment guards and preset dependency checks — 535dde6be2
- [x] 1.2 Add the standalone preset browser suite and CI matrix — d2274b5310
- [x] 1.3 Resolve the remaining preset dependency findings — c748aa8802
- [x] 1.4 Expose inactive optional capabilities in scaffolding and settings — eeac155a5f

### Phase 2: Verification

- [x] 2.1 Run ordered validation and review the combined change — 515ce39ef9
