# CRM deal status vocabulary consolidation

Status: in-progress
Engine: om-auto-create-pr (steps: 12, --loop: no)
Source doc: .ai/specs/2026-10-18-deal-status-vocabulary.md

## Goal

Carry the complete tenant deal-status vocabulary feature from #9815 onto fresh configured main, retain original authorship and merge-resolution behavior, and publish a verified independent replacement.

## Scope

Exact source 8e8e04a4ebcafe46ed803451b738ceb1052f443b; all 115 net source paths in Customers, dashboard transport, CLI module facts, docs, compatibility record and mirrored environment examples. Base: origin/main at 9fc524a3b7bff2db8a359d0f629793d9a4190f1c. Preserve current company identifiers, pricing, form sections and record-access behavior. No dependencies, workflow/governance changes, foreign data or resources. Sibling CSV/audit_logs/WMS, MFA, privacy and parent readable-form/catalog paths are excluded.

## Ownership and provenance

Claim-Run: 749b7dfa-7937-4c4a-a2ed-19420e773ea5
Claim-Actor: pkarw
Source lock: refs/om-locks/pr-9815 at c766cfbdab5ec45a66ba69f7182e20d2197aebc1.
All 34 prior candidates explicitly released; latest 7608739978/run894e83c9 released December 11. Haxiorz assigned November 18 with no activity in 24 hours; transparently handed back under installed stale-assignment policy, with assignment preserved. Fresh source comments/reviews/events and exact ref checked before claim. No lock recovery or force override.

Preserve the complete source commit ancestry through an ordinary feature-branch integration, including merge 8e8e04a4eb, rather than replaying only nonmerge commits. Human credits: Maciej Dudziak <maciejdzk@gmail.com> and <16521249+haxiorz@users.noreply.github.com>; bot credit: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>. Retain original author dates, source commit IDs, provenance and existing coauthor trailers; record integration resolutions and scoped verification. Source branch stays intact.

## Implementation Plan

### Phase 1: Complete source integration

1.1 Publish this plan as the first commit and open an early draft replacement.
1.2 Inventory all source commits, source merge resolutions and current-main overlaps; reconcile the complete feature without regressing current behavior.
1.3 Add meaningful regression coverage and scoped compatibility/env-template checks.

### Phase 2: Native validation and managed environment

2.1 Prove actual resolver/app/source/output/module roots before installs/builds; use lifecycle-disabled private dependency state.
2.2 Run relevant unit tests and scoped package checks; serialize required generation/builds with the cockpit heavy guard.
2.3 Prepare a managed native disposable PostgreSQL/Redis environment through the installed environment skill and descriptor; verify fixture isolation and head.

### Phase 3: Three review and QA rounds

3.1 Complete substantive om-auto-review-pr --autofix round 1 and actual managed API/headless UI QA round 1 with screenshots.
3.2 Complete substantive om-auto-review-pr --autofix round 2 and actual managed API/headless UI QA round 2 with screenshots.
3.3 Complete substantive om-auto-review-pr --autofix round 3 and actual managed API/headless UI QA round 3 with screenshots.

### Phase 4: Verified publication and handback

4.1 Publish head-bound evidence and honest CI state; preserve human QA flags without supplying human/native selfapproval.
4.2 Mark the replacement ready and close #9815 only after the requested verification gates hold; retain source branch.
4.3 Stop owned resources, release exact owned claims last, publish final parent artifacts and report.

## Risks

- Source has meaningful merge-only behavior, especially returned advanced-filter expansion and monthly metrics. Verify whole composed tree, not only original commits.
- Tenant-wide settings require full organization authorization, guards, locking, impact-confirmation and undo. Validate with two actors, stale writes and isolated fixtures.
- Actual native app boot can be expensive or blocked by dependencies. Never substitute a mock app, proxy, copied pass or stale build. Report concrete blockers honestly.
- Existing human QA flags remain. Automated evidence does not grant human approval or waive compatibility/financial gates.
- Pending hosted CI is disclosed immediately; failing checks remain findings. No base merge or force-push.

## Progress

PR: #12997

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Complete source integration

