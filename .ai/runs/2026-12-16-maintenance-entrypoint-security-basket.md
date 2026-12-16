# Maintenance entry-point security basket

Status: in-progress
Engine: om-auto-create-pr (steps: 6, --loop: no)

## Goal

Consolidate exactly #12824 and #12838 on current main, retaining original authorship and complete functional changes, while keeping originals open until three review/autofix and QA rounds actually pass.

## Scope

- Both existing page proxies and their shared proxy request-gate tests.
- Enterprise SSO transaction advisory-lock execution and its five affected tests.
- This plan only; no parent regression-basket commits.

Base: b977c1dbac276db2ac4804731390f1a18bacd508 (origin/main at preparation).
Sources: #12824 at 8ade73e382623fa54ea56edc6bfdce985adf173f; #12838 at e235ea200d3656c64c345819fe6dce7f702d7ea4.
Both original commits are authored by open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>; cherry-pick with source trailers preserves credit.
Source doc: .ai/specs/2026-12-10-guided-tours-module.md
Related contracts: .ai/specs/enterprise/2026-11-26-sso-verified-email-domains.md and .ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md.

## Implementation Plan

### Phase 1: Preserve both fixes

1.1 Publish this plan as a watchable draft PR.
1.2 Carry #12824 with original authorship and source reference.
1.3 Carry #12838 with original authorship and source reference.

### Phase 2: Scoped verification and handoff

2.1 Run focused proxy/CSP/SSO tests, scoped typechecks and review the current-main diff.
2.2 Complete three actual current-head independent review/autofix and live QA rounds.
2.3 Record current-head CI and release claims, retaining a draft while verification remains blocked.

## Risks and non-goals

Browser QA mode is pending on the parent. Do not boot an environment, use a visible browser, or duplicate that question. Live embedding (approved origin success, disallowed origin rejection, nonce rendering), deployed PostgreSQL concurrency, and three complete review/QA rounds remain required. Prior source approvals and author test claims do not transfer. The preparer cannot approve its own PR with its author identity; do not publish a native review under another identity. No children are authorized. Full repository validation is outside the task's lean scope; run only relevant tests and scoped typechecks and disclose missing generated/declaration prerequisites. No dependencies, migration, reset, public contract changes, source declaration changes, merge into main, force push, branch deletion, or original closure.

## Progress

PR: #12854

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve both fixes

- [x] 1.1 Publish this plan as a watchable draft PR. — 5179b15b56
- [x] 1.2 Carry #12824 with original authorship and source reference. — 2ccb6c990a
- [x] 1.3 Carry #12838 with original authorship and source reference. — e0eff9c710

### Phase 2: Scoped verification and handoff

- [ ] 2.1 Run focused proxy/CSP/SSO tests, scoped typechecks and review the current-main diff.
- [ ] 2.2 Complete three actual current-head independent review/autofix and live QA rounds.
- [ ] 2.3 Record current-head CI and release claims, retaining a draft while verification remains blocked.
