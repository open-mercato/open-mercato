# Execution plan — make the TC-ENTITIES-11871 cleanup best-effort (adopted from PR #13700)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-21 because PR #13700 carried no execution plan.
**PR:** #13700 · **Branch:** `fix/11871-multi-text-filter-free-values` · **Base:** `main`
**Author:** @pgaluszk — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal
Address the review nit on PR #13700: the `finally` cleanup in `TC-ENTITIES-11871-multi-text-filter-free-values.spec.ts` runs its deletes one after another, so one failed call skips the rest.

## Scope
The integration spec's `finally` block only. Each delete becomes independent and uses the existing helpers `deleteRecordIfExists` and `deleteCustomEntityIfExists` from `helpers/entitiesApi.ts`.

## Non-goals
- No change to the fix in `packages/ui/src/backend/utils/customFieldFilters.ts` or to the unit tests.
- No change to the shared helpers.
- No "matching row stays visible" assertion; it is a follow-up after #10638 merges.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| The remaining work is the cleanup nit | `om-auto-review-pr` comment on #13700 (approve, one nit) | high |
| The fix and tests are complete | PR body, approve verdict, full gate on 43592d4681 | high |

## Assumptions
- Field definitions have no delete helper, so their two deletes run as independent settled requests in the same `finally`.

## Risks
Test-only change; the spec must still pass against an ephemeral environment.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Accept typed values in multi-text custom field filters, with unit and integration tests — 43592d4681

### Phase 2: Review follow-up

- [x] 2.1 Make the TC-ENTITIES-11871 cleanup best-effort — 76e9cbcbf2
