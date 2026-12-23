# Execution Plan — Mark Final Claim Stage as Completed in ClaimStageProgress

- **Branch:** `fix/warranty-claims-final-stage-completed`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 2, --loop: no)`

## Goal

Mark the final stage (`Resolved`, index `stages.length - 1`) in `ClaimStageProgress` as `completed` (success checkmark) instead of `active` (indigo numbered badge `5`) when a warranty claim is in a final-stage status (`resolved`, `closed`, or `cancelled`).

## Scope

- `packages/core/src/modules/warranty_claims/backend/components/ClaimStageProgress.tsx` — compute `isFinalStage = currentIndex === stages.length - 1`, set `completed = index < currentIndex || (isFinalStage && index === currentIndex)`, and set `active = index === currentIndex && !completed`.
- `packages/core/src/modules/warranty_claims/__tests__/claim-stage-progress.test.tsx` — update `resolved` expectations and add assertions covering final-stage statuses (`resolved`, `closed`, `cancelled`) and non-final stages (`draft`, `approved`).

### Non-goals

- Do not alter `STAGE_INDEX`, claim status enums, or lifecycle transitions (`warranty_claims/AGENTS.md`).
- Do not introduce ended-state stepper UI for `cancelled` or `rejected` claims in the backend header (out of scope for this fix).
- Do not touch portal tracker code (`frontend/[orgSlug]/portal/claims/[id]/page.tsx`), which already marks final steps complete.

## Implementation Plan

### Phase 1: Fix final stage rendering and tests

- **Step 1.1:** Update `ClaimStageProgress.tsx` so that when `currentIndex === stages.length - 1`, the final stage is marked `completed` and not `active`, keeping `<Check className="size-4" aria-hidden />` and semantic design tokens intact.
- **Step 1.2:** Update `claim-stage-progress.test.tsx` to assert 5 completed check icons (`bg-status-success-icon`) and 0 active markers (`bg-accent-indigo`) for `resolved`, `closed`, and `cancelled`, while keeping sticky-chrome and non-final (`draft`, `approved`) stage assertions.

## Risks

- Switching the final stage from `active` to `completed` changes its label from `font-semibold text-foreground` to `text-muted-foreground` (consistent with completed stages and `@open-mercato/ui` `StepIndicator`).
- `cancelled` shares `STAGE_INDEX` `4` with `resolved` and `closed`; preserving `STAGE_INDEX` means all three render 5 completed stages.
- No public API, DB schema, or backward-compatibility surface changes.

## Progress

PR: #14137

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix final stage rendering and tests

- [x] 1.1 Mark final stage as completed in ClaimStageProgress — fb37208162b
- [x] 1.2 Update unit tests for final and non-final claim stages — fb37208162b
