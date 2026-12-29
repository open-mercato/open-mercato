# Execution Plan: Fix Standalone Compatibility Context Budget

## Goal

Restore the `packages/create-app/src/lib/compatibility-context-budget.test.ts` check on `main` by trimming redundant prose in `BACKWARD_COMPATIBILITY.md` without losing the meaning of any rule or raising byte caps.

## Scope

- **Affected files:** `BACKWARD_COMPATIBILITY.md`
- **Non-goals:** Do not raise `maxTotalContextBytes` or `maxInitialContextBytes` in `packages/create-app/agentic/shared/ai/harness/cases.json`, do not weaken `compatibility-context-budget.test.ts`, and do not modify PR #12166.

## Root Cause (Confirmed)

Commit `cca8234bd1` (#11510) added 147 bytes (`## Portal MFA (2026-12-02)`) to `BACKWARD_COMPATIBILITY.md` (65,690 → 65,837 bytes). Because `OMH-007`, `OMH-022`, `OMH-057`, and `OMH-064` all include `.ai/guides/upstream/BACKWARD_COMPATIBILITY.md` (copied from `BACKWARD_COMPATIBILITY.md`) and had only 15 bytes of headroom before `#11510`, those four cases now exceed `maxTotalContextBytes` by 132 bytes each.

## Implementation Plan

### Phase 1: Trim BACKWARD_COMPATIBILITY.md and verify budget

- Trim ~350–500 bytes of redundant prose from recent verbose entries in `BACKWARD_COMPATIBILITY.md` (e.g., `#11886` sections that duplicate details already linked in `UPGRADE_NOTES.md` and `.ai/specs/2026-12-07-server-side-security-boundaries.md`) while preserving every rule, surface, migration link, and waiver/acknowledgment status, and keeping `OMH-030` well within the 4096-byte unused-budget bound.
- Run `node --import tsx --test src/lib/compatibility-context-budget.test.ts` in `packages/create-app` and `yarn agents:check-budget`.

### Phase 2: Validation

- Run the docs/create-app validation checks and re-read the diff.

## Risks

- Trimming too much (> ~3,900 bytes) would fail `OMH-030` (`maxTotalContextBytes - bytes <= 4096`). Target ~350–500 bytes trimmed so all 5 cases sit comfortably inside `[0, 4096]` headroom.

## Progress

PR: #12172

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Trim BACKWARD_COMPATIBILITY.md and verify budget

- [x] 1.1 Trim redundant prose in BACKWARD_COMPATIBILITY.md without losing rule meaning — 6eaa5eb75f
- [x] 1.2 Verify compatibility-context-budget.test.ts passes — 6eaa5eb75f

### Phase 2: Validation

- [x] 2.1 Run validation checks and re-read diff — 6eaa5eb75f
