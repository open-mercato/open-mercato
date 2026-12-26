# Execution plan — submit CrudForm from the keyboard while custom fields load (adopted from PR #14053)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-23 because PR #14053 carried no execution plan.
**PR:** #14053 · **Branch:** `fix/crudform-shortcut-custom-fields-loading` · **Base:** `main`
**Author:** @pgaluszk — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal

Ctrl/Cmd+Enter submits a `CrudForm` whenever its Save button can, also while custom field definitions load (#14052), on top of the current `main`.

## Scope

- `packages/ui/src/backend/CrudForm.tsx` and `CrudForm.submitShortcutLoading.test.tsx`.
- `TC-SALES-14052`, a browser test for the shortcut while definitions load.
- Merging `main` into the branch and re-running the validation gate.

## Non-goals

- No change to `TC-SALES-8560`, which `main` made wait for the form to finish loading (#14020).
- No fixes for failures that also occur on `main`.

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| The shortcut must match Save | Issue #14052, PR body | high |
| The fix is still needed on `main` | `CrudForm.tsx` at `5dd0b41a9d` still checks `isLoadingCustomFields` in all three keyboard guards | high |
| Only the red gate blocked the first review | Review of `2e329ba4c0`: two test files that also failed on `main` | high |
| A `risk-high` change needs an integration test, and the unit tests had two gaps | [Review of `f7c049a514`](https://github.com/open-mercato/open-mercato/pull/14053#pullrequestreview-6482418658) | high |

## Assumptions

- `main` is merged, not rebased, so the reviewed commit stays reachable.

## Risks

- `CrudForm` is shared by most backend forms.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Drop the custom field loading check from the keyboard submit guards, with regression tests — 2e329ba4c0

### Phase 2: Bring the branch up to date with `main`

- [x] 2.1 Merge `main` — 2907bb48ad

### Phase 3: Verify

- [x] 3.1 Run the full validation gate — 615af96bd6
- [x] 3.2 Review the updated head — f7c049a514

### Phase 4: Address the review of `f7c049a514`

- [x] 4.1 Cover Ctrl+Enter from a textarea and replace the fixed waits in the unit tests — adb24a8faf
- [x] 4.2 Add the browser test `TC-SALES-14052` — 04201d4101
- [x] 4.3 Run the full validation gate — 80a81b8c68
- [x] 4.4 Review the updated head — 6c70d041e3
- [x] 4.5 Fit the browser test in the default time limit and make its cleanup reliable — 4827994729
- [x] 4.6 Run the full validation gate again — 42921ec49b
- [x] 4.7 Review the pushed head — 323b694028

### Phase 5: Resolve the conflict with #14133

- [x] 5.1 Merge `main` at `4ef408867c`, keep its `formReadOnlyRef` check in `requestSubmit` — f9813f280b
- [x] 5.2 Run the full validation gate on the merged tree — f9813f280b
  - Root `yarn test` exits 1 in this worktree only: `TC-DOCS-GDPR-001` finds leftover folders of two packages removed in #14128. In a clean checkout of `f9813f280b`, all 43 docs tests pass.
- [x] 5.3 Review the merged head — e4ce807a16
