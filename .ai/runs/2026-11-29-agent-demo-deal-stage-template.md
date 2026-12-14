# Execution plan — deal health check demo reads the stage from the proposal envelope

## Goal

Make the seeded "Deal Health Check (Agent)" workflow's `Set Deal Stage` effector resolve the approved stage, so the demo stops failing with `UPDATE_ENTITY input contains unresolved template variables for: pipelineStage`.

## Root cause

Proposals are persisted as an option envelope (`normalizeProposalEnvelope`, `packages/enterprise/src/modules/agent_orchestrator/data/proposalEnvelope.ts`), so `context.proposalPayload` is `{ options: [{ actions: [...] }] }` on both the auto-approve path (`lib/runtime/invokeAgentForWorkflow.ts`) and the human dispose path (`commands/dispose.ts`). The example workflow still reads the pre-envelope path `{{context.proposalPayload.actions.0.payload.stage}}`, which resolves to `undefined` in `getNestedValue` (`packages/core/src/modules/workflows/lib/activity-executor.ts`). The envelope migration's path rewrite only matches strings starting with `"proposalPayload.actions`, so it never touched this `{{context.…}}` template.

The suspected "encrypted payload reaches the context as a JSON string" cause was ruled out: the encryption subscriber's `onLoad` decrypts with the row's own tenant and restores JSON columns to objects.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/examples/deals-health-check-workflow.json` — the effector template.
- `packages/enterprise/src/modules/agent_orchestrator/DEMO.md` — the quoted path.
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/demo-workflow.test.ts` — regression test resolving the template against a normalized envelope.

## Non-goals

- `Migration20260906141535` rewrites stored `outputMapping` paths to bracket syntax (`proposalPayload.options[0].actions`), which `safeGetNestedValue` cannot resolve. That needs a separate decision (corrective migration vs. resolver support) and is reported as a follow-up, not changed here.
- Rewriting already-seeded workflow definitions in existing tenants.
- Selecting the operator-chosen option instead of `options.0` for multi-option agents (`deals.health_check` proposes a single option).
- Engine or runtime code changes.

## Implementation Plan

### Phase 1: Fix the template and guard it

1.1 Point the effector at `{{context.proposalPayload.options.0.actions.0.payload.stage}}` (dot syntax — the resolver splits on `.` only) and fix the DEMO.md quote.
1.2 Add a regression test that normalizes a real `set_stage` proposal through `normalizeProposalEnvelope` and resolves the effector input with the workflows `interpolateVariables`.

## Risks

- Existing tenants seeded before this change keep the stale template until re-seeded.
- The test imports the core workflows interpolator from an enterprise test; if that import is not resolvable under the enterprise jest config, fall back to asserting the path against the envelope shape directly.

## Progress

PR: #11225

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix the template and guard it

- [x] 1.1 Point the effector at the envelope path and fix DEMO.md — 46719f3577
- [x] 1.2 Add a regression test resolving the template against a normalized envelope — fa51c3884a
