# Capability: distributed-rate-limit-providers

Allows Open Mercato deployments to opt into an app-registered shared rate-limit counter store behind `RateLimiterService`, with the default MIT stock providers (`@open-mercato/rate-limit-provider-memory` and `@open-mercato/rate-limit-provider-redis`) extracted as separate npm packages and enabled by default in `src/providers/rate-limit.ts`.

## Requirement: Explicit shared-store selection
Mercato SHALL support an app-registered shared counter backend while preserving the existing strategy when no provider is selected.

### Scenario: Two web replicas consume a common budget
- WHEN both replicas use the same installed provider and deployment namespace and the same logical limit
- THEN attempts are counted against one shared budget, and quota rejection preserves the endpoint's 429 and rate-limit headers.

### Scenario: Provider is invalid at startup
- WHEN an operator explicitly selects an unavailable, incompatible or missing store
- THEN provider initialization reports a sanitized selection error and the enforcement process fails readiness without starting with a local-only budget.

Source: .ai/specs/2026-12-07-distributed-rate-limit-providers.md

## Requirement: Endpoint-owned degradation behavior
The selected store SHALL report an unavailable operation separately from an exhausted quota, and the host SHALL respect the caller's existing shared and fail-closed settings.

### Scenario: A required-shared mutation sees a store outage
- WHEN a shared counter is unavailable for a caller requiring shared state and requesting fail-closed enforcement
- THEN the existing helper returns 503 and the mutation is never executed based on a per-process count.

### Scenario: A caller allows local insurance
- WHEN the provider fails for a limit eligible for existing-style local insurance
- THEN the host uses a bounded per-process limiter if available. If insurance also fails, the caller retains its existing degraded-result policy.

Source: .ai/specs/2026-12-07-distributed-rate-limit-providers.md

## Requirement: Authenticated current-password verification

The staff profile and Enterprise profile password routes SHALL share a limit keyed by the authenticated staff principal's home tenant and user ID. Customer portal password changes SHALL use a separate limit keyed by customer tenant and user ID. Each budget allows five verification attempts per minute with a one-minute block on exhaustion. The profile route also applies the staff budget to email changes that require password confirmation. Successful credential updates reset the relevant budget after the write succeeds.

### Scenario: An authenticated credential update reaches the limit

- WHEN the enabled limiter denies a current-password check
- THEN the handler returns 429 with `Retry-After` before verification, password mutation or session revocation.
- WHEN the enabled limiter cannot enforce the limit after provider fallback
- THEN the handler returns 503 before verification.

### Changelog

- 2026-12-19. Applied principal-scoped current-password verification limits to staff and portal credential updates. Existing rate-limit settings select and control the store. Mocked handler tests cover denial, principal selection and success resets.
- 2026-12-23. Reset the active local insurance fallback counter alongside provider resets, and added real-limiter PostgreSQL route integration coverage for staff profile and customer portal password confirmation denials and principal isolation.
