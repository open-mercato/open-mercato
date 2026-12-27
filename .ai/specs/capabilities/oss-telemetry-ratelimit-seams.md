# Capability: oss-telemetry-ratelimit-seams

Provides a browser-safe, zero-overhead single-slot rate-limit telemetry observer seam and request-scoped emitter bridge so observability consumers (including OTel metrics and Enterprise APM) can observe rate-limit overruns and degradations without coupling OSS packages to Enterprise modules or altering HTTP responses.

## Requirement: Zero-overhead single-slot rate-limit observer seam
The system SHALL provide a browser-safe single-slot observer registration (`registerTelemetryRateLimitObserver`, `hasTelemetryRateLimitObserver`, `recordTelemetryRateLimitEvent`) on the global telemetry runtime store (`@open-mercato/shared/lib/telemetry/runtime`) and a server-only request-scoped telemetry context slot (`setRateLimitRequestTelemetryContext`, `getRateLimitRequestTelemetryContext`, `markRateLimitRequestObserved` in `@open-mercato/shared/lib/ratelimit/telemetryContext`) populated by `packages/core/src/api/dispatcher.ts`, such that unregistered deployments perform a single falsy check with zero allocations and `recordTelemetryRateLimitEvent` never throws (isolating metric emission and observer dispatch in separate `try/catch` blocks without calling `reportTelemetryError`).

### Scenario: Rate-limit overruns emit structured observer events without altering HTTP responses
- WHEN an in-process rate-limit observer is registered and a request trips `checkRateLimit()` (`429` or `failClosed` `503`), `enforceIpRateLimit()` / `rateLimitUnavailableResponse()` (`failClosed` `503`), `evaluateRateLimitAdmissionGuard()` (`limited` `429` or `unavailable` `503`), API-key verification throttling (`429`), or an unattributed custom route `429`
- THEN the observer receives one `TelemetryRateLimitEvent` carrying `outcome`, `source`, `policyKey`, canonical `route`, `method`, `moduleId`, `tenantId`, `organizationId`, and raw `clientKey` (never sent to OTel labels), the HTTP response status/headers remain unchanged, and any error thrown by either `recordTelemetryMetric` or the observer is swallowed independently with a 30 s-throttled warning.

### Scenario: Unregistered deployments pay negligible overhead and emit no tenant or client labels to OTel
- WHEN no rate-limit observer is registered and an OTel runtime is active
- THEN `checkRateLimit()`, `enforceIpRateLimit()` / `rateLimitUnavailableResponse()`, `evaluateRateLimitAdmissionGuard()`, and `dispatcher.ts` fallback paths emit only the closed-enum `om.ratelimit.overruns{outcome, source}` counter (containing zero IP, route, policy, tenant, or organization labels) and skip observer dispatch with zero extra DB or network calls.

Source: .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md

## Requirement: Dispatcher request telemetry tracking
The system SHALL continue recording HTTP request durations via `recordTelemetryHttpDuration` on every non-404 API exit while additionally binding a lightweight request-scoped telemetry context (`method`, `route`, `moduleId`, `tenantId`, `organizationId`, `skipApm`, `rateLimitObserved`) inside `runInOwnedRequestScope` when a rate-limit observer or metric consumer is active, marking `rateLimitObserved` on API-key verification throttle `429`s, and emitting a single fallback `http_fallback` rate-limit event when a non-skipped request finishes with HTTP `429` without an earlier rejecting rate-limit emission.

### Scenario: Custom route returning 429 directly is captured once without double-counting standard limiters
- WHEN a route calls `checkRateLimit()` or trips API-key verification throttling and returns `429`, the dispatcher does NOT emit a duplicate `http_fallback` event; WHEN a custom route returns `429` directly without calling `checkRateLimit()` or admission guards, the dispatcher emits exactly one `http_fallback` rate-limit event with canonical `route` and `tenantId`.

Source: .ai/specs/enterprise/2026-12-22-enterprise-apm-rate-limit-overruns.md
