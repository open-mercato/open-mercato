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

An isolated packed CRM run reached Playwright after provisioning Verdaccio, installing dependencies, migrating, and initializing. Ten tests passed and one was skipped. The crawl identified a staff lookup during hydration and missing-provider requests from the AI playground. The packed rerun passed the crawl on its first attempt. Ten tests passed, one was skipped, and the dashboard assertion was corrected and checked against the captured live catalog response. Hosted CI will exercise the revised assertion and run Empty and WMS.

## Progress

PR: #11257

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preset and module diagnostics

- [x] 1.1 Complete deployment guards and preset dependency checks — 535dde6be2
- [x] 1.2 Add the standalone preset browser suite and CI matrix — d2274b5310
- [x] 1.3 Resolve the remaining preset dependency findings — c748aa8802
- [x] 1.4 Expose inactive optional capabilities in scaffolding and settings — eeac155a5f

### Phase 2: Verification

- [ ] 2.1 Run ordered validation and review the combined change
