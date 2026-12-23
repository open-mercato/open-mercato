# Execution plan — submit CrudForm from the keyboard while custom fields load (adopted from PR #14053)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-23 because PR #14053 carried no execution plan.
**PR:** #14053 · **Branch:** `fix/crudform-shortcut-custom-fields-loading` · **Base:** `main`
**Author:** @pgaluszk — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal

Ctrl/Cmd+Enter submits a `CrudForm` whenever its Save button can, also while custom field definitions load (#14052), on top of the current `main`.

## Scope

- `packages/ui/src/backend/CrudForm.tsx` and `CrudForm.submitShortcutLoading.test.tsx`.
- Merging `main` into the branch and re-running the validation gate.

## Non-goals

- No change to `TC-SALES-8560`, which `main` made wait for the form to finish loading (#14020).
- No fixes for failures that also occur on `main`.

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| The shortcut must match Save | Issue #14052, PR body | high |
| The fix is still needed on `main` | `CrudForm.tsx` at `5dd0b41a9d` still checks `isLoadingCustomFields` in all three keyboard guards | high |
| Only the red gate blocked the last review | Review of `2e329ba4c0`: two test files that also failed on `main` | high |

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
- [ ] 3.2 Review the updated head
