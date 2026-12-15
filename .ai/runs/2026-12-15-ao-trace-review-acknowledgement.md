# Execution Plan: Trace Review Acknowledgement in Agent Orchestrator

- **Branch:** `feat/ao-trace-review-acknowledgement`
- **Base:** `main`
- **Engine:** `om-auto-create-pr` (steps: 11, `--loop`: no)

## Goal

Close the operational review loop for Agent Orchestrator traces in the `needs-review` and `not-applicable` queues by allowing reviewers with `agent_orchestrator.guardrail.manage` to acknowledge runs with a disposition (`acknowledged | escalated | false_positive`) and optional encrypted note, hiding reviewed runs by default with a "Show reviewed" toggle, and clearing grouped review notifications once an agent's queue drains.

## Scope

- **Schema & Privacy (stacked DDL per #12312):**
  - Dedicated append-only `AgentRunReview` entity (`agent_run_reviews` table, `UNIQUE (tenant_id, organization_id, agent_run_id)`), stacked MikroORM migration + snapshot.
  - Encryption map entry (`agent_orchestrator:agent_run_review` → `note`) in `encryption.ts`.
  - Privacy declaration & handler coverage (`privacy.ts`, `lib/privacy.ts`) alongside `agent_corrections`.
- **Core notifications (additive):**
  - Additive `deleteByGroupKey(type, groupKey, ctx)` on `@open-mercato/core` `NotificationService` (tenant + org scoped, cache invalidated).
- **Command, API, Queue Filtering & Notifications:**
  - Audited command `agent_orchestrator.runs.acknowledgeReview` with `runRouteMutationGuards`, `enforceCommandOptimisticLock`, `auditCorrelation: { agentRunId }`, `invalidateAgentRunCache`, and `agent_orchestrator.run.review_acknowledged` (`clientBroadcast: true`).
  - `POST /api/agent_orchestrator/runs/[id]/review` gated by `agent_orchestrator.guardrail.manage`.
  - `GET /api/agent_orchestrator/runs` (`includeReviewed` query param, default `false` on `needs-review` & `not-applicable` across all branches including `eval_passed=false` and `confidence<0.5`, plus batch `review` status enrichment).
  - `GET /api/agent_orchestrator/runs/[id]` returning `review` (with server-resolved `reviewedByName`).
  - Persistent subscriber `subscribers/run-review-acknowledged-notification-clear.ts` clearing grouped `run.review_requested`, `run.not_applicable`, and `run.failure_detected` notifications once no unreviewed runs remain for that agent/facet in the organization.
- **Traces UI & Locales:**
  - `ReviewAcknowledgementDialog.tsx` (DS primitives, `Cmd/Ctrl+Enter`, `Escape`, optimistic lock header + `surfaceRecordConflict`, `useGuardedMutation`).
  - Traces list (`/backend/traces`): "Show reviewed" toggle on `needs-review` & `not-applicable` tabs (synced with `?includeReviewed=true`), reviewed badge on rows, live refresh on `run.review_acknowledged`.
  - Trace detail (`/backend/traces/[id]` & `GuardrailsCard.tsx`): "Mark reviewed" action for `agent_orchestrator.guardrail.manage` holders on reviewable terminal runs (whole `needs-review` & `not-applicable` queue), "Reviewed by … at …" badge + disposition & note once reviewed, live refresh on `run.review_acknowledged`.
  - Full translations across all 5 locales (`en`, `de`, `es`, `pl`, `ko`).
- **Tests & Verification:**
  - Unit tests for command, queue filtering, encryption, notification clearing, and `deleteByGroupKey`.
  - Playwright integration test covering API & UI end-to-end plus `om-auto-qa-pr` browser verification with screenshots.

### Non-goals

- Do NOT modify `RunCompareDialog.tsx`, `runCompare.ts`, `evidenceQuote.ts`, or `promptInjection.ts`.
- Do NOT mutate terminal `AgentRun` rows when acknowledging a review.

## Risks

- **Cache staleness:** `GET /api/agent_orchestrator/runs` is CRUD-cached when `ENABLE_CRUD_API_CACHE=true`; mitigated by calling `invalidateAgentRunCache` on review acknowledgement.
- **Grouped notification races:** multiple unreviewed runs of the same agent share one notification row (`groupKey`); mitigated by checking remaining unreviewed runs per `(agentId, facet)` before calling `deleteByGroupKey`.
- **PII in review notes:** free-text reviewer notes may reference customer records; mitigated by encrypting `agent_run_reviews.note` in `encryption.ts` and including `agent_run_reviews` in `privacy.ts` / `lib/privacy.ts`.

## Progress

- **PR:** #12672 (`https://github.com/open-mercato/open-mercato/pull/12672`)

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Schema, Privacy & Core Notification Helper

- [x] 1.1 Add AgentRunReview entity, stacked migration, encryption map, and privacy coverage — `029fac8e6d`
- [x] 1.2 Add additive deleteByGroupKey helper to core NotificationService — `029fac8e6d`

### Phase 2: Command, API Routes, Queue Filters & Notification Clearing

- [x] 2.1 Add validators, review query helpers, and update reviewRequestedRuns filters — `92c195689e`
- [x] 2.2 Implement acknowledgeReview command, event, POST /runs/[id]/review, and GET /runs(+/[id]) wiring — `92c195689e`
- [x] 2.3 Add run-review-acknowledged notification clearing subscriber — `92c195689e`

### Phase 3: Traces UI & 5 Locales

- [x] 3.1 Add ReviewAcknowledgementDialog and update trace types and URL filters — `a0bbcbe418`
- [x] 3.2 Wire Traces list Show reviewed toggle and Trace detail Mark reviewed action & badge — `a0bbcbe418`
- [x] 3.3 Add translations across all 5 locales (en, de, es, pl, ko) — `a0bbcbe418`

### Phase 4: Unit & Integration Tests

- [x] 4.1 Add unit tests for command, queue filters, encryption, and notification clearing — `041551e337`
- [x] 4.2 Add integration test for trace review acknowledgement API and UI — `041551e337`

### Phase 5: Validation, Review Pass & Browser QA

- [x] 5.1 Run validation gate, finalize PR, complete om-auto-review-pr, and run om-auto-qa-pr — `79b706322f3`
