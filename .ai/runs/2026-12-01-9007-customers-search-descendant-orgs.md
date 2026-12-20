# Execution plan — customer list search covers descendant organizations (adopted from PR #9629)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-01 because PR #9629 carried no execution plan.
**PR:** #9629 · **Branch:** `fix/9007-customers-search-descendant-orgs` · **Base:** `main`
**Author:** @pgaluszk — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal
With a parent organization selected, `?search=` on customers deals, companies and people (and `deals/aggregate`, `deals/map`) matches the same parent and child organizations the unfiltered list shows, and the PR's own tests pass on current `main`.

## Scope
- `packages/core/src/modules/customers/api/utils.ts` (landed)
- `packages/core/src/modules/customers/api/__tests__/utils.test.ts` (landed)
- `packages/core/src/modules/customers/__integration__/TC-CRM-9007-search-descendant-organizations.spec.ts`

## Non-goals
- No production code change: the 422 for a rejected organization selection comes from #10219 and is the intended behavior.
- No change to `deals/map` coverage (noted as untested live by the reviewer, not requested).

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| Goal is the descendant-organization search fix | PR body, issue #9007 | high |
| Earlier review findings are fixed | kmrosiek re-review 2026-12-01 11:40 | high |
| Remaining work: the child-only user selecting the parent org now gets 422 `organization_selection_invalid`; assert it instead of a 200 list | kmrosiek CHANGES_REQUESTED review 2026-12-01 13:09; CI `ephemeral-integration (2/3)` on `7b5d27d734` | high |

## Assumptions
- The 422 rejection still proves the parent record does not leak, so asserting the 422 and its code keeps the test's intent.

## Risks
- Low: test-only change.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Resolve search organization ids from the list scope and address the first review — f05d0459b8
- [x] 1.2 Merge current main into the branch (by kmrosiek) — 7b5d27d734

### Phase 2: Align TC-CRM-9007 with rejected organization selections (#10219)

- [x] 2.1 Assert 422 organization_selection_invalid for a child-only user selecting the parent organization — 1acb7e21ec
- [x] 2.2 Run TC-CRM-9007 against an ephemeral environment — 1acb7e21ec (2 passed)
