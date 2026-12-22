# Execution Plan: Finance Ledger & Prototypes Bundle (#6439, #11389, #12003, #6708, #7483, #11586)

- **Date:** 2026-12-16
- **Branch:** `feat/finance-ledger-and-prototypes-bundle`
- **Base branch:** `main`
- **Engine:** `om-auto-create-pr` (12 steps, `--loop: no`)

## Goal

Consolidate six open finance/ledger pull requests (`#6439`, `#11389`, `#12003`, `#6708` by `@mikoajp`; `#7483`, `#11586` by `@zielivia`) into a single merge-ready PR against `main` with full original contributor credits (`Co-authored-by:` trailers and PR body attribution), resolve all inherited review findings and cross-PR interactions, add any missing integration tests, pass the full validation gate + `om-auto-review-pr --autofix`, and run `om-auto-qa-pr` with published inline screenshots.

## Scope

1. **PR #6439 (`@mikoajp`)** — Default chart of accounts import (`ledger` command, route, UI button, locales, unit/BDD/integration tests, spec).
2. **PR #12003 (`@mikoajp`)** — Account balances, trial balance report, account-create `Idempotency-Key` protocol & CLI commands, base-currency posting fence (`ledger` + `currencies`, migrations, ACL, locales, upgrade note, unit/integration tests).
3. **PR #11389 (`@mikoajp`)** — Organization posting settings for `sales_invoices_gl_posting` (`GET`/`PUT` API, settings page, `ModuleConfig` storage with optimistic locking & advisory lock, locales, unit/integration tests).
4. **PR #6708 (`@mikoajp`)** — New `journal_entry_line_dimensions` module (entity, migration, command, validators, locales, module registration & template sync, unit/BDD/integration tests).
5. **PR #7483 (`@zielivia`)** — Interactive in-app `finance_previews` prototype module (`apps/mercato` + `create-app` template parity, ACL, locales, DS check updates, unit/integration tests).
6. **PR #11586 (`@zielivia`)** — Standalone HTML prototype & storyboard under `.ai/prototypes/finance-core/` + fixing all 11 inherited review findings (8 major + 3 minor) from the 2026-12-16 review.

### Non-goals

- Do not merge or close the original 6 PRs (left for maintainers once this consolidated PR lands).
- Do not touch CODEOWNERS design-system governance files.
- Do not introduce new production npm dependencies.

## Implementation Plan

### Phase 1: Merge the 6 source PRs onto `origin/main` with contributor attribution

- **1.1** Inspect exact file overlaps and commit histories across the 6 fetched PRs (`#6439`, `#11389`, `#12003`, `#6708`, `#7483`, `#11586`).
- **1.2** Integrate `#6439` and `#12003` onto the branch, resolving shared `ledger`/`auth`/i18n/test-helper overlaps cleanly with `Co-authored-by: Mikołaj Przybysz`.
- **1.3** Integrate `#11389` and `#6708` onto the branch, resolving `modules.ts`, template sync, `tableInventory.generated.ts`, and `cucumber.config.cjs` overlaps with `Co-authored-by: Mikołaj Przybysz`.
- **1.4** Integrate `#7483` and `#11586` onto the branch, reconciling `modules.ts`, `auth/i18n`, `eslint.ds.config.mjs`, template parity, and `.ai/prototypes/finance-core/` with `Co-authored-by: zielivia`.

### Phase 2: Resolve inherited review findings, cross-PR interactions, and missing integration tests

- **2.1** Fix all 11 inherited review findings from `#11586` (`.ai/prototypes/finance-core/`), verify `#11389`/`#6439` inherited points, and check `#7483` DS lint delta.
- **2.2** Run `yarn generate`, `yarn template:sync:fix`, `yarn check:module-coupling`, and `yarn i18n:check-*`, fixing any codegen, coupling, i18n, or cross-PR interaction issues (e.g., `#6439` default CoA import interacting with `#12003` idempotency/base-currency fence).
- **2.3** Audit integration test coverage across all 6 features and add missing integration tests covering cross-PR interactions and any uncovered UI/API journeys.

### Phase 3: Full validation gate, review, QA with screenshots, and PR finalization

