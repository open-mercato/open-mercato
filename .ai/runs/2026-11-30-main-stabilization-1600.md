# Main CI stabilization — 2026-11-30 afternoon

## Goal

Fix demonstrated main CI root causes on one stabilization branch, verify the complete PR suite, and apply `automerge` only after independent review approves and all current-head workflows pass.

## Scope

Base: `origin/main` at `4f223f15407a62a7e7090817e9886faa00916697`. Branch: `stabilize/main-2026-11-30-1600`. The unsuffixed branch already shipped as PR #11238; the morning PR #11253 is actively owned, so this occurrence uses a new suffix and tracking plan. Existing `ci-full` and same-repository stabilization-draft routing already select 15 shards and full unit/type checks.

Non-goals: merging into main, changing QA or release policy, waiving checks, rewriting history, modifying another active stabilization PR, or adding unrelated features.

Source doc: .ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md

## Implementation Plan

### Phase 1: Establish evidence

1.1 Open a watchable draft PR and independently investigate recent main CI failures.

### Phase 2: Repair and validate

2.1 Repair demonstrated root causes with regression coverage and run targeted checks.

2.2 Run the configured validation gate and complete the current-head 15-shard PR CI suite, fixing failures until green.

### Phase 3: Review and finalize

3.1 Dispatch one final independent review task against the finished branch and resolve actionable findings.

3.2 Publish evidence, release the claim, mark ready, and add `automerge` only after all current-head workflows pass.

## Risks

- Main moves while CI runs; evidence must identify the tested SHA.
- Latest completed main CI 46444189996 failed module coupling: `R1:ecommerce:customer_accounts`, `R1:maintenance:customer_accounts`, and `R4:messages:attachments`. Reproduce against this base before editing.
- Local dependencies are initially absent; runner selection is local because no compose app is running. Provision dependencies as needed; disclose infrastructure blockers rather than weakening checks.
- At most two child tasks: one read-only CI investigation, one final independent review. Coupled implementation and validation stay with the parent.

## Progress

PR: #11302

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Establish evidence

- [x] 1.1 Open a watchable draft PR and independently investigate recent main CI failures. — 6dd587f05f

### Phase 2: Repair and validate

- [x] 2.1 Repair demonstrated root causes with regression coverage and run targeted checks. — 424ca989c3
- [ ] 2.2 Run the configured validation gate and complete the current-head 15-shard PR CI suite, fixing failures until green.

### Phase 3: Review and finalize

- [ ] 3.1 Dispatch one final independent review task against the finished branch and resolve actionable findings.
- [ ] 3.2 Publish evidence, release the claim, mark ready, and add `automerge` only after all current-head workflows pass.

## Verification notes

- 2026-11-30: draft PR #11302 opened with an atomic bot claim, `ci-full`, and full-suite stabilization routing. Independent investigation child `d2ed556b` is read-only.
- Local install completed with warnings; package bootstrap build passed all 48 tasks. Set `TMPDIR=/tmp` for local commands because the cockpit temporary path exceeds the Unix socket limit used by tsx.
- Coupling repair: zero new blocking pairs, zero stale baseline pairs, zero preset-breaking pairs without baseline changes. Focused tests: shared secret comparison 11, storefront/legacy import 29, maintenance gates/runtime 18, all passed.
- Existing CI routing tests exposed maintenance missing from the enterprise area. The initial repair added the mapping; integrating upstream #11293 later supplied that same mapping, so the final diff retains only the explicit selection regression test.

- CI scope/routing regression checks passed: 227 tests, zero failures or skips. The full configured build/generate/build/i18n/type/unit/app gate is running with enterprise flags matching CI.

- First full PR CI 46458981961 passed all 15 integration shards but failed timezone and unit jobs. The initial hard ecommerce dependency contradicted its optional-peer tests; main PR #11293 (approved by patzick) already provides the guarded optional integration and complete request-gate mock. Integrated main e793636925 with conflict resolution preserving those upstream fixes; the incorrect hard-dependency assertion is removed.
- First local configured gate: build/generate/build, translation sync/usage, and typecheck passed; unit tests failed the generator optional-dependency fixture. App build was not run after that failure. A full rerun is required after integrating main.
- Investigation child d2ed556b completed read-only: trace shows schedule reopen at 745715ms before refreshed data arrives around 745925ms. The test now awaits the fixture row's updated time before reopening; save/persistence and selected-slot assertions remain intact. The analogous recurrence test creates a new title and already waits for that new row, so no speculative change there.
- Main run 46477122640 demonstrated an entities API type mismatch (optional restriction passed to a required parsed field) and a cleanup-command console guard failure. Normalize the helper argument while retaining the explicit-field flag; preserve CLI output through stdout. Regression coverage verifies true/false/omitted restriction and output behavior.
- Fresh coupling scan found AI page-context specs missing ai_assistant metadata and a notification cleanup fixture using an unrelated example-module link. Declare the genuine AI dependency and use a notification-owned synthetic link for the cleanup test. Coupling now reports zero new/stale/preset-breaking pairs, with no baseline changes. Focused follow-up: 38 tests passed; lesson catalog check passed after correcting the upstream catalog count.

- Second ordered local gate passed steps 1–6, then surfaced stale unit tests: the numeric field and global error both render the same text; enabled module registry now overrides ORM metadata in message checks; NBP exchange-rate updates deliberately capture snapshots under execute's row lock, with no prepare hook. Fixed assertions and fixtures to use the current contracts, preserving malformed-ID rejection, schema-specific ID restrictions, scoped locked reads, disabled-peer behavior and numeric save blocking. Focused rerun: 97 tests passed (15 UI, 82 core). Full gate will rerun.

- Third local gate exposed standalone CI-script drift and a missing local system prerequisite. The standalone setup-ci template audit script lacked the canonical script's report-severity handling; synchronized the vendored copy, preserving audit failure thresholds and allowlists. Setup/audit checks passed (31 tests). Installed Info-ZIP unzip into an isolated temporary directory outside the repository; session-bundle checks passed (25 tests). No production dependency or gate change. Rerunning the complete ordered gate with that local binary on PATH.
- Maintainer patzick approved head d38b75acf4 and marked the PR ready at 18:21:34, triggering full run 46483419888 and cancelling the earlier same-head run. Preserve that human-ready state while final verification remains pending. The independent final review task is still reserved.