- [x] 1.1 Publish this plan as the first commit and open an early draft replacement.
- [x] 1.2 Inventory all source commits, source merge resolutions and current-main overlaps; reconcile the complete feature without regressing current behavior.
- [x] 1.3 Add meaningful regression coverage and scoped compatibility/env-template checks.

### Phase 2: Native validation and managed environment

- [x] 2.1 Prove actual resolver/app/source/output/module roots before installs/builds; use lifecycle-disabled private dependency state.
- [x] 2.2 Run relevant unit tests and scoped package checks; serialize required generation/builds with the cockpit heavy guard.
- [ ] 2.3 Prepare a managed native disposable PostgreSQL/Redis environment through the installed environment skill and descriptor; verify fixture isolation and head.

### Phase 3: Three review and QA rounds

- [ ] 3.1 Complete substantive om-auto-review-pr --autofix round 1 and actual managed API/headless UI QA round 1 with screenshots.
- [ ] 3.2 Complete substantive om-auto-review-pr --autofix round 2 and actual managed API/headless UI QA round 2 with screenshots.
- [ ] 3.3 Complete substantive om-auto-review-pr --autofix round 3 and actual managed API/headless UI QA round 3 with screenshots.

### Phase 4: Verified publication and handback

- [ ] 4.1 Publish head-bound evidence and honest CI state; preserve human QA flags without supplying human/native selfapproval.
- [ ] 4.2 Mark the replacement ready and close #9815 only after the requested verification gates hold; retain source branch.
- [ ] 4.3 Stop owned resources, release exact owned claims last, publish final parent artifacts and report.

## Review1 remediation evidence

Complete source ancestry retained by merge fed1439858; independently verified all 53 source commit object hashes and ancestry, including 29 merges. The provenance artifact ledger maps all115 original paths and38 main overlaps.

Regression-first fixes: first-save editor now sends the not-yet-saved token, with two-actor command coverage; configuration-service construction failures propagate through tryResolve; dashboard terminal comparisons use a parameterized normalized predicate in existing trusted interceptor metadata, retaining exact arbitrary-status comparisons and the public200-member input cap. Single and batch boundary tests cover a valid200-value mixed set. No source behavior assertions were removed; six minimal DI fixtures now explicitly model an absent optional config service.

Validation:45 scoped suites/705 tests pass; Core package typecheck passes; initial native builds133tasks twice, generation and template parity pass. HeadlessChromium149 launch probe passed. Managed appQA has not yet run: the native cold boot launcher needed a local Corepack repair and was stopped before source edits. No human/native approval or QA waiver is supplied.

## Hosted CI remediation

Current-head hosted CI exposed 11 additional customer fixture suites that model optional DI peers incompletely. Reproduced 133 failures before repair; explicit absent-service fixtures and distinct-status SQL results now pass 199 tests across the affected 12 suites (11 suites plus vocabulary transaction coverage; aggregate cache final rerun20/20). Preserve the aggregate 20k/keyset guard: the only SQL before its 422 is the status-spelling lookup, never aggregation. Core package types pass.

The runtime settings command now inherits the already registered scoped configuration service in its child transaction scope rather than importing a foreign module factory. Transaction, two-actor and rollback tests continue to pass. Native integration declares its audit-log/dashboard dependencies; module coupling reports zero new/stale/preset-breaking pairs. A newer deal-type integration expects the spec's canonical `win` while preserving `closureOutcome: won`; no persisted data rewrite. Hosted integration also reports unrelated hierarchy/picker and generated-loader failures, which remain disclosed pending rechecks. Native cold readiness failed before any live QA, and no QA pass is inferred from unit checks.

Independent source advisor7759f66c found scalar-array normalization could bypass the dashboard set bound. Added eight failing-before/passing-after eq/neq regressions across interceptor/single/batch transport; scalar values now require strings, set values require at most200 strings. Unsupported scalar shapes retain the existing transport semantics and never become trusted SQL. All47 focused tests and Core types pass. No shared public contract narrowed.

Hosted native vocabulary integration ran10 tests successfully, including UI save/filter/reset, but failed the added monthly-rate assertion: the established series contract is a fraction (0.5), while headline win rate is percent(50). Corrected only the expectation to headline/100; runtime behavior remains unchanged. This hosted evidence does not substitute for the three requested managed local QA rounds.
