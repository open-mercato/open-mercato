# Fix: order `jest.mock()` before imports in `api-dispatcher.integration.test.ts`

## Goal

Fix the intermittent CI failure in `apps/mercato/src/__tests__/api-dispatcher.integration.test.ts` introduced by PR #13283 (`ed4934c907e`), where `getApiRouteManifests()` returned real app route manifests instead of the mocked `apiRouteFacades`.

## Scope

- Affected file: `apps/mercato/src/__tests__/api-dispatcher.integration.test.ts`
- Non-goals: Do not touch `packages/core/src/api/dispatcher.ts`, `apps/mercato/src/app/api/[...slug]/route.ts`, or unrelated tests.

## Root Cause Hypothesis

In `apps/mercato/src/__tests__/api-dispatcher.integration.test.ts`, `jest.mock('@/bootstrap-api', ...)` and `jest.mock('@/.mercato/generated/api-route-shards.generated', ...)` are declared *after* importing `@/bootstrap-api`, `@/.mercato/generated/api-route-shards.generated`, and `@/app/api/[...slug]/route`. Under `scripts/jest-mikroorm-transformer.cjs` (`SanitizingTsJestTransformer`), when Jest runs alongside other tests in the same worker (as seen in PR #13263 run `50526332345` job `155904948549`), the real `bootstrap()` and real `apiRouteFacades` ran during the test, causing `expect(getApiRouteManifests()).toEqual(apiRouteFacades)` to receive all real app routes (`/attachments`, `/storage-providers`, etc.) and emit `search:vector-store-provider` bootstrap logs mid-test.

Sibling tests (`dispatcher-effective-organization.test.ts`, `extract-tenant-candidate.test.ts`) declare `jest.mock(...)` before importing `@/app/api/[...slug]/route`.

## Implementation Plan

- **Phase 1: Isolate mocks in `api-dispatcher.integration.test.ts`**
  - 1.1 Verify the failure mechanism and fix mock ordering in `apps/mercato/src/__tests__/api-dispatcher.integration.test.ts` (move `jest.mock(...)` before imports, use `require(...)` or safe imports inside the mock factory, add `{ virtual: true }` for `@/.mercato/generated/api-route-shards.generated` if needed).
  - 1.2 Run targeted Jest validation on `apps/mercato/src/__tests__/api-dispatcher.integration.test.ts` and related dispatcher tests.
- **Phase 2: Review and finalize**
  - 2.1 Self-review diff, update progress, apply labels, post summary comment, and mark PR ready.

## Risks

- Low risk: test-only change in a single integration test file. No runtime behavior change.
- If `node_modules` / generated files are absent in this worktree, verify carefully and note any validation limits in the PR summary comment (CI will verify the full suite).

## Progress

PR: #13360

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Isolate mocks in `api-dispatcher.integration.test.ts`

- [x] 1.1 Fix mock ordering and isolation in `apps/mercato/src/__tests__/api-dispatcher.integration.test.ts` — `332b628c418`
- [x] 1.2 Run targeted Jest validation — skipped locally (no `node_modules` / generated shards in worktree); left to PR CI

### Phase 2: Review and finalize

- [x] 2.1 Review diff, finalize PR body/labels, post summary comment, and mark ready
