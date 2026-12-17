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
- [ ] 2.2 Verify the scoped GDPR notice test and the new Playwright coverage, run the validation gate, and record exact-head review and QA evidence.
