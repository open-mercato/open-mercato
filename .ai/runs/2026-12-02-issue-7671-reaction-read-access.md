# Execution plan — Require canonical message read access for reactions and fix Kapsik89 QA findings (adopted from PR #9894)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-12-02 because PR #9894 carried no execution plan.
**PR:** #9894 · **Branch:** `fix/issue-7671-reaction-read-access` · **Base:** `main`
**Author:** @open-mercato-maintenance[bot] — this plan interprets PR #9894, reviews by @pkarw and @haxiorz, QA report by @Kapsik89, and operator instructions from @pkarw.

## 🎯 Goal
Ensure reaction mutations (`POST`/`DELETE`), reaction enrichment (`_reactions`), and the reaction bar widget enforce the canonical Messages read-access rule consistently, resolve all issues raised in @Kapsik89's QA pass (#7671 Row 7, #10388, #10389 via `main` merge, #10390), fix the `create-mercato-app` CI budget failures, and verify cleanly through automated review and iterative browser QA.

## Scope
- `packages/core/src/modules/communication_channels/commands/toggle-outbound-reaction.ts` and unit/integration tests
- `packages/core/src/modules/communication_channels/data/enrichers.ts` (`messageReactionsEnricher`) and unit tests
- `packages/core/src/modules/communication_channels/widgets/injection/reaction-bar/widget.client.tsx` and unit tests
- `packages/core/src/modules/communication_channels/__integration__/TC-CHANNEL-REACTION-READ-001.spec.ts`
- `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, `.ai/specs/implemented/SPEC-045d-communication-notification-hubs.md`
- PR #9894 description (including DB statement counts for changed write routes)

## Non-goals
- Do not modify `GET /api/messages/[id]` non-UUID handling (already fixed on `main` via `messageRouteIdSchema`).
- Do not widen `messageChannelEnricher` (`_channel*`) beyond what is tested/required unless needed by the reaction bar (reaction bar only consumes `_reactions`).
- Do not bypass the human maintainer acknowledgment required for the `BACKWARD_COMPATIBILITY.md` emergency security waiver.

## Evidence
| Conclusion | Drawn from | Confidence |
|---|---|---|
| Non-participant reaction POST/DELETE returns 409 instead of masked 404 when channel is disconnected or thread mapping is gone (Row 7) | @Kapsik89 QA comment #7085297376, @pkarw review, @haxiorz security review #7001638732 | high |
| Non-participant reader allowed to react gets `_reactions: []` and no reaction bar (Row 12 / #10388) | @Kapsik89 QA comment & issue #10388 | high |
| Concurrent identical reaction POSTs returning 409 (Row 13 / #10389) | Issue #10389 closed via PR #10717 on `main`; preserved via merge `a92a1e38aa` | high |
| Reaction bar buttons lack `aria-pressed` and container lacks `role="group"` (Row 14 / #10390) | @Kapsik89 QA comment & issue #10390 | high |
| CI `create-mercato-app#test` failed on `OMH-007`/`OMH-057`/`OMH-064` byte budget & `source-link-inventory` | GitHub Actions run #44468146617 & @pkarw CI comment #7001652050 | high |
| PR description should include DB statement count for changed write routes | @pkarw review #5970028931 | high |

## Assumptions
- Mode is `auto` per explicit operator request by `@pkarw` to force-claim, fix all `@Kapsik89` issues, push to the branch, and run up to 6 rounds of `om-auto-qa-pr` with autofix.
- Fixes for #10388 and #10390 ship in PR #9894 alongside #7671 Row 7 because the operator explicitly asked to implement all fixes to issues raised by Kapsik89 on this branch.
- `BACKWARD_COMPATIBILITY.md` retains "Named waiver pending" until a human maintainer explicitly signs it off on the PR.

## Risks
- Touching `enrichers.ts` affects `GET /api/messages` and `GET /api/messages/[id]`; the public channel-thread widening MUST enforce exact parity with `resolveMessageReadAccess` (`messages.view` + `visibility='public'` + `external_conversation` + every mapped channel live and accessible) and stay batched (no N+1).
- `BACKWARD_COMPATIBILITY.md` size is checked by `packages/create-app` harness budget tests.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Initial reaction read-access guard, localized 409 messages, i18n keys, and regression tests — 075d26248d
- [x] 1.2 Merge `origin/main` (incorporating #10389 idempotent adds, #10612 multi-channel access, and concise `BACKWARD_COMPATIBILITY.md` entry) — a92a1e38aa

### Phase 2: Canonical message-read access for reaction mutations (Row 7 / #7671)

- [x] 2.1 Use canonical `hasChannelThreadReadAccess` before reaction availability checks and support NULL-org shared channels in `toggle-outbound-reaction.ts` — cd732fbc52
- [x] 2.2 Add unit and integration regression tests for denied channel-thread fallback on both POST and DELETE — cd732fbc52

### Phase 3: Remaining Kapsik89 QA findings (#10388, #10390) and CI budget

- [x] 3.1 Enrich `_reactions` for authorized non-participant public channel readers in `enrichers.ts` with unit and integration tests (#10388) — 9afe8bc7e2
- [x] 3.2 Add `role="group"` and `aria-pressed` to `ReactionBarWidget` with unit tests (#10390) — fe810af81a
- [x] 3.3 Verify `packages/create-app` budget and `source-link-inventory` tests pass — a92a1e38aa

### Phase 4: Validation, review, and iterative browser QA

- [x] 4.1 Run full `validation.commands` gate and record DB statement counts in PR description — fe810af81a
- [x] 4.2 Run `om-auto-review-pr` with autofix and resolve any findings — fe810af81a
- [x] 4.3 Run iterative `om-auto-qa-pr` (up to 6 rounds with autofix) until green and finalize PR — a264d1cc4f
- [x] Post-QA Round 1 fix: restore all `channel_thread_mappings` columns in `TC-CHANNEL-REACTION-READ-001` — dd997eba03
- [x] Post-QA Round 1 fix: clear replaced reaction pressed state in `ReactionBarWidget` — a264d1cc4f
