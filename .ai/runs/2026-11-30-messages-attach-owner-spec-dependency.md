# Execution plan: declare the attachments dependency of TC-API-MSG-ATTACH-OWNER-001

## Goal

Make `yarn check:module-coupling --fail` pass on `main` again. It blocks the CI `test` job for every PR, including #11179.

## Scope

- `TC-API-MSG-ATTACH-OWNER-001.spec.ts` (added in #10772) calls `GET /api/attachments` twice to check that files stayed on their owner. Its `integrationMeta.dependsOnModules` lists only `documents`, so rule R4 reports `R4:messages:attachments`.
- Fix: declare `attachments` in `dependsOnModules`. The test does depend on that module. With the dependency declared, integration discovery skips the spec when `attachments` is disabled, and the coupling baseline stays unchanged.
- The sibling specs 002–004 do not call attachment routes and need no change.

## Non-goals

- No change to `.ai/module-coupling-baseline.json` and no coupling-rule changes.
- No change to the attachment owner-policy behavior or its assertions.

## Risks

- None for runtime. The spec is now skipped in suites where `attachments` is disabled, which is the correct behavior.

## Implementation Plan

### Phase 1: Fix

1. Add `attachments` to the spec's `dependsOnModules`.
2. Verify with `yarn check:module-coupling --fail` and the validation gate.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix

- [x] 1.1 Declare the attachments dependency in TC-API-MSG-ATTACH-OWNER-001 — 0d2ec98b54
- [ ] 1.2 Verify the coupling check and validation gate
