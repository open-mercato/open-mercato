# Execution Plan: Supersede PR #7690 — Deal Detail Mobile QA Fixes & Regression Coverage

- **Date:** 2026-12-15
- **Branch:** `fix/pr-7690-deal-mobile-overflow`
- **Base:** `main`
- **Supersedes:** #7690 (original author: `@pgaluszk`)
- **Related Issue:** #7206 (follow-up #9426)

## Goal

Supersede PR #7690 while preserving credit for original author `@pgaluszk`, verify and fix any remaining QA issues on the deal detail page at 390px (English and Polish) and 1440px desktop, land updated Playwright integration test coverage (`TC-CRM-7206-deal-mobile-overflow.spec.ts`), document visual verification with `om-auto-qa-pr`, and complete `om-auto-review-pr`.

## Scope

- **In scope:**
  - Live browser verification of `/backend/customers/deals/[id]` (Activities tab, Related documents tab, planned/completed/canceled activities, English and Polish locales, 390×844 and 1440×900 viewports) plus another Related documents host (person detail).
  - Minimal layout fixes in `packages/core/src/modules/customers/components/detail/` or `packages/documents/src/modules/documents/widgets/injection/related-documents/` if any overflow/overlap defect remains on `main`.
  - Carrying forward and updating `packages/core/src/modules/customers/__integration__/TC-CRM-7206-deal-mobile-overflow.spec.ts` (preserving `@pgaluszk` attribution) to match current `main` UI, address PR #7690's review nit (verify buttons exist before measuring, use reliable card boundaries), and cover the Polish 390px activity-type row.
  - Running `om-auto-review-pr` and `om-auto-qa-pr` (with inline screenshot evidence).
  - Closing/superseding PR #7690 with proper `Supersedes #7690` and `Credit: original implementation by @pgaluszk.` attribution.
- **Non-goals:**
  - Redesigning the deal detail page or unrelated customer detail surfaces.
  - Modifying design-system governance files or shared `SectionHeader` contracts.

## Implementation Plan

### Phase 1: Inspect live deal detail page and fix remaining QA issues

- **1.1** Boot an isolated ephemeral environment via `om-prepare-test-env` and reproduce the PR #7690 QA scenarios on `main` (390×844 EN/PL, 1440×900 desktop, Activities and Related documents tabs).
- **1.2** Fix any remaining mobile overflow, overlap, or layout QA defects found on the deal detail page (with unit tests if component code changes).

### Phase 2: Carry forward and strengthen `TC-CRM-7206` integration coverage

- **2.1** Port `@pgaluszk`'s `TC-CRM-7206-deal-mobile-overflow.spec.ts` onto `main`, align selectors with the current UI (`Add activity` heading, updated composer actions), address PR #7690's review nit (assert every expected button is visible before measuring card containment), and add Polish 390px activity-type button non-overlap assertions.
- **2.2** Execute `TC-CRM-7206` (and related unit tests) in the ephemeral environment until green.

### Phase 3: Validation, review, UI QA evidence, and supersede PR #7690

- **3.1** Run configured validation checks (`build:packages`, `generate`, `i18n` checks, `typecheck`, `test`, `lint`, `build:app` / affected checks as required).
- **3.2** Run `om-auto-review-pr` on the PR and apply any actionable findings.
- **3.3** Run `om-auto-qa-pr` against the final head and attach inline screenshot evidence.
- **3.4** Finalize labels, summary comment, flip PR to ready, and supersede PR #7690 preserving `@pgaluszk` credit.

## Risks

- `main` has evolved since PR #7690 was first opened (e.g., #8536 and #8848 updated `InlineActivityComposer`, `ActivityTypeSelector`, `ActivityTimeline`, and `RelatedDocumentsWidget`), so existing `TC-CRM-7206` selectors (`Log activity`, `Schedule`) need careful alignment and live verification.
- Ephemeral test environment boot requires building packages and running `generate` first in a fresh worktree.

## Progress

PR: #12651

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Inspect live deal detail page and fix remaining QA issues

- [x] 1.1 Boot isolated ephemeral env and reproduce PR #7690 QA scenarios on main — verified on `main` (`d897da2158`): 390×844 EN/PL (Activities + Related documents), 640px, 1024px, 1280px, 1440px, and 1536px all render with 0px page overflow, 0 card overflow, and 0 overlap on ActivityTypeSelector buttons (Polish row-5 overlap from #7690 QA was resolved on `main` by #8536 and Related documents wrapping by #8848).
- [x] 1.2 Fix any remaining mobile QA issues on deal detail page — no additional UI component defects remain on `main`; PR #7690's `TC-CRM-7206` test itself needs selector updates for current `main` (`Add activity`, `Schedule` location), review-nit hardening, and Polish 390px overlap coverage.

### Phase 2: Carry forward and strengthen TC-CRM-7206 integration coverage

- [x] 2.1 Port and strengthen TC-CRM-7206-deal-mobile-overflow.spec.ts with Polish and card-containment checks — `3b055a7be8`, `760b34c085`
- [x] 2.2 Verify TC-CRM-7206 and related tests pass against the ephemeral env — `yarn mercato test:integration TC-CRM-7206 --no-reuse-env` (1 passed) + 5 customers detail unit suites (52/52 passed)

### Phase 3: Validation, review, UI QA evidence, and supersede PR #7690

- [x] 3.1 Run validation gate checks — `build:packages`, `generate`, `build:packages`, `build:app` (ephemeral build), `eslint`, `i18n:check-sync`, `i18n:check-values --baseline`, `i18n:check-usage`, `template:sync`, `@open-mercato/core typecheck`, and 5 related Jest suites all passed
- [x] 3.2 Run om-auto-review-pr pass and apply any findings — loop-index cleanup landed in `e282364997`; self-review APPROVE posted on PR #12651 (0 findings)
- [x] 3.3 Run om-auto-qa-pr and attach inline screenshot evidence — 9/9 steps PASS across EN/PL 390×844 & 1440×900 + dark mode + person-v2 host + 503/Retry; 9 screenshots attached at https://github.com/open-mercato/open-mercato/pull/12651#issuecomment-7735015398
- [x] 3.4 Finalize PR, mark ready, and supersede PR #7690 with original author credit — PR #12651 promoted to ready and PR #7690 closed in favor of #12651 with `@pgaluszk` credit preserved
