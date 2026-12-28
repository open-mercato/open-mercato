# Execution plan — cover GDPR QA regressions (adopted from PR #12643)

**Origin:** adopted by `om-auto-continue-pr` on 2026-12-17 because PR #12643 had no tracking plan.

**Author:** @pkarw

## Goal

Add durable Playwright coverage for the reported portal email correction and keyboard focus regressions. Record exact-head QA evidence for the fixes.

## Evidence

- [QA findings #12819](https://github.com/open-mercato/open-mercato/issues/12819) and [#12820](https://github.com/open-mercato/open-mercato/issues/12820).
- [Existing complex-depth QA evidence](https://github.com/open-mercato/open-mercato/pull/12643#issuecomment-7792140586) reports both fixes passing on `6869706413` and the previously crashing GDPR notice test green in CI.
- The [source GDPR design PR](https://github.com/open-mercato/open-mercato/pull/11961) supplies implementation context.

## Non-goals and assumptions

Keep this QA follow-up scoped to the user's request. The PR description separately tracks consent evidence, sign-in activity, the official-module release matrix, and changes requiring maintainer approval. Existing fixes are retained unless a regression test reveals a remaining defect. Keep human QA sign-off on the existing lane.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Landed fixes

- [x] 1.1 Preserve the existing portal email correction and dialog focus fixes — 6869706413

### Phase 2: Regression coverage and evidence

- [x] 2.1 Add self-contained Playwright coverage for email-change confirmation with the original password and focus restoration after Escape, Cancel, and close. — dbbe6125df
- [x] 2.2 Verify the scoped GDPR notice test and the new Playwright coverage, run the validation gate, and record exact-head review and QA evidence. — fd84dbd187

## Verification

- [Scoped QA evidence](https://github.com/open-mercato/open-mercato/pull/12643#issuecomment-7799839116) records both Playwright scenarios passing in Chromium against the isolated Enterprise production build. All five GDPR notice tests and 37 related portal unit tests passed. Package builds, generation, translation checks, and workspace typecheck passed using the local runner.
- The full local test gate stopped on two existing documentation assertions: `TC-DOCS-GDPR-001` reports missing and stale workspace classifications, and `push-env-table.test.mjs` reports an undocumented notification delivery retention variable. The QA follow-up did not change those sources. Clear these failures before the final review and completion status update.
- Commit `94c04dd24a` corrected both documentation assertions. The Docusaurus build and all 37 docs tests passed.
- [Hosted merge validation](https://github.com/open-mercato/open-mercato/actions/runs/50010722090/job/154162243180) failed in `customer_groups/__tests__/data-exit.test.ts` after main added `CustomerPurchaseApproval` in #12745. The merged tree has six customer-group entities and a purchase-approval privacy class. The GDPR return declaration and coverage still describe five. Resolve the purchase-approval field policy and organization-scope assertions against the current base, then rerun the gate before final review.
- Commit `1aeb147f01` added the organization-scoped purchase-approval projection and tested the exclusion of actor IDs and encrypted decision notes. All 656 customer-groups unit tests passed.
- Commit `a6d0e9d063` reconciled the translations coverage with the already-denied technical outbox. Both portal Playwright regressions passed again after the base merges. [Exact-head portal QA](https://github.com/open-mercato/open-mercato/pull/12643#issuecomment-7799839116)
- Commit `fd84dbd187` fixed eager registry generation for a named HTTP handler with no default export. All 52 focused generator tests passed. The packed CRM production build and 22 smoke tests passed locally, and hosted `Boot crm` passed.
- The local package builds, generation, translations, workspace typecheck, application build, and template parity passed. The [full hosted Test step](https://github.com/open-mercato/open-mercato/actions/runs/50027174058/job/154220433025) and all four core-timezone shards passed on the reviewed code. The automated follow-up review recorded no actionable findings. Independent GitHub approval and human QA remain merge requirements.
