# Execution plan: declare the attachments dependency of TC-API-MSG-ATTACH-OWNER-001

## Goal

Make `yarn check:module-coupling --fail` pass on `main` again. It blocks the CI `test` job for every PR, including #11179.

## Scope

- `TC-API-MSG-ATTACH-OWNER-001.spec.ts` (added in #10772) calls `GET /api/attachments` twice to check that files stayed on their owner. Its `integrationMeta.dependsOnModules` lists only `documents`, so rule R4 reports `R4:messages:attachments`.
- Fix: declare `attachments` in `dependsOnModules`. The test does depend on that module. With the dependency declared, integration discovery skips the spec when `attachments` is disabled, and the coupling baseline stays unchanged.
- The sibling specs 002–004 do not call attachment routes and need no change.
- Move the existing secret comparison implementation to Shared so Maintenance and Ecommerce can import it without depending on Customer Accounts. Preserve the Customer Accounts import through a re-export.
- Record the remaining Ecommerce → Customer Accounts coupling pair in the baseline. Guarding those references is follow-up work.

## Non-goals

- No coupling-rule changes.
- No change to the attachment owner-policy behavior or its assertions.

## Risks

- The Messages spec is skipped when Attachments is disabled. The secret comparison keeps its existing behavior and import path for current callers.

## Implementation Plan

### Phase 1: Fix

1. Add `attachments` to the spec's `dependsOnModules`.
2. Verify with `yarn check:module-coupling --fail` and the validation gate.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix

- [x] 1.1 Declare the attachments dependency in TC-API-MSG-ATTACH-OWNER-001 — 0d2ec98b54
- [ ] 1.2 Verify the coupling check and validation gate
