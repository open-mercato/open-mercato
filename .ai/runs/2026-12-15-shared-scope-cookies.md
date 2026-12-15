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

The first package build and generation passed. The second package build timed out twice with only `create-mercato-app#build` remaining. Local shared and core type checks and 111 focused tests passed. The full gate and current-head review remain pending.

## Progress
PR: #12694

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Implementation

- [x] 1.1 Consolidate scope cookie parsing and test edge cases — 37e5d38e01

### Phase 2: Verification

- [ ] 2.1 Verify the implementation
