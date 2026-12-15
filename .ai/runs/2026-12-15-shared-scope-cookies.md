# Consolidate scope cookie parsing

## Goal

Resolve #5713 by sharing the organization and tenant cookie names, the all-organizations sentinel, and cookie parsing between auth, CRUD, browser scope tracking, and directory.

## Scope

Keep the existing directory exports and caller-specific behavior. Leave cookie writers and unrelated scope consumers for separate changes.

## Implementation plan

1. Consolidate wire values and parsers, preserving each caller's treatment of blank and missing cookies.
2. Run focused regression checks and the configured validation gate.

## Risks

Superadmin auth and browser request tracking distinguish an absent organization cookie from an empty one. Ordinary selection parsing treats both as no selection.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Implementation

- [ ] 1.1 Consolidate scope cookie parsing and test edge cases

### Phase 2: Verification

- [ ] 2.1 Verify the implementation
