# Execution plan — send the lot ID when reserving from a selected lot (adopted from PR #10635)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-15 because PR #10635 carried no execution plan.
**PR:** #10635 · **Branch:** `fix/10091-wms-reserve-lot-id` · **Base:** `main`
**Author:** @pgaluszk — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal

Picking a lot in WMS → Inventory → Reserve submits that lot's UUID, so the reservation is created against the selected lot (#10091), on top of the current `main`.

## Scope

- `packages/core/src/modules/wms/components/backend/ReserveInventoryDialog.tsx` and its unit tests.
- `TC-WMS-10091-reserve-dialog-lot.spec.ts`.
- Merging `main` into the branch and adapting this PR's tests to it.

## Non-goals

- No change to the optional-lot behavior #10866 introduced for #10090.
- No change to the reserve API, other WMS dialogs, or the untranslated "Validation failed" toast.

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| The dialog must send the lot ID | Issue #10091, PR body | high |
| The fix is still needed on `main` | `ReserveInventoryDialog.tsx` on `main` still calls `loadLotNumberOptions` | high |
| The text conflict is additive | Both sides add a `describe` and an import at the same spot in `inventoryMutationLoaders.test.ts` | high |
| This PR's tests need adapting | #10866 replaced the `Select lot…` placeholder with `Any lot (system selects)…` | high |

## Assumptions

- The author asked for the conflict to be resolved, so the plan continues without a separate confirmation.
- `main` is merged, not rebased, so the reviewed and QA-tested commit stays reachable.

## Risks

- The UI QA evidence of 2026-12-05 covers `963e5a80c6`, before the merge.
- Typing a lot number and leaving the field without picking the suggestion clears it, and the system then picks the lot (verified in a browser). Left as a follow-up.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Load lot suggestions by ID in the Reserve dialog, with unit and integration coverage — 963e5a80c6

### Phase 2: Bring the branch up to date with `main`

- [x] 2.1 Merge `main` and resolve the conflict in `inventoryMutationLoaders.test.ts` — b692b6f116
- [x] 2.2 Adapt this PR's tests to the optional-lot dialog from #10866 — 9d760d4fec

### Phase 3: Verify

Gate results by commit are in the PR description: most commands ran on `4d0068d0c0`, `typecheck` and `build:app` on `b7f94fe164`, `i18n:check-values` on `11089ee576`.

- [x] Post-review fix: drop the unused lot-tracking setup from the lot selection test — b7f94fe164
- [x] 3.1 Run the full validation gate — 11089ee576
- [x] 3.2 Run `TC-WMS-10091` and `TC-WMS-10090` in an ephemeral environment — b7f94fe164
