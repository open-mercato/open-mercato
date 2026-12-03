# Execution plan — Fix failing CI on PR #11508 (adopted from PR #11508)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-02 because PR #11508 carried no execution plan.
**PR:** #11508 · **Branch:** `fix/issue-10241-record-locks-regressions` · **Base:** `main`
**Author:** @pkarw — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal
Make hosted CI green on PR #11508 by resolving the failing `ephemeral-integration (14/15)` check (`TC-AGENT-INT-005.spec.ts`) without regressing the CRM and Sales record-lock conflict recovery changes.

## Scope
- Merge latest `origin/main` into `fix/issue-10241-record-locks-regressions` so the branch includes `eb8562c357`, which already fixed `TC-AGENT-INT-005.spec.ts` to include the `confidence` integrity rule.
- Verify clean integration with recent `origin/main` changes in `LineItemDialog.tsx` (`cc9935680f`) and `LineItemDialog.serviceLine.test.tsx`.
- Run targeted Sales and `record_locks` tests, the full configured validation gate, and the automated review pass, then verify hosted CI.

## Non-goals
- Rewriting branch history or modifying already-verified record-lock / Sales conflict recovery behavior (`60cc16e270`).
- Modifying `agent_orchestrator` production code or tests directly in this PR.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| Goal is to fix failing CI on PR #11508 | User prompt (`--goal "fix failing ci"`) + PR #11508 check status | high |
| Only failing check is `ephemeral-integration (14/15)` on `TC-AGENT-INT-005.spec.ts:171` | CI run `46871349333` job `143429711851` logs & Blacksmith status comment | high |
| Failure is caused by stale `main` merge base (`62d7df8eb7`), already fixed on `origin/main` by `eb8562c357` | `git show eb8562c357` & run `46871349333` checkout log | high |
| PR #11508 does not touch `agent_orchestrator` | `gh pr diff 11508 --name-only` | high |
| Merge with `origin/main` is conflict-free, overlapping only `LineItemDialog.tsx` and `LineItemDialog.serviceLine.test.tsx` (`cc9935680f`) | `git merge-tree --write-tree origin/main HEAD` | high |

## Assumptions
- Autonomous adoption (`auto`) is appropriate because the user explicitly requested fixing failing CI on PR #11508 and merging `origin/main` is the minimal, non-history-rewriting fix. You can amend this file or reply on the PR to adjust scope.

## Risks
- Merging `origin/main` advances PR #11508 past QA-verified head `60cc16e270` and combines `cc9935680f` (`LineItemDialog.tsx`) with this PR's line-item conflict changes; mitigated by running Sales unit tests, full validation, and hosted CI.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Restore CRM and Sales conflict recovery, preserve line/shipment drafts, localize conflict UI, and address prior review findings — 60cc16e270

### Phase 2: Fix failing CI check (`ephemeral-integration (14/15)`)

- [x] 2.1 Merge latest origin/main into fix/issue-10241-record-locks-regressions to incorporate TC-AGENT-INT-005 fix (eb8562c357) — 38acb1c133
- [x] 2.2 Verify merged Sales & record_locks tests and run full validation gate — a9dd0c508a
- [x] Post-review fix: merge origin/main (#8670) resolving Sales retry conflicts in favor of PR #11508 — 089054717c
- [x] Post-review fix: add missing exact decimal fields in documents.undo-stale-array-order.test.ts fixture — a9dd0c508a
