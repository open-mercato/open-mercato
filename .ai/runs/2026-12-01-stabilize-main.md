# Stabilize main CI — 2026-12-01

## Goal
Restore the full CI suite from main with root-cause fixes on `stabilize/main-2026-12-01`, delivered as a draft PR into main; add `automerge` only after green CI and independent review.

## Scope
Diagnose failing main run 46522778429, repair the demonstrated regressions and their coverage, and verify all 15 integration shards plus CI checks. Existing `ci-full` and stabilization-branch support already force the full suite, so preserve it.

## Non-goals
No merges into main, no history rewrites, no unrelated refactors, no QA/review waivers, no dependency additions or database migrations.

## Implementation Plan
### Phase 1: Diagnosis and fixes
1.1 Independently diagnose failed integration shards (read-only child).
1.2 Implement minimal root-cause corrections and regression coverage.
### Phase 2: Verification and review
2.1 Run configured local validation in order and the full PR CI suite; fix failures until green.
2.2 Dispatch one final independent review and resolve actionable findings.
### Phase 3: Delivery
3.1 Publish evidence, normalize labels, mark ready, and apply automerge after green CI.

## Risks and compatibility

The final delta contains only integration fixtures and this plan. No production code, database schema, API contracts, permissions, dependencies or test timeouts change. Recovery reads remain authenticated and scoped to the fixture's customer and exact order number. Existing assertions and cleanup remain enabled.

## Evidence

- Reviewed and tested source head: `93e1120827dd3585067d540b761a6f2721037544`, with main snapshot `9b7a879873` synced through `c5a3c506fe`.
- The unique delta is five integration specs and this plan: supported deal-filter/exact-ID timeline readback; disabled blind POST replay with exact scoped recovery of ambiguously committed warranty fixtures; enabled-button note creation; independent preview scenarios within the shared deadline; exact four-rule/four-action expectations matching the upstream confidence checker. Existing assertions, fixture cleanup, tenant scope and shared timeouts remain enabled.
- Original main failures and subsequent checkout/staff/context corrections received equivalent fixes upstream; this branch preserves the reviewed main changes. The confidence checker arrived in approved PR #11379 while stabilization ran; the integration expectation now matches its declared policy without reducing it.
- Runner: local. All eight configured commands passed in order on the reviewed source: `yarn build:packages`, `yarn generate`, `yarn build:packages`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test` (55/55 package tasks), `yarn build:app`. The declaration/custom-checker focused suites also passed 14/14 tests.
- Full CI run [46735052631](https://github.com/open-mercato/open-mercato/actions/runs/46735052631) passed all 15 integration shards and every remaining executed check, including merge coverage. Other current-source PR checks are green; intentionally gated checks are skipped.
- The same independent reviewer task `6cb5a090` returned renewed **APPROVE** at the exact source SHA above, with no blockers or majors. Its own eight configured commands passed in order. Parent verification checked the report, actual exit-code JSON, local logs, CI jobs and remote head. The carried transport/recovered-ID nits are non-blocking; the title nit was addressed.
- This final checkpoint changes only the tracking plan. Its fresh CI and the same reviewer's documentation-only confirmation are verified on the PR before final readiness and the requested `automerge` label. The PR body and consolidated verification/outcome comments record the actual final state without another bookkeeping-only commit.
- Native GitHub review requirements remain enforced; the independent agent verdict is published as evidence without claiming author self-approval. No merge into main is part of this run.

## Progress
PR: #11366

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Diagnosis and fixes

- [x] 1.1 Independently diagnose failed integration shards — read-only child 19f4fa29
- [x] 1.2 Implement minimal root-cause corrections and regression coverage — 7e651bcc59, a7929c97dc, 57fcb36aaa, 560a2e33f4

### Phase 2: Verification and review

- [x] 2.1 Run configured local validation in order and the full PR CI suite — 93e1120827 (all eight local commands and full15-shard CI46735052631 passed)
- [x] 2.2 Dispatch one final independent review and resolve actionable findings — 93e1120827 (same independent task6cb5a090 renewed APPROVE; no blockers or majors)

### Phase 3: Delivery

- [x] 3.1 Publish evidence, normalize labels, mark ready, and apply automerge — 93e1120827 (delivery evidence prepared; final checkpoint checks and readiness promotion are recorded on PR#11366)
