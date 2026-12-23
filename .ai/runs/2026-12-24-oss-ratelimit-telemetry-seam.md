# Execution Plan — OSS Rate-Limit Telemetry Observer Seam (Phase 1)

Source doc: .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md
Refs #14230
Engine: om-auto-create-pr (steps: 5, --loop: no)

## Goal

Implement Phase 1 of `.ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md` (PR #14230): add a minimal, browser-safe, zero-overhead OSS rate-limit observer seam in `@open-mercato/shared` and wire request-scoped telemetry context and emitters in `@open-mercato/shared`, `@open-mercato/core`, and `apps/mercato` (mirrored to `packages/create-app/template`), with full unit/characterization tests, documentation, and Phase 1 capability delta archive.

## Scope

- `packages/shared/src/lib/telemetry/runtime.ts`: browser-safe single-slot rate-limit observer seam (`registerTelemetryRateLimitObserver`, `hasTelemetryRateLimitObserver`, `recordTelemetryRateLimitEvent`, types, `resetTelemetryObserversForTests()` update) + closed-enum OTel counter `om.ratelimit.overruns{outcome, source}` (`unit: '{overrun}'`) with independent `try/catch` isolation and `isThenable` rejection handling (never throws, never calls `reportTelemetryError`).
- `packages/shared/src/lib/ratelimit/telemetryContext.ts` + `packages/shared/package.json` + `packages/shared/src/lib/ratelimit/index.ts`: server-only `getRequestScopeSlot` bridge (`setRateLimitRequestTelemetryContext`, `getRateLimitRequestTelemetryContext`, `markRateLimitRequestObserved`) and explicit `"./lib/ratelimit/telemetryContext"` subpath export.
- `packages/shared/src/lib/ratelimit/{helpers,admission,service}.ts`: `RateLimiterService.strategyLabel`, deduplicated `fail_open_degraded` on external-store and Redis local insurance fallback, private non-emitting `buildRateLimitUnavailableResponse`, `checkRateLimit()` / `enforceIpRateLimit()` / `rateLimitUnavailableResponse()` / `evaluateRateLimitAdmissionGuard()` emitters with `typeof fn === 'function'` partial-mock guards.
- `packages/core/src/api/dispatcher.ts`: request-scoped telemetry context binding, API-key verification throttle `429`, admission-provider init `503`, and deduplicated `http_fallback` `429` emission (all `typeof`-guarded).
- `packages/core/src/modules/auth/api/login.ts`, `apps/mercato/src/app/api/auth/login/route.ts`, `packages/create-app/template/src/app/api/auth/login/route.ts`: wrap direct `POST /api/auth/login` in `runInOwnedRequestScope` + `setRateLimitRequestTelemetryContext`, and capture `admitRequest` `429` rejections.
- Tests & docs: characterization & dispatcher tests in `apps/mercato/src/__tests__/api-telemetry.test.ts`, unit tests in `packages/shared/src/lib/ratelimit/__tests__/telemetry-observer.test.ts` (and `observers.test.ts`), `packages/shared/AGENTS.md`, `packages/telemetry/README.md`, template sync (`yarn template:sync:fix`), and Phase 1 capability archive `.ai/specs/capabilities/oss-telemetry-ratelimit-seams.md`.

## Non-goals

- Enterprise APM Phases 2–4 (`packages/enterprise/src/modules/apm/**`, migration `002_rate_limit_overruns`, HLL/Space-Saving collector, `/api/apm/rate-limits`, UI tab, `TC-APM-003`, `.ai/specs/enterprise/capabilities/enterprise-apm-rate-limit-overruns.md`).
- Editing `.ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md` (stays design-only on PR #14230).
- Adding `telemetryContext?` to `CheckRateLimitOptions` or modifying individual module routes beyond `auth/api/login.ts`.

## Risks

- Partial `@open-mercato/shared/lib/telemetry/runtime` Jest mocks in existing test suites: mitigated by `typeof fn === 'function'` guards on every new runtime helper call.
- A throwing telemetry sink or observer entering fail-open `catch` blocks in rate limiters could bypass `429`s: mitigated by strict never-throw isolation in `recordTelemetryRateLimitEvent` with separate metric and observer `try/catch` blocks.
- Browser bundle regressions from `node:*` imports in `telemetry/runtime.ts`: mitigated by keeping `telemetryContext.ts` inside server-only `packages/shared/src/lib/ratelimit/` and verifying zero `node:*` imports in `telemetry/runtime.ts`.

## Progress
PR: #14231

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: OSS Rate-Limit Observer Seam

- [x] 1.1 Characterize existing dispatcher and rate-limit telemetry behavior — 573ee101cc
- [x] 1.2 Add browser-safe rate-limit observer seam and metric catalog entry — 1be3494dff
- [x] 1.3 Add server-only request telemetry context bridge and wire emitters — 485d3e57de
- [x] 1.4 Add comprehensive unit/dispatcher tests, sync template, and update docs — e9a1034c86
- [x] 1.5 Archive Phase 1 capability delta into `.ai/specs/capabilities/oss-telemetry-ratelimit-seams.md` — 99fc7cf82b
