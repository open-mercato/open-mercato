# Execution Plan — Workflow `CALL_API` Mock & Record-Replay Seam

**Slug:** `workflow-call-api-mock-seam`  
**Branch:** `feat/workflow-call-api-mock-seam`  
**Base branch:** `main`  
**Engine:** `om-auto-create-pr` (steps: 5, `--loop: no`)

## Goal

Add an `AsyncLocalStorage`-backed mock and record-replay seam for `CALL_API` workflow activities in `packages/core/src/modules/workflows/` that enables deterministic workflow dry runs and future end-to-end workflow evaluations without weakening existing production security or unmocked dry-run refusal guarantees.

## Scope

- **New module:** `packages/core/src/modules/workflows/lib/api-mock-context.ts`
  - `AsyncLocalStorage` context (`withWorkflowApiMockContext`, `getActiveWorkflowApiMockContext`, `createWorkflowApiMockSession`, `getActiveWorkflowApiMockUsage`) stored on `globalThis` via `Symbol.for`.
  - Modes:
    - `mock`: match by HTTP `method`, URL (exact, prefix, or pattern/wildcard/RegExp), and optional `stepId` / `activityId`; return mock `{ status, statusText?, headers?, body? }` or simulated `{ error, retriable? }`; track hits, unused, required-unused, and unmatched calls; configurable `onMiss: 'error' | 'live'` (default `'error'`, dry-run never falls through to `'live'`).
    - `record`: execute real `CALL_API` (preserving SSRF/redirect/principal/tenant guards) and record sanitized fixtures to an injected sink/array.
    - `replay`: replay recorded fixtures deterministically without outbound network calls or API key minting; fail fast on miss when configured.
  - Secret redaction for sensitive headers (`Authorization`, `Cookie`, `Set-Cookie`, `X-Api-Key`, etc.) and sensitive query parameters in recorded fixtures and miss diagnostics.
  - Pure Zod schemas (`workflowApiMockRuleSchema`, `workflowApiMocksInputSchema`) reusable by API routes (`test-step`) and future eval harnesses.
- **Executor & registry wiring:**
  - `packages/core/src/modules/workflows/lib/activity-registry.ts`: additive optional `activityId?: string` on `ActivityExecuteDeps`.
  - `packages/core/src/modules/workflows/lib/activity-types.ts`: keep `CALL_API` `mock: 'refuse'` (browser-safe, unmocked refusal preserved) and forward `deps.activityId` to `executeCallApi`.
  - `packages/core/src/modules/workflows/lib/activity-executor.ts`:
    - Intercept `CALL_API` in `executeCallApi` when an active mock/replay context is bound (before credential minting / `fetch`), and capture sanitized fixtures in `record` mode after real execution (including error responses).
    - In `executeActivityByType` dry-run branch, allow `CALL_API` to resolve through an active `mock` or `replay` context (logging `ACTIVITY_SIMULATED`), while keeping `'record'` mode and absent mock context strictly refusing (`WorkflowDryRunRefusalError`).
    - Treat deterministic mock/fixture miss errors as non-retriable refusals in `executeActivity`.
- **Test-step & public exports:**
  - `packages/core/src/modules/workflows/data/validators.ts` & `api/openapi.ts` & `api/definitions/[id]/test-step/route.ts`: accept optional `activityId` and Zod-validated `apiMocks` for `CALL_API` steps; when absent or empty, preserve exact existing `{ refused: true, reason: 'refused' }` behavior.
  - `packages/core/package.json` & `packages/core/src/modules/workflows/index.ts` & `packages/core/src/modules/workflows/di.ts`: expose clean public package subpath exports (`@open-mercato/core/modules/workflows/lib/api-mock-context`, pure schemas/types on `@open-mercato/core/modules/workflows`, and DI registration `workflowApiMockContext`).
- **Tests:**
  - `packages/core/src/modules/workflows/lib/__tests__/api-mock-context.test.ts` covering mock matching (exact/prefix/pattern/method/stepId/activityId), consumption modes, required-mock tracking, miss errors, record/replay round-trip, secret redaction, and dry-run/production safety guarantees.
  - Extended tests in `packages/core/src/modules/workflows/api/definitions/[id]/test-step/__tests__/route.test.ts`.

## Non-goals

- Do not import from `@open-mercato/enterprise` into `@open-mercato/core`.
- Do not change `CALL_WEBHOOK`, `EXECUTE_FUNCTION`, or other activity types.
- Do not add UI components or database migrations.
- Do not relax SSRF, redirect, principal, or tenant-match guards for live `CALL_API` calls.

## Implementation Plan

### Phase 1: Mock & Record-Replay Context
- **Step 1.1:** Implement `packages/core/src/modules/workflows/lib/api-mock-context.ts` with `AsyncLocalStorage` seam, `mock`/`record`/`replay` modes, URL/method/step/activity matching, usage tracking, header/query secret redaction, and Zod input schemas.

### Phase 2: Executor, Test-Step, and Public Exports
- **Step 2.1:** Wire `CALL_API` interception (normal + dry-run + record) into `activity-registry.ts`, `activity-types.ts`, and `activity-executor.ts`.
- **Step 2.2:** Support optional Zod-validated `apiMocks` (and `activityId`) in `test-step/route.ts`, `validators.ts`, and `api/openapi.ts`.
- **Step 2.3:** Expose public exports in `packages/core/package.json`, `packages/core/src/modules/workflows/index.ts`, and `packages/core/src/modules/workflows/di.ts`.

### Phase 3: Comprehensive Unit Tests & Verification
- **Step 3.1:** Add comprehensive unit tests for the mock/record-replay context, executor integration (including unchanged unmocked production/dry-run refusal), and `test-step` with `apiMocks`; run validation.

## Risks

- **Client bundle safety:** `activity-types.ts`, `activity-registry.ts`, `validators.ts`, and `workflows/index.ts` are reachable from browser bundles; `node:async_hooks` MUST stay isolated in `lib/api-mock-context.ts` (never value-imported by client-safe modules). Pure Zod schemas will live in a separate browser-safe module (`lib/api-mock-schemas.ts`) if needed by `validators.ts`.
- **Dry-run isolation:** Dry runs MUST NEVER fall through to live network calls, even if `onMiss: 'live'` or `mode: 'record'` is active.
- **OpenAPI test pinning:** `definitions.openapi.test.ts` asserts `refusedBranch.properties.reason.enum === ['refused', 'noMock']`, so `workflowTestStepRefusedResponseSchema` MUST NOT be altered.

## Progress

PR: #14895

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Mock & Record-Replay Context

- [x] 1.1 Implement workflow API mock and record-replay context — c34e359e501

### Phase 2: Executor, Test-Step, and Public Exports

- [x] 2.1 Wire mock and record-replay interception into activity executor and registry — d8f2408253c
- [x] 2.2 Add optional Zod-validated apiMocks support to test-step route and OpenAPI — 095bd1456f5
- [x] 2.3 Expose clean public exports for workflows API mock context — e863ee45db7

### Phase 3: Comprehensive Unit Tests & Verification

- [x] 3.1 Add unit tests covering mock, record-replay, redaction, dry-run safety, and test-step — 5093e9817d6
- [x] Post-review fix: tighten Zod `.strict()` schemas, replace regex glob with linear-time DP matcher, enforce `AbortSignal`, and redact URLs in recorded errors — ebffcb137da