- **3.1** Run the full `validation.commands` gate (`build:packages`, `generate`, `build:packages`, `i18n:check-sync`, `i18n:check-values --baseline`, `i18n:check-usage`, `typecheck`, `test`, `build:app`) plus `template:sync`, `check:client-boundaries`, and `check:module-coupling`; fix any failures until green.
- **3.2** Update the PR body with complete contributor credits, consolidated scope, and validation summary; normalize SDLC labels and post the consolidated label-rationale comment.
- **3.3** Run `om-auto-review-pr --autofix` in an isolated review loop until clean / approvable with no Critical/High/Medium findings.
- **3.4** Run `om-auto-qa-pr`: boot the app via `om-prepare-test-env`, execute integration tests + browser walkthrough across all touched surfaces, capture screenshots, publish inline screenshot evidence via `attach-image-evidence`, and fix + re-review if any QA issue surfaces.
- **3.5** Post the final run summary comment, flip PR from draft to ready (`mark-pr-ready`), record `PR: #{n}` under Progress, release locks, and clean up the worktree.

## Risks

- Shared file overlaps across `#6439` + `#12003` (`ledger` commands, i18n, test helpers), `#6708` + `#7483` (`apps/mercato/src/modules.ts`, `packages/create-app/template/src/modules.ts`), and `#12003` + `#7483` (`packages/core/src/modules/auth/i18n/*.json`).
- Database migrations from `#12003` (`ledger`) and `#6708` (`journal_entry_line_dimensions`) must apply cleanly on a fresh database during QA and integration tests.
- `#7483` introduces a large `finance_previews` UI surface with DS lint warnings (`om-ds/no-nested-frames`, `om-ds/prefer-business-block`) that must be audited during review.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Merge the 6 source PRs onto `origin/main` with contributor attribution

- [x] 1.1 Inspect exact file overlaps and commit histories across the 6 fetched PRs — f66aa74b7a
- [x] 1.2 Integrate #6439 and #12003 with contributor attribution — b672a9c8b7, b4b68753d3
- [x] 1.3 Integrate #11389 and #6708 with contributor attribution — 5e8d498d84, e8511445b6
- [x] 1.4 Integrate #7483 and #11586 with contributor attribution — a82311648a, 8504269abb

### Phase 2: Resolve inherited review findings, cross-PR interactions, and missing integration tests

- [x] 2.1 Fix inherited review findings from #11586, #11389, #6439, and #7483 — cd5a772631
- [x] 2.2 Run codegen, template sync, coupling, and i18n checks and resolve cross-PR interactions — cd5a772631
- [x] 2.3 Audit integration test coverage and add missing integration tests — 7b65b46d12

### Scope Additions Requested Mid-Run

- **Close all 6 source PRs** (`#6439`, `#11389`, `#12003`, `#6708`, `#7483`, `#11586`) with credits pointing to `#12756`.
- **Extract the financial accounting modules into standalone `@open-mercato/ledger`** (`packages/ledger`), moving `ledger`, `sales_invoices_gl_posting`, and `journal_entry_line_dimensions` out of `@open-mercato/core` with deprecated `@open-mercato/core/src/compat` re-export shims, CLI redirect (`MOVED_CORE_MODULES`), Docker/CI/template/BDD/i18n wiring, and upgrade notes aligned with `.ai/specs/2026-11-15-modularize-core-business-modules.md`.

### Phase 3: Full validation gate, review, QA with screenshots, and PR finalization

- [x] 3.1 Run full validation gate, extract `@open-mercato/ledger`, and fix any failures — fbda2c0c61, 323c62efef, 00d8e9f947
- [x] 3.2 Refresh PR body with contributor credits, close source PRs, and apply SDLC labels — #12756
- [x] 3.3 Run om-auto-review-pr with autofix until clean (0 Critical / 0 High / 0 Medium) — 6826e6cc09
- [x] 3.4 Run om-auto-qa-pr, pass 62/62 live Playwright integration tests, and publish 7 inline QA screenshots — qa-evidence-pr-12756
- [x] 3.5 Post final summary comment, flip PR ready, and clean up worktree — #12756

PR: #12756
