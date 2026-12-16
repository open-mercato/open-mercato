# Execution plan — Fix QA & CI issues on DataTable batch (adopted from PR #10156)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-02 because PR #10156 carried no execution plan.
**PR:** #10156 · **Branch:** `fix/datatable-sort-filter-url-a11y` · **Base:** `main`
**Author:** @pkarw — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal
Resolve all open QA findings (`#11464` / `BUG-10156-4`, `#11465` / `BUG-10156-5`) and hosted CI failures (`test`, `core-timezone`, `ephemeral-integration (15/15)`) on PR #10156, and verify every fix through looped `om-auto-review-pr --autofix` and `om-auto-qa-pr` browser QA rounds until clean.

## Scope
- Merge latest `origin/main` into `fix/datatable-sort-filter-url-a11y` (picks up `#11508` fixing `documents.undo-stale-array-order.test.ts` and `#8961` 3-state DataTable sort cycle).
- `packages/ui/src/backend/__integration__/TC-UI-003-datatable-header-aria-sort.spec.ts` and `packages/ui/src/backend/__tests__/DataTable.ariaSort.test.tsx` (`#11464` / 3-state `aria-sort` cycle on plain and DnD tables).
- `packages/core/src/modules/wms/components/backend/{WmsAsnsListPage,WmsLotsListPage,WmsPutawayQueuePage}.tsx` plus WMS unit & integration regression tests (`#11465` keeping `<DataTable>` mounted across uncached filter/sort changes during search debounce).
- Any flake or code-review/QA defect discovered during the looped `om-auto-review-pr` + `om-auto-qa-pr` rounds (up to 6 rounds).

## Non-goals
- Reworking the 9 already-verified DataTable fixes beyond resolving QA/CI regressions or review findings.
- Applying `qa-approved` / `qa-self-verified` on a `risk-high` PR carrying `needs-human-qa` (human QA sign-off remains required after automated QA passes).
- Merging the PR or removing `automerge-prepare`.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| `TC-UI-003` fails CI (`ephemeral-integration 15/15`) on `/backend/roles` click 2 (`aria-sort` becomes `null` instead of `"ascending"`) | CI run `46914310937` job `143583700938` + `main` commit `7d5344c1e9` (#8961 3-state sort cycle) + issue #11464 (`BUG-10156-4`) | high |
| `test` & `core-timezone` fail only in `documents.undo-stale-array-order.test.ts`, already fixed on `main` | CI run `46914310937` jobs `143583699311`/`143583699233` + `origin/main` commit `6b31c57fc3` (#11508) | high |
| Uncached filter/sort within 1s debounce unmounts `<DataTable>` on WMS ASNs/Lots/Putaway and wipes typed search | @Kapsik89 QA comment `7328120828` + issue #11465 (`BUG-10156-5`) + `WmsAsnsListPage.tsx`/`WmsLotsListPage.tsx`/`WmsPutawayQueuePage.tsx` | high |
| User requested fixing all QA issues and running up to 6 looped rounds of `om-auto-qa-pr` + `om-auto-review-pr --autofix` | Direct user prompt (`--adopt auto` semantics) | high |

## Assumptions
- Fixing `#11465` (`placeholderData: keepPreviousData` on `WmsAsnsListPage`, `WmsLotsListPage`, `WmsPutawayQueuePage`) inside PR #10156 is desired because the user explicitly asked to fix all QA issues on PR #10156 and this PR already modifies `WmsAsnsListPage` and `WmsLotsListPage`. Easily revertible as a separate commit if preferred.
- The `DataTable.tsx` `aria-sort` contract from `main` (`#7432` omit `aria-sort` on unsorted headers + `#8961` 3-state sort cycle `unsorted -> ascending -> descending -> unsorted`) is authoritative.

## Risks
- Large PR surface (146 files, `risk-high`, `needs-human-qa`) — keep all new changes strictly scoped to the verified QA/CI issues and verify with full local validation + real browser QA.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Land 9-issue DataTable batch, WMS console isolation (#10396), ASN search/status preservation (#10467), team-members Clear filters fix, and initial aria-sort spec update — 8d8d04f15c

### Phase 2: Sync main and fix all QA & CI issues

- [x] 2.1 Merge latest origin/main cleanly to pick up #11508 (sales undo test fix) and #8961 (3-state DataTable sort cycle) — a2d3b4068e
- [x] 2.2 Fix #11464 and TC-UI-003 3-state aria-sort cycle assertions on plain and DnD tables plus unit coverage — 5a271deb9e
- [x] 2.3 Fix #11465 on WMS list pages with placeholderData: keepPreviousData plus unit and Playwright regression tests — df14d40938
- [x] 2.4 Audit TC-UI-002 and PR diff for residual flakes or review issues and apply targeted fixes — e9b5c9c344

### Phase 3: Validation gate and looped review + QA verification (up to 6 rounds)

- [x] 3.1 Run full validation.commands gate and targeted Playwright integration suite locally — 0c4114913c
- [x] 3.2 Run looped om-auto-review-pr --autofix and om-auto-qa-pr rounds (up to 6) until both pass cleanly with evidence — 0c4114913c

### Phase 4: Resolve `main` merge conflicts and fix remaining hosted CI failures

- [x] 4.1 Merge latest `origin/main` and resolve conflict in `packages/enterprise/src/modules/sso/backend/page.tsx` (picking up upstream fixes `#11544`, `#11539`, `#11449`) — 86f1cf5272
- [x] 4.2 Fix WMS query-key loading indicator (`isPlaceholderData && isFetching`) while keeping `<DataTable>` mounted (#11465), align `TC-WMS-033`, and update SSO optimistic-lock test navigation mock — ded6248933
- [x] 4.3 Run full `validation.commands` gate and script tests locally — 6de55d3165
- [x] 4.4 Run `om-auto-review-pr 10156 --autofix` and apply any review fixes — 6de55d3165
