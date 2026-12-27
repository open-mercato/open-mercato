# Execution Plan — Mark Final Claim Stage as Completed in ClaimStageProgress

- **Branch:** `fix/warranty-claims-final-stage-completed`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 2, --loop: no)`

## Goal

Mark the final stage (`Resolved`, index `stages.length - 1`) in `ClaimStageProgress` as `completed` (success checkmark) instead of `active` (indigo numbered badge `5`) only when a warranty claim actually reached resolution (`resolved`, or `closed` after resolution), while preserving distinct early terminal outcomes (`rejected`, `cancelled`, and `closed` without resolution proof) aligned with the portal claim tracker.

## Scope

- `packages/core/src/modules/warranty_claims/backend/components/ClaimStageProgress.tsx` — render all 5 stages completed only for `resolved` and `closed`-after-resolution claims; stop `rejected`, `closed`-after-rejection, `cancelled`, and `closed`-without-resolution claims at their actual outcome with distinct error/neutral markers.
- `packages/core/src/modules/warranty_claims/backend/warranty_claims/[id]/page.tsx` — normalize `resolvedAt`/`closedAt`, retain `endingTransitions`, and pass claim lifecycle timestamps and transition events to `ClaimStageProgress`.
- `packages/core/src/modules/warranty_claims/lib/claimEventPages.ts` and `api/events/route.ts` — expose additive `endingTransitions` on paged first staff event requests for `cancelled`/`rejected`/`closed` claims so outcomes survive timelines with >50 events.
- `packages/core/src/modules/warranty_claims/__tests__/claim-stage-progress.test.tsx` and `staff-event-pages.test.ts` — cover happy-path active stages, `resolved`, `closed` after resolution, `rejected`, `closed` after rejection, stale `resolvedAt`, `cancelled` from every stage, and `endingTransitions`.

### Non-goals

- Do not alter claim status enums or lifecycle transitions (`warranty_claims/AGENTS.md`).
- Do not add new i18n keys (reuses existing `warranty_claims.detail.stage.*` and `warranty_claims.status.*` keys).
- Do not touch portal tracker UI (`frontend/[orgSlug]/portal/claims/[id]/page.tsx`).

## Implementation Plan

### Phase 1: Fix final stage rendering and tests

- **Step 1.1:** Update `ClaimStageProgress.tsx` so that when `currentIndex === stages.length - 1`, the final stage is marked `completed` and not `active`, keeping `<Check className="size-4" aria-hidden />` and semantic design tokens intact.
- **Step 1.2:** Update `claim-stage-progress.test.tsx` to assert 5 completed check icons (`bg-status-success-icon`) and 0 active markers (`bg-accent-indigo`) for `resolved`, while keeping sticky-chrome and non-final (`draft`, `approved`) stage assertions.

### Phase 2: Address review finding on early terminal paths (`cancelled`, `rejected`, `closed` after rejection)

- **Step 2.1:** Update `ClaimStageProgress.tsx` to mark `Resolved` complete only when the claim reached resolution (`resolved`, or `closed` from `resolved` / with `resolvedAt`), and render distinct `Rejected`, `Cancelled`, or neutral `Closed` terminal stages otherwise.
- **Step 2.2:** Pass `submittedAt`, `resolvedAt`, `closedAt`, and `endingTransitions ?? events` from `backend/warranty_claims/[id]/page.tsx` and return additive `endingTransitions` from `/api/warranty_claims/events` when older event pages exist.
- **Step 2.3:** Expand `claim-stage-progress.test.tsx` and add `staff-event-pages.test.ts` covering all early terminal and reopen/closure paths.

## Risks

- Switching the final stage from `active` to `completed` changes its label from `font-semibold text-foreground` to `text-muted-foreground` (consistent with completed stages and `@open-mercato/ui` `StepIndicator`).
- `endingTransitions` on `GET /api/warranty_claims/events` is strictly additive and omitted unless a claim is in `cancelled`/`rejected`/`closed` with more than one page of events.
- No breaking public API, DB schema, or backward-compatibility surface changes.

## Progress

PR: #14137

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix final stage rendering and tests

- [x] 1.1 Mark final stage as completed in ClaimStageProgress — fb37208162b
- [x] 1.2 Update unit tests for final and non-final claim stages — fb37208162b

### Phase 2: Address review finding on early terminal paths

- [x] 2.1 Restrict Resolved completion and preserve distinct cancelled/rejected/closed outcomes in ClaimStageProgress
- [x] 2.2 Wire timestamps and staff endingTransitions from claim detail page and events route
- [x] 2.3 Cover early terminal paths and staff endingTransitions in unit tests
