# Execution plan — reserved version zero, Phase 1

Source doc: .ai/specs/2026-12-05-optimistic-lock-not-yet-saved-version.md
Spec PR: #11784
Issue: #11705

## Goal

Ship Phase 1 of the spec: the shared "reserved version zero" contract, the first opted-in page (feature_toggles overrides), and its documentation, so a stale first save of a feature toggle override answers 409 instead of silently overwriting another admin's first save.

## Scope

- Shared: `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION`, `isNotYetSavedVersion`, `optimisticLockConflictFromUniqueViolation`, the `enforceRecordGoneIsConflict` token branch, `buildUpsertOptimisticLockHeader`.
- Deprecated aliases: `TERMS_NOT_YET_CREATED_LOCK_TOKEN`, `GLOBAL_SEARCH_NOT_YET_SAVED_VERSION` (with `earliest-removal=0.13.0`, compatible with #11686), in-repo consumers switched, `UPGRADE_NOTES.md`.
- feature_toggles overrides: the command checks the token against its own lookup before update/insert/delete; reserved-token insert collisions map to the standard 409; the PUT response carries `updatedAt` so the card sends the real version after its first save (condition h).
- Docs section + review-checklist rule (and the create-app mirror).

## Non-goals

- Phases 2 and 3 (every other site): separate PRs per the spec.
- #11785's local constant (that PR is still open; it switches in its own follow-up).
- Changing `buildOptimisticLockHeader(null)` or the header-less behaviour of the override endpoint.
- "Real version against a missing row" (spec Q2).

## Implementation Plan

### Phase 1: Shared contract

- 1.1 Constant + predicate in `optimistic-lock-headers.ts`, with tests.
- 1.2 `optimisticLockConflictFromUniqueViolation` + `enforceRecordGoneIsConflict` token branch, with tests.
- 1.3 `buildUpsertOptimisticLockHeader` in the UI helpers, with tests.
- 1.4 Deprecated aliases, consumers switched, `UPGRADE_NOTES.md`.

### Phase 2: feature_toggles opt-in

- 2.1 Command-level check, token removal no-op, collision → 409, `updatedAt` in the PUT response; server tests including the paused-route interleavings.
- 2.2 Override card sends `buildUpsertOptimisticLockHeader` and adopts the saved version; client test.
- 2.3 Integration test: two actors, token first save → 409.

### Phase 3: Documentation

- 3.1 `concurrency-locking.mdx` section, review checklist rule + create-app mirror, search AGENTS.md example.

## Risks

- Moving the check into the command must keep the header-less path (no header → legacy behaviour, including a 500 on an overlapping header-less insert).
- `enforceRecordGoneIsConflict` reaches ~25 callers; only the exact epoch token changes behaviour, and no client sends it to them today.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared contract

- [x] 1.1 Constant + predicate in `optimistic-lock-headers.ts`, with tests — 1272653fae
- [x] 1.2 Unique-violation helper + `enforceRecordGoneIsConflict` token branch, with tests — 51d2ddada6
- [x] 1.3 `buildUpsertOptimisticLockHeader`, with tests — e59b9f49a6
- [x] 1.4 Deprecated aliases, consumers switched, UPGRADE_NOTES — 0ce3bcc0d8

### Phase 2: feature_toggles opt-in

- [x] 2.1 Command-level check, collision mapping, updatedAt in response, server tests — da7766e8a7
- [x] 2.2 Override card uses the upsert header and adopts the saved version, client test — 67725c2e9c
- [x] 2.3 Integration test for the stale first save — 8b2ba7efbe

### Phase 3: Documentation

- [x] 3.1 Docs section, review checklist rule, search AGENTS.md example — 6acf14e85a
