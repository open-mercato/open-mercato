# Consolidate scope cookie parsing

## Goal

Resolve #5713 by sharing the organization and tenant cookie names, the all-organizations sentinel, and cookie parsing between auth, CRUD, browser scope tracking, and directory.

Source doc: .ai/specs/2026-12-15-shared-scope-cookies.md

## Scope

Keep the existing directory exports and caller-specific behavior. Leave cookie writers and unrelated scope consumers for separate changes.

## Implementation plan

1. Consolidate wire values and parsers, preserving each caller's treatment of blank and missing cookies.
2. Run focused regression checks and the configured validation gate.

## Risks

Superadmin auth and browser request tracking distinguish an absent organization cookie from an empty one. Ordinary selection parsing treats both as no selection.

## Verification

The local Node 24 package builds, generation, i18n checks, repository type check, and production app build passed. The app build used the repository CI heap setting (12 GB).

The repository test run finished 123 of 124 tasks before its outer timeout. The remaining create-app task passed 1,377 tests and timed out in four activation fixtures. All four passed in an isolated rerun with a longer runner deadline. The tests used the canonical macOS temporary directory, passed through Turbo, so custody-file tests could verify the intended regular-file case.

## Progress
PR: #12694

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Implementation

- [x] 1.1 Consolidate scope cookie parsing and test edge cases — 37e5d38e01

### Phase 2: Verification

- [x] 2.1 Verify the implementation — 37e5d38e01
