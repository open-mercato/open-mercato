# Execution plan — Merge latest main and resolve conflicts on PR #10996 (adopted from PR #10996)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-02 because PR #10996 carried no execution plan.
**PR:** #10996 · **Branch:** `cez/5a709a12` · **Base:** `main`
**Author:** @open-mercato-maintenance[bot] — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal

Merge the latest `origin/main` into `cez/5a709a12`, cleanly resolve merge conflicts without losing either PR #10996's hardening for #6812 or recent `main` changes, verify the full validation gate, and complete the automated review pass so PR #10996 is mergeable again.

## Scope

- Merging `origin/main` (`afe3c007fa`) into `cez/5a709a12`
- Resolving content conflicts in `apps/mercato/src/__tests__/api-authorization.test.ts` and `packages/core/package.json`
- Verifying auto-merged changes and create-app template parity in `apps/mercato/src/app/api/[...slug]/route.ts` and `packages/create-app/template/src/app/api/[...slug]/route.ts`
- Running the repository's configured validation gate and `om-auto-review-pr --autofix`

## Non-goals

- Redesigning or altering already-landed customer_groups / availability logic unless required to resolve a merge conflict or a genuine regression from merging `main`
- Rewriting branch history or force-pushing
- Performing human QA or applying `qa-approved` (the existing `needs-human-qa` gate remains owned by a human QA reviewer)
- Modifying unrelated modules or diagnosing infrastructure-only runner OOMs outside this branch

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| Explicit user goal is to solve conflicts and merge most recent `main` into PR #10996 | User request (`solve conflict merge most recent main in`) | high |
| PR #10996 already implements #6812 and prior review fixes (`adfe376`, `661937e`) | PR #10996 commits, body, issue #6812, merge-buddy status comment `7230943298` | high |
| PR head is `CONFLICTING`/`DIRTY` against `origin/main` in `apps/mercato/src/__tests__/api-authorization.test.ts` and `packages/core/package.json`, with auto-merges in `apps/mercato/src/app/api/[...slug]/route.ts` and `packages/create-app/template/src/app/api/[...slug]/route.ts` | `gh pr view 10996` and `git merge-tree --write-tree origin/cez/5a709a12 origin/main` | high |
| Prior CI `test` failure on `661937e` was Blacksmith runner OOM / silent exit129 in `channel-discord` typecheck (tracked under #8902), while all other checks passed | `gh pr checks 10996`, Blacksmith comment `7240337579`, merge-buddy status comment `7230943298` | high |

## Assumptions

- Autonomous adoption (`auto`) is appropriate because the operator explicitly instructed this run to resolve the conflict and merge `main` into PR #10996; amend this file or comment on the PR to adjust scope.
- Both conflicting files should preserve all additions from `origin/main` alongside PR #10996's additions (`customer_groups` in `packages/core/package.json` `test:pg-integration`, and the 503 organization-scope-unavailable test in `apps/mercato/src/__tests__/api-authorization.test.ts`).

## Risks

- `apps/mercato/src/app/api/[...slug]/route.ts` and `packages/create-app/template/src/app/api/[...slug]/route.ts` both changed on `main` (tenant database execution context and `applyDatabaseUsageNoStoreHeaders`) and on this PR (`checkAuthorization` 503 handling); the merged control flow and template parity must be carefully verified.
- Full local validation may surface pre-existing or newly introduced test/typecheck issues from recent `main` commits; any regressions in PR-touched areas must be fixed before completing.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Harden customer group delete/membership scope locking, orphaned membership cleanup, availability rejected-selection 422 handling, telemetry, and tests (#6812) — 661937ef47

### Phase 2: Merge latest main and resolve conflicts

- [x] 2.1 Merge origin/main into cez/5a709a12 and resolve conflicts in apps/mercato/src/__tests__/api-authorization.test.ts and packages/core/package.json, verifying API dispatcher and create-app template parity — ff9a706a02
- [x] 2.2 Run full configured validation gate on the merged branch and fix any regressions — ff9a706a02
- [x] 2.3 Run authoritative om-auto-review-pr --autofix pass and address any actionable findings — 53da439e47
