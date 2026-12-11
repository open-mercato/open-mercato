# Execution plan — invitation company-scope browser coverage (PR #11883)

**Origin:** adopted by `om-auto-continue-pr` on 2026-12-08 from PR #11883 and issue #11918.
**PR:** #11883 · **Base:** `main`

## Goal

Complete issue #11918's durable browser regression coverage alongside the existing invitation company-scope correction in PR #11883.

## Scope

Customer Accounts integration fixtures and browser scenarios: genuine person-card invitations and captured mail, stale company links and whole-record preservation, valid/replayed/unlinked/pending-signup acceptance, staff permissions and concurrent writes, locale/accessibility/mobile states, and persistent worker delivery.

## Non-goals

No duplicate source fix, public-contract change, release adaptation, QA waiver, or base-branch merge.

## Evidence

| Conclusion | Evidence | Confidence |
|---|---|---|
| Company revalidation already exists on this PR | PR #11883, commit `59bd683e80b2f5bdc3c9907fd0ab039afcb3390c` | high |
| Durable browser coverage remains required | Issue #11918 and PR #11883's partial QA report | high |
| Tests belong alongside their source prerequisite | Source fix is absent from current main; original PR is unclaimed | high |

## Assumptions

The operator's instruction to continue autonomously authorizes completing the unclaimed existing source PR with its requested follow-up tests. Preserve its source correction and earlier review evidence, then obtain review of the final change. Use the repository-owned disposable integration runner.

## Risks

Native preparation previously exceeded 300 seconds. Diagnose preparation from its logs rather than weakening readiness or assertions. Test fixtures must isolate tenants and clean every owned row, including invitations without public delete endpoints. No successful test or QA result is inferred from source inspection.

## Progress

### Phase 1: Already landed on this PR

- [x] 1.1 Revalidate the invitation company before token consumption — 59bd683e80

### Phase 2: Browser regression coverage

- [x] 2.1 Prepare and explore the native disposable environment, diagnosing the preparation timeout. — Cold preparation passed in approximately 305 seconds (initialization 58s, package build 14s, generation 13s, rebuild 1s, app build 204s, readiness 14s). Genuine invitation, unlink/delete refusal, valid acceptance and two-actor stale-write paths were exercised in Chromium.
- [x] 2.2 Add self-contained invitation scope, lifecycle, authorization, concurrency, and browser state regressions. — Commits `49c6fba616` and `a57fe647fa`; eleven scenarios across three specs with isolated fixtures and cleanup.
- [x] 2.3 Run the new scenarios and relevant existing coverage; record exact results and artifacts. — Native disposable runner: 11 passed, zero skipped or flaky, 59.5s. Existing service/ownership/acceptance-route coverage: 3 suites, 52 tests passed. Browser evidence: https://github.com/open-mercato/open-mercato/pull/11883#issuecomment-7508451844.

### Phase 3: Verification and publication

- [x] 3.1 Complete configured validation and review the final diff. — Local runner: all nine configured commands passed in order on `a57fe647fa`; full workspace test gate passed 71 tasks, followed by a successful production app build. Final documentation changes passed `yarn lessons:check` and `git diff --check`.
- [x] 3.2 Update the existing PR and issue linkage, report evidence, and release owned claims. — The existing PR closes #11918 and carries the browser evidence. The issue claim was handed off and released. The driver retains the PR claim through final independent review and releases it in the final tracker completion transaction; that review and release are reported on the PR.

## Independent review follow-up

The final review of `200698b610` identified one Medium finding: adding a Customers fixture to the existing independent re-invitation spec made it fail in reduced-module installations. Restored that spec byte-for-byte to current main. The linked pending-signup assertions remain in `TC-CACC-INVITE-COMPANY-002.spec.ts`, whose supported dependency metadata already requires Customers and Portal.

The actual discovery API selected only the independent re-invitation spec with Customer Accounts and Portal enabled, and all four specs when Customers was added. Core typechecking passed. The native disposable runner then passed all 13 cases (eleven company browser cases plus both original re-invitation cases), with zero skipped or flaky tests. No production behavior, assertion, test budget, or skip policy changed. The revised head returns to the same independent reviewer before tracker finalization.
