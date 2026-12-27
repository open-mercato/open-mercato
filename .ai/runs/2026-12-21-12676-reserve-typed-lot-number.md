# Execution plan — reserve the lot whose number is typed in the Reserve dialog (adopted from PR #13705)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-21 because PR #13705 carried no execution plan.
**PR:** #13705 · **Branch:** `fix/12676-reserve-typed-lot-number` · **Base:** `main`
**Author:** @pgaluszk — this plan interprets their intent; correct it by editing this file or commenting on the PR.

## 🎯 Goal
Finish PR #13705 (fixes #12676) by bounding the typed-lot lookup that the `om-auto-review-pr` pass flagged, without reporting a real lot as missing.

## Scope
`lookupLotIdByNumber` in `packages/core/src/modules/wms/components/backend/inventoryMutationLoaders.ts`, how `ReserveInventoryDialog.tsx` handles its outcomes, and their unit tests.

## Non-goals
- An exact `lotNumber` filter on `/api/wms/lots`. That would be an API addition, which is a follow-up if needed.
- Changes to `findLotIdByNumber`, which the Adjust and Receive dialogs use.
- Any other change to the Reserve dialog behavior shipped in `e71cbe01da`.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| The only remaining work is a page cap on `lookupLotIdByNumber` | `om-auto-review-pr` review (nit, `inventoryMutationLoaders.ts:239`): https://github.com/open-mercato/open-mercato/pull/13705#pullrequestreview-6447088381 | high |
| The issue's acceptance criteria are already met | #12676 "Done when", PR body validation, TC-WMS-12676 | high |

## Assumptions
- A cap of 5 pages of 100 lots is enough for a realistic substring search of one variant's lots. If the cap is reached with no exact match, the dialog cannot prove the lot is missing. It reports the generic "Failed to reserve inventory." error, not "No lot with this number exists", so a real lot is never called missing.

## Risks
- If a variant has more than 500 lots containing the typed text and none matches exactly in those pages, the user sees the generic error and has to pick the lot from the suggestions.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Resolve a typed lot number to its lot ID in the Reserve dialog, with unit and integration tests — e71cbe01da

### Phase 2: Address the review nit

- [x] 2.1 Cap the pages read by lookupLotIdByNumber and surface an inconclusive lookup as a reservation failure — 413dfb0abf
