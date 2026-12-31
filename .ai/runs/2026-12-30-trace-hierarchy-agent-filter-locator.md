# Execution Plan — Fix Trace Hierarchy Agent-Filter Integration Test Locator

## Goal

Fix the failing `?agent=` assertion in `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-TRACE-HIERARCHY.spec.ts` on `main` (introduced in #14894) by scoping it to the Traces table so it does not double-match the `MultiSelectPill` filter button.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-TRACE-HIERARCHY.spec.ts`: scope the `?agent=<childAgentId>` assertion to `page.getByRole('table')` and assert the parent row is not rendered in the filtered table.

## Non-goals

- No production runtime or UI component changes (live QA on #14894 verified 8/8 UI and API behaviors pass).
- No changes to other integration specs, unit tests, or database schema.

## Risks

- Low risk: test-only locator scoping change already verified live (`3/3` passing in `TC-AGENT-TRACE-HIERARCHY.spec.ts` against an ephemeral enterprise build).

## Implementation Plan

### Phase 1: Fix Integration Test Locator & Validate

- **1.1** Scope the `?agent=` locator assertion in `TC-AGENT-TRACE-HIERARCHY.spec.ts` to `page.getByRole('table')` and verify the parent row is hidden.
- **1.2** Run validation checks (typecheck and targeted tests).

## Progress

PR: #14978

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix Integration Test Locator & Validate

- [x] 1.1 Scope the `?agent=` locator assertion in `TC-AGENT-TRACE-HIERARCHY.spec.ts` to `page.getByRole('table')` and verify the parent row is hidden — 466364639af
- [x] 1.2 Run validation checks (typecheck and targeted tests) — 466364639af
