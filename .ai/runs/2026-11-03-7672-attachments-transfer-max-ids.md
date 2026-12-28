# Execution plan — cap `POST /api/attachments/transfer` at the shared `ATTACHMENT_TRANSFER_MAX_IDS` (adopted from PR #7692)

**Origin:** adopted — reconstructed by `om-auto-continue-pr` on 2026-11-03 because PR #7692 carried no execution plan.
**Original PR:** #7692 by @pgaluszk

**Current PR:** #12768 targeting `main`

## 🎯 Goal

Merge the 100-id cap on `POST /api/attachments/transfer` now that its prerequisite (batched built-in callers) is on `main`, with the limit read from the single shared constant.

## Scope

- `packages/core/src/modules/attachments/api/transfer/route.ts`, `api/openapi.ts`: use `ATTACHMENT_TRANSFER_MAX_IDS` instead of the literal `100`.
- `api/__tests__/transfer.route.test.ts`, `__integration__/TC-ATT-013.spec.ts`: derive the boundary from the constant.
- The spec, API docs, unreleased upgrade note, and security-exception record point clients to the batching helper from #8571.

## Non-goals

- The alternative deprecation path (bridge release) from the spec — only if the maintainer rejects the security exception.
- Any change to the catalog callers or `transferClient.ts` (owned by #8571).
- Follow-up #8574 (product create tab strip on mobile).

## Evidence

| Conclusion | Drawn from | Confidence |
|---|---|---|
| The cap waited for batched callers | Review by @haxiorz 2026-10-20 (major: "Batch the built-in media transfers before enforcing this cap"); spec § Implementation Plan step 1 | high |
| The prerequisite landed | #8571 merged to `main` 2026-11-03 (carries #7728); `attachments/lib/transferLimits.ts` exports `ATTACHMENT_TRANSFER_MAX_IDS = 100` | high |
| The literal must become the constant | Spec § Proposed Solution 1–2 and § Implementation Plan step 2 | high |
| Docs and tests must follow | Spec § Implementation Plan step 5 | high |
| The named core-team waiver is pending | Review by @haxiorz 2026-10-20 and the dated exception record | high |

## Assumptions

- `#8571` fully replaces `#7728` as the dependency; references to `#7728` in this PR's docs move to `#8571`.
- The primary path (Emergency Security Exception) stays; the waiver request is the maintainer's step.

## Risks

- Required CI and an independent approval must apply to the current head of #12768.
- A named core-team waiver is required before merging the change to the request contract.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Cap attachmentIds at 100 in the route and OpenAPI schemas with unit and integration coverage — 3d9ca0d5a
- [x] 1.2 Spec, compatibility entry and upgrade note for the exception; merges of `main` — df193d6a8

### Phase 2: Integrate the prerequisite from main

- [x] 2.1 Merge upstream main (carries #8571) — 6e70a6451

### Phase 3: Use the shared limit

- [x] 3.1 Read ATTACHMENT_TRANSFER_MAX_IDS in route.ts and openapi.ts — e585f61c9
- [x] 3.2 Derive test boundaries from ATTACHMENT_TRANSFER_MAX_IDS — 8b0b1b7a9

### Phase 4: Docs follow the landed prerequisite

- [x] 4.1 Point spec, upgrade note and API docs at #8571 — 77f620de7

### Phase 5: Verify

- [x] 5.1 Full validation gate — 862c31b9c
- [ ] 5.2 om-auto-review-pr --autofix pass

### Phase 6: Keep up with main

- [x] 6.1 Merge upstream main (2026-11-27) and keep #7672 within the harness context caps — 6f14b55d9, e2bc2ed64

### Phase 7: Carry forward in #12768

- [x] Resolve conflicts with current `main` and move the upgrade and security-exception records into their dedicated directories.
- [ ] Record the named core-team waiver on #12768.
